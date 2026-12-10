# Remote access: connect ChatGPT, Claude.ai and other web apps

Web AI apps run in the cloud, so they can't reach `127.0.0.1` on your computer. You need a **tunnel**: a program on your PC that keeps a connection open to a public **https** address and forwards requests to the bridge.

```
ChatGPT ──https──▶ public address (tunnel) ──▶ tunnel program on your PC ──▶ 127.0.0.1:37190/mcp
```

The bridge itself never listens on the internet. Only the tunnel does, and every request still needs your token or an OAuth approval.

> The examples use port **37190**, the extension's default. Check the port in the Control Center if you changed it.

## Which option should I pick?

| Option | Cost | Account | Address stays the same? | Effort | Best for |
| --- | --- | --- | --- | --- | --- |
| [Cloudflare Quick Tunnel](#option-1-cloudflare-quick-tunnel-try-it-in-1-minute) | Free | No | No, changes every start | 1 minute | Trying it out |
| [ngrok](#option-2-ngrok-free-static-address) | Free plan | Yes | Yes (1 free static domain) | 5 minutes | Most people |
| [Tailscale Funnel](#option-3-tailscale-funnel) | Free | Yes | Yes | 10 minutes | People already on Tailscale |
| [Cloudflare named tunnel](#option-4-cloudflare-named-tunnel-your-own-domain) | Free | Yes + own domain | Yes | 15 minutes | You own a domain on Cloudflare |
| [FRP on your own VPS](#option-5-frp-on-your-own-server-full-control) | Free (e.g. Oracle Always Free) | VPS | Yes | 30–60 minutes | Full control, no third party |

After any option, finish with [Connect the AI app](#connect-the-ai-app).

---

## Option 1: Cloudflare Quick Tunnel (try it in 1 minute)

1. Download `cloudflared` from [Cloudflare's downloads page](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) (on Windows: `winget install --id Cloudflare.cloudflared`).
2. Run:
   ```bash
   cloudflared tunnel --url http://127.0.0.1:37190
   ```
3. Copy the `https://<random-words>.trycloudflare.com` address it prints. That is your public URL.

The address changes every time you restart `cloudflared`, so you'd have to update the connector in your AI app each time. Use another option for daily use.

## Option 2: ngrok (free static address)

1. Sign up at [ngrok.com](https://ngrok.com), install the agent and run the `ngrok config add-authtoken …` command shown on your dashboard.
2. On the dashboard, open **Domains** and claim your free static domain (for example `your-name.ngrok-free.app`).
3. Run:
   ```bash
   ngrok http 37190 --url=https://your-name.ngrok-free.app
   ```

Your public URL is `https://your-name.ngrok-free.app`. On the free plan, ngrok shows a one-time warning page when you open the URL in a browser (for example the OAuth consent page); click **Visit Site**.

## Option 3: Tailscale Funnel

1. Install [Tailscale](https://tailscale.com/download) and sign in.
2. Enable HTTPS and Funnel for your tailnet when the command asks you to.
3. Run:
   ```bash
   tailscale funnel 37190
   ```

Your public URL is the `https://<machine>.<tailnet>.ts.net` address it prints.

## Option 4: Cloudflare named tunnel (your own domain)

If your domain uses Cloudflare DNS:

```bash
cloudflared tunnel login
cloudflared tunnel create ai-mcp
cloudflared tunnel route dns ai-mcp mcp.example.com
cloudflared tunnel run --url http://127.0.0.1:37190 ai-mcp
```

Your public URL is `https://mcp.example.com`. See [Cloudflare's tunnel guide](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) to run it as a service.

## Option 5: FRP on your own server (full control)

[FRP](https://github.com/fatedier/frp) is a free, open-source reverse proxy. `frps` (server) runs on a cheap or free VPS with a public IP; `frpc` (client) runs on your PC.

**You need:**
- A Linux VPS with a public IP. [Oracle Cloud Always Free](https://www.oracle.com/cloud/free/) works.
- A domain or free subdomain pointing at the VPS IP. [DuckDNS](https://www.duckdns.org) gives free subdomains like `my-bridge.duckdns.org`.
- Ports **80**, **443** and **7000** open in the VPS firewall (and the cloud provider's security list).

### 1. On the VPS: frps

Download the [latest FRP release](https://github.com/fatedier/frp/releases) for Linux, then create `frps.toml`:

```toml
bindPort = 7000                 # frpc connects here
vhostHTTPPort = 8080            # web traffic, behind Caddy
auth.method = "token"
auth.token = "<long random secret>"   # same value goes in frpc.toml
```

Start it with `./frps -c frps.toml` (or as a systemd service / Docker container, for example from Coolify).

### 2. On the VPS: https with Caddy

AI apps require https. [Caddy](https://caddyserver.com/docs/install) gets and renews certificates automatically. `/etc/caddy/Caddyfile`:

```
my-bridge.duckdns.org {
    reverse_proxy 127.0.0.1:8080
}
```

Reload Caddy (`sudo systemctl reload caddy`). If you use Coolify, Traefik already does this: point a domain at the frps HTTP port instead.

### 3. On your PC: frpc

Download FRP for your OS and create `frpc.toml` next to `frpc`:

```toml
serverAddr = "<VPS public IP>"
serverPort = 7000
auth.method = "token"
auth.token = "<same secret as frps>"

[[proxies]]
name = "ai-mcp"
type = "http"
localPort = 37190
customDomains = ["my-bridge.duckdns.org"]
```

Run `frpc -c frpc.toml` (Windows: `frpc.exe -c frpc.toml`, or save that line in a `.bat` file and double-click it).

### 4. Check it

Open `https://my-bridge.duckdns.org/health` in a browser. You should see `{"status":"ok","name":"ai-mcp-bridge"}`.

**Never commit `frpc.toml` or `frps.toml`:** they contain your tunnel secret.

---

## Connect the AI app

1. In the Control Center, paste your public URL (for example `https://my-bridge.duckdns.org`) into **Public URL** and save.
2. In your AI app, add a custom MCP connector:
   - **ChatGPT:** Settings → Apps & Connectors → Advanced → enable developer mode → Create connector.
   - **Claude.ai:** Settings → Connectors → Add custom connector.
   - URL: `https://<your public URL>/mcp`, authentication: **OAuth**.
3. A consent page opens. Paste the token from the Control Center and approve.
4. Start a chat and ask the AI to run `bridge_health`.

Menu names change from time to time; look for "connectors", "MCP" or "developer mode" in your app's settings.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `/health` doesn't load | Is the extension running (Control Center shows the server as started)? Is the tunnel program running? Is the port the same in both? |
| The AI app says the connector failed | Use the `/mcp` path and an `https://` URL. |
| `401 Unauthorized` | Re-approve the connector, or rotate the token and connect again. |
| Worked yesterday, not today | Quick Tunnel addresses change; restart frpc / ngrok; check the VPS is up. |
| You posted your token in a screenshot or chat | Rotate it in the Control Center right away. |

## Security checklist

- Use OAuth, then turn off **Allow token in URL** in the Control Center.
- Keep **Ask** mode on if you want to approve shell commands and deletes.
- Stop the tunnel when you're not using it.
