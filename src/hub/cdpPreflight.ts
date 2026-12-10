export function inferLocalCdpEndpoint(serverArgs?: string[]): string | undefined {
  if (!serverArgs?.length) return undefined;
  for (let i = 0; i < serverArgs.length; i++) {
    const arg = serverArgs[i] ?? "";
    const candidate =
      arg.startsWith("--browserUrl=") || arg.startsWith("--browser-url=")
        ? arg.slice(arg.indexOf("=") + 1)
        : (arg === "--browserUrl" || arg === "--browser-url") && serverArgs[i + 1]
          ? serverArgs[i + 1]
          : undefined;
    if (candidate && isLocalCdpHttpUrl(candidate)) {
      return candidate.replace(/\/+$/, "");
    }
  }
  return undefined;
}

export function isLocalCdpHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1")
    );
  } catch {
    return false;
  }
}

export async function ensureCdpTargetActive(cdpEndpoint: string, targetId?: string): Promise<void> {
  if (!isLocalCdpHttpUrl(cdpEndpoint)) return;
  const base = cdpEndpoint.replace(/\/+$/, "");

  const controller = new AbortController();
  const verTimer = setTimeout(() => controller.abort(), 1500);
  let browserWsUrl: string | undefined;
  try {
    const res = await fetch(`${base}/json/version`, { signal: controller.signal });
    if (!res.ok) return;
    const data = (await res.json()) as { webSocketDebuggerUrl?: string };
    browserWsUrl = data.webSocketDebuggerUrl;
  } catch {
    return;
  } finally {
    clearTimeout(verTimer);
  }

  if (!browserWsUrl || typeof WebSocket === "undefined") return;

  const ws = new WebSocket(browserWsUrl);
  let msgId = 1;

  try {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("ws timeout")), 1800);
      ws.addEventListener("open", () => {
        clearTimeout(t);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(t);
        reject(new Error("ws error"));
      });
    });

    const sendCdp = (method: string, params: Record<string, unknown> = {}): Promise<any> =>
      new Promise((resolve, reject) => {
        const id = msgId++;
        const timer = setTimeout(() => {
          ws.removeEventListener("message", onMsg);
          reject(new Error(`${method} timeout`));
        }, 1800);
        const onMsg = (ev: MessageEvent) => {
          try {
            const parsed = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: unknown };
            if (parsed.id === id) {
              clearTimeout(timer);
              ws.removeEventListener("message", onMsg);
              resolve(parsed);
            }
          } catch {
            // ignore non-json frames
          }
        };
        ws.addEventListener("message", onMsg);
        ws.send(JSON.stringify({ id, method, params }));
      });

    let resolvedTargetId = targetId?.trim();
    if (!resolvedTargetId) {
      const targetsRes = await sendCdp("Target.getTargets").catch(() => null);
      const infos = (targetsRes?.result?.targetInfos ?? []) as Array<{ targetId: string; type: string; url: string }>;
      const preferred = infos.find(
        (t) =>
          t.type === "page" &&
          !t.url.startsWith("chrome-extension://") &&
          !t.url.startsWith("chrome://")
      );
      resolvedTargetId = preferred?.targetId;
    }

    if (resolvedTargetId) {
      const winRes = await sendCdp("Browser.getWindowForTarget", { targetId: resolvedTargetId }).catch(() => null);
      const winId = winRes?.result?.windowId as number | undefined;
      const winState = winRes?.result?.bounds?.windowState as string | undefined;
      if (winId !== undefined && winState === "minimized") {
        await sendCdp("Browser.setWindowBounds", {
          windowId: winId,
          bounds: { windowState: "normal" },
        }).catch(() => {});
      }
      await sendCdp("Target.activateTarget", { targetId: resolvedTargetId }).catch(() => {});
      // Allow Chrome compositor one frame tick to compute non-zero visualViewport dimensions
      await new Promise((r) => setTimeout(r, 150));
    }
  } catch {
    // Best-effort preflight should never mask downstream MCP behavior
  } finally {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
}
