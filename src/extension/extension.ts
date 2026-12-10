import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { BridgeExtensionController } from "./controller.js";
import { renderControlCenterHtml } from "./webviewHtml.js";

let controller: BridgeExtensionController | undefined;
let editorPanel: vscode.WebviewPanel | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  controller = new BridgeExtensionController(context);

  const mediaRoot = vscode.Uri.joinPath(context.extensionUri, "media");

  const bindWebview = (webview: vscode.Webview): vscode.Disposable => {
    webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };
    webview.html = renderControlCenterHtml({
      mediaDir: mediaRoot.fsPath,
      nonce: randomBytes(16).toString("hex"),
      cspSource: webview.cspSource,
      styleUri: webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, "controlCenter.css")).toString(),
      scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, "controlCenter.js")).toString(),
    });

    const subState = controller!.onStateChange((st) => {
      void webview.postMessage({ type: "state", state: st });
    });
    const subMsg = webview.onDidReceiveMessage((msg) => {
      void controller!.handleMessage(msg as Record<string, unknown>);
    });
    return vscode.Disposable.from(subState, subMsg);
  };

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("aiMcpBridge.sidebar", {
      resolveWebviewView(webviewView) {
        const disp = bindWebview(webviewView.webview);
        webviewView.onDidDispose(() => disp.dispose());
      },
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiMcpBridge.open", async () => {
      await vscode.commands.executeCommand("workbench.view.extension.aiMcpBridge");
    }),
    vscode.commands.registerCommand("aiMcpBridge.openInTab", () => {
      if (editorPanel) {
        editorPanel.reveal(vscode.ViewColumn.One);
        return;
      }
      editorPanel = vscode.window.createWebviewPanel(
        "aiMcpBridge.panel",
        "AI MCP Bridge",
        vscode.ViewColumn.One,
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [mediaRoot] }
      );
      const disp = bindWebview(editorPanel.webview);
      editorPanel.onDidDispose(() => {
        disp.dispose();
        editorPanel = undefined;
      });
    }),
    vscode.commands.registerCommand("aiMcpBridge.start", () => controller?.startServer()),
    vscode.commands.registerCommand("aiMcpBridge.stop", () => controller?.stopServer()),
    vscode.commands.registerCommand("aiMcpBridge.restart", () => controller?.restartServer()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void controller?.bindCurrentWorkspaces().then((bound) =>
        bound ? controller?.restartServer() : controller?.stopServer()
      );
    })
  );

  await controller.init();
}

export async function deactivate(): Promise<void> {
  await controller?.dispose();
  controller = undefined;
}
