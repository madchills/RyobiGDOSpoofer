# Ryobi GD201 Local Server — Setup Guide

## Architecture

```
GD201 (Wi-Fi)
    │  DNS: tti.tiwiconnect.com → 192.168.1.50 (your k8s LB IP)
    ▼
ryobi-local-server (Node.js in k8s)
    │  WebSocket: wss://tti.tiwiconnect.com/api/wsrpc
    │  REST:      GET /api/devices, POST /api/login
    ▼
REST API  →  Hubitat HTTP driver  /  Home Assistant REST integration
    GET  /api/status
    POST /api/door/:id/open
    POST /api/door/:id/close
    POST /api/door/:id/light/on|off
```

---

## Step 1 — Build & push the image

```bash
docker build -t YOUR_REGISTRY/ryobi-local-server:latest .
docker push YOUR_REGISTRY/ryobi-local-server:latest
```

If you're running a local registry (e.g. on k3s):
```bash
docker build -t localhost:5000/ryobi-local-server:latest .
docker push localhost:5000/ryobi-local-server:latest
```

---

## Step 2 — Edit the manifests

In `k8s/manifests.yaml`, change:

| Field | What to set |
|-------|-------------|
| `YOUR_REGISTRY/ryobi-local-server:latest` | Your actual image path |
| `metallb.universe.tf/loadBalancerIPs` | A free static IP on your LAN (e.g. `192.168.1.50`) |
| `CHANGE_ME_STRONG_RANDOM_TOKEN` | Run `openssl rand -hex 24` and paste the result |

---

## Step 3 — Deploy

```bash
# Install cert-manager (if not already installed)
kubectl apply -f https://github.com/cert-manager/cert-manager/releases/latest/download/cert-manager.yaml
kubectl -n cert-manager rollout status deploy/cert-manager --timeout=120s

# Deploy everything
kubectl apply -f k8s/manifests.yaml

# Watch it come up
kubectl -n ryobi get pods -w
```

---

## Step 4 — DNS override (critical)

The GD201 must resolve `tti.tiwiconnect.com` to your LB IP (`192.168.1.50` in the example).

### Option A — Pi-hole / AdGuard Home (recommended)
Add a DNS rewrite:
```
tti.tiwiconnect.com  →  192.168.1.50
```

### Option B — Router custom DNS (e.g. pfSense, OPNsense, Unifi)
Add a host override in your DNS resolver for `tti.tiwiconnect.com → 192.168.1.50`.

### Option C — Hosts file test (laptop only, not the GDO)
```
192.168.1.50  tti.tiwiconnect.com
```

> ⚠️ The DNS override must affect the GDO device, not just your computer.
> It needs to apply network-wide via your router or Pi-hole.

---

## Step 5 — TLS Certificate

The GDO connects via `wss://` (TLS). The cert-manager manifest creates a self-signed
cert for `tti.tiwiconnect.com`. Whether the GDO accepts it depends on the firmware.

### Test first — does the GDO validate TLS?

After DNS is pointed at your server, watch the logs:

```bash
kubectl -n ryobi logs -f deploy/ryobi-server
```

**If you see** `Device connected from ...` → The GDO accepted the cert. Done!

**If the GDO won't connect** (no log output, or TLS errors), see the
[TLS Fallback](#tls-fallback--mitmproxy) section below.

---

## Step 6 — Find your Door ID

After the GDO connects and pushes its first state update, the door ID appears in logs:

```
[INFO]  Auth from varName=you@email.com
[INFO]  Registered door session: a1bc2345d6e7
```

Or query the REST API:
```bash
curl http://192.168.1.50/api/status
```

---

## Step 7 — Test commands

```bash
TOKEN="your_api_token_here"
DOOR_ID="a1bc2345d6e7"
BASE="http://192.168.1.50"

# Check status
curl -H "Authorization: Bearer $TOKEN" $BASE/api/status

# Open
curl -X POST -H "Authorization: Bearer $TOKEN" $BASE/api/door/$DOOR_ID/open

# Close
curl -X POST -H "Authorization: Bearer $TOKEN" $BASE/api/door/$DOOR_ID/close
```

---

## Hubitat Driver

Add a **Virtual HTTP Device** in Hubitat using the following settings:

| Setting | Value |
|---------|-------|
| URL | `http://192.168.1.50` |
| Authorization | `Bearer YOUR_TOKEN` |
| Open command | `POST /api/door/DOOR_ID/open` |
| Close command | `POST /api/door/DOOR_ID/close` |
| Status poll | `GET /api/status` (parse `stateLabel` field) |

A full Hubitat Groovy driver can be built from the REST API above — ask for it!

---

## Home Assistant

```yaml
# configuration.yaml
cover:
  - platform: rest
    name: "Garage Door"
    resource: http://192.168.1.50/api/door/DOOR_ID
    value_template: "{{ value_json.stateLabel }}"
    open_action:
      service: rest_command.garage_open
    close_action:
      service: rest_command.garage_close
    state_open: "open"
    state_closed: "closed"
    state_opening: "opening"
    state_closing: "closing"

rest_command:
  garage_open:
    url: http://192.168.1.50/api/door/DOOR_ID/open
    method: POST
    headers:
      Authorization: "Bearer YOUR_TOKEN"
  garage_close:
    url: http://192.168.1.50/api/door/DOOR_ID/close
    method: POST
    headers:
      Authorization: "Bearer YOUR_TOKEN"
```

---

## TLS Fallback — mitmproxy

If the GDO refuses your self-signed cert, deploy mitmproxy as a transparent TLS
interceptor in front of the Node.js server:

```yaml
# Add to your k8s deployment: an mitmproxy sidecar or separate pod
# that intercepts port 443, decrypts, and forwards to the Node.js server on port 80.
```

Or more practically, run this on your router/Pi:

```bash
mitmproxy --mode transparent \
  --ssl-insecure \
  --modify-headers '/~s/Host/tti.tiwiconnect.com' \
  -p 443
```

Then point traffic at mitmproxy's IP instead of the Node.js service directly.

Alternatively — run the Node.js server with **HTTP only (port 80)** and
check if the GDO has a fallback mode. Some older IoT firmware will
retry on `ws://` if `wss://` fails.

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT_HTTP` | `80` | HTTP/WS port |
| `PORT_HTTPS` | `443` | HTTPS/WSS port |
| `TLS_CERT_PATH` | `/certs/tls.crt` | Path to TLS certificate |
| `TLS_KEY_PATH` | `/certs/tls.key` | Path to TLS private key |
| `API_TOKEN` | _(empty)_ | Bearer token for REST API. Empty = no auth |
| `FAKE_API_KEY` | `ryobilocl` | Returned to GDO on login (it stores this) |
| `LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |

---

## Troubleshooting

**GDO not connecting:**
- Verify DNS: `nslookup tti.tiwiconnect.com` from a device on your LAN should return your LB IP
- Check the GDO is on Wi-Fi (hold Wi-Fi button until it blinks blue, re-pair if needed)
- Try `LOG_LEVEL=debug` to see all incoming messages

**Commands not working:**
- Confirm the door ID in `/api/status` matches what you're POSTing to
- The `moduleType`/`portId` in `buildCommand()` is `11/4` for GD201 — if it doesn't work, try `5/7` (used by older GD126/GD200 firmware). Check `LOG_LEVEL=debug` output for the device's own outgoing command format to confirm.

**State not updating:**
- The GDO pushes state updates over the same WebSocket — check debug logs for `wskAttributeUpdateNtfy` messages
- The `garageDoor_N` key suffix (e.g. `_7`, `_4`) varies by firmware. The parser handles any `garageDoor_*` key automatically.
