# IoT MCP Service (`iot_mcp_service`)

Lightweight All-in-One IoT Hub built with **Node.js 24 (TypeScript ESM)**, **`node:sqlite`**, **`@modelcontextprotocol/sdk`** (Streamable HTTP `/mcp`), and a static **RWD Web Dashboard** (`/`).

Replaces `brandicast/mimosa` with:
- Per-socket TCP `9613` line buffering (`\0` stripping, `\n` framing, 256 KB overflow guard) and full `eventLog[]` array traversal.
- Dual-channel Philio Gateway integration (`TCP 9613` push + `HTTP CGI /sdk.cgi` & `/network.cgi` with RF Busy serial retry queue).
- SQLite WAL Hybrid Schema with 30-day retention and monotonic `EnergyTotalizer` power-loss counter-reset compensation.
- Role-based Multi-Agent MCP Server (`readonly` / `control` / `admin`) + Scheme B LAN Dashboard (read-only by default, password unlock cookie for writes).

---

## Quick Start (Local Development)

1. Install dependencies (Node.js 24+ required):
   ```bash
   npm install
   ```

2. Create `.env` from `.env.example` and populate your secrets (see [Generating Secrets & Tokens (`.env`)](#generating-secrets--tokens-env) below) along with your Philio Gateway credentials (`PHILIO_GATEWAY_HOST`, `PHILIO_GATEWAY_USER`, `PHILIO_GATEWAY_PASS`).

3. Optional: Run the sanitized local gateway probe (reads `.env`, masks all credentials):
   ```bash
   npm run probe:gateway
   ```
   Also make sure your Philio Gateway's socket target IP and port point to this host (see [Philio Gateway Configuration (TCP Push Setup)](#philio-gateway-configuration-tcp-push-setup)).

4. Run typecheck, build, and automated tests:
   ```bash
   npm run typecheck
   npm run build
   npm test
   ```

5. Start the service:
   ```bash
   npm run start
   ```

---

## Generating Secrets & Tokens (`.env`)

### 1. `DASHBOARD_ADMIN_PASS_HASH` (Dashboard Unlock Password Hash)

Used to unlock write/admin controls in the Web Dashboard (Scheme B). Run the built-in helper (password must be at least 4 characters):

```bash
# Interactive prompt
npm run hash:password

# Or pass the password as an argument
npm run hash:password -- "your-strong-password"
```

Copy the printed `DASHBOARD_ADMIN_PASS_HASH=scrypt:<salt>:<hash>` line into `.env`.

### 2. `DASHBOARD_COOKIE_SECRET` (Cookie Signing Key)

Used as the HMAC signing key for the Dashboard's `HttpOnly` unlock cookie (must be **32+ characters**). Generate an independent 64-character hex secret (do **not** reuse your login password):

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Paste the output after `DASHBOARD_COOKIE_SECRET=` in `.env`. Rotating this secret only invalidates existing unlocked browser cookies—users can simply unlock again with the admin password.

### 3. `MCP_TOKENS` (Multi-Agent Bearer Tokens)

Generate a strong random Bearer token for each MCP client (`readonly` / `control` / `admin`):

```bash
# Generate a single random token
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"

# Or generate a complete 3-role MCP_TOKENS line in one step
node -e "const c=require('crypto'); const g=()=>c.randomBytes(24).toString('base64url'); console.log('MCP_TOKENS=gemini_agent:readonly:'+g()+';desktop_agent:control:'+g()+';admin_agent:admin:'+g())"
```

Two formats are supported in `.env`:
- **Semicolon-separated**: `name:role:token;name2:role2:token2`
- **JSON array**: `[{"name":"gemini_agent","role":"readonly","token":"..."}]`

---

## Philio Gateway Configuration (TCP Push Setup)

While Channel B (HTTP CGI polling and device control) works as soon as `.env` has your Gateway host and credentials, **Channel A (real-time TCP event push on `PHILIO_TCP_PORT`, default `9613`) requires configuring the Philio Gateway to push events to this service's IP and port**.

Per Philio Gateway SDK v0.39 Section 11.7 (`Socket`), configure the Gateway over HTTP (Gateway V1.72+ requires HTTP Basic Auth):

### 1. Check Current Gateway Socket Settings

```bash
curl -u "<USER>:<PASS>" "http://<GATEWAY_IP>/network.cgi?getsocketaddr"
curl -u "<USER>:<PASS>" "http://<GATEWAY_IP>/network.cgi?getsocketport"
curl -u "<USER>:<PASS>" "http://<GATEWAY_IP>/network.cgi?getsocketsec"
```

### 2. Set Socket Server IP, Port, and Commit

1. **Set socket server IP** (e.g., `<SERVER_IP>` for VM deployment, or your local dev machine's LAN IP):
   ```bash
   curl -u "<USER>:<PASS>" "http://<GATEWAY_IP>/network.cgi?setsocketaddr=<SERVER_IP>"
   ```
2. **Set socket server port** (must match `PHILIO_TCP_PORT` in `.env`, default `9613`):
   ```bash
   curl -u "<USER>:<PASS>" "http://<GATEWAY_IP>/network.cgi?setsocketport=9613"
   ```
3. **Commit the changes** (**required** for the new IP and port to take effect):
   ```bash
   curl -u "<USER>:<PASS>" "http://<GATEWAY_IP>/network.cgi?socketcommit"
   ```

> **Notes:**
> - You can also open those URLs directly in a LAN browser (the Gateway will prompt for Basic Auth).
> - Ensure `getsocketsec` is `0` (plain TCP; if not, run `network.cgi?setsocketsec=0` before `socketcommit`), and ensure your host firewall / Docker port mapping exposes `9613/tcp`.
> - When migrating from legacy `mimosa` on `<SERVER_IP>:9613`, stop the old `mimosa` container before starting `iot_mcp_service` so port `9613` does not conflict.

---

## MCP Client Configuration (Streamable HTTP)

Endpoint: `http://<SERVER_IP>:3010/mcp` (LAN / Docker internal network only; **do not expose `/mcp` to the public internet**).

```json
{
  "mcpServers": {
    "iot-home": {
      "type": "streamable-http",
      "url": "http://<SERVER_IP>:3010/mcp",
      "headers": {
        "Authorization": "Bearer <token-from-MCP_TOKENS>"
      }
    }
  }
}
```

### Roles (`MCP_TOKENS`)
- `readonly`: Reads `iot://*` resources and query tools (`list_devices`, `get_device_state`, `query_events`, `get_alerts`, `get_energy_report`).
- `control`: Includes `readonly` + `control_switch`, `set_dimmer`, `trigger_scene`, `refresh_device_state`.
- `admin`: Includes `control` + `set_device_config`.

---

## Docker Deployment

```bash
docker compose up -d --build
```

- Persistent directories `./data` -> `/app/data` and `./logs` -> `/app/logs` are mounted as full directories so SQLite WAL (`iot.db-wal`, `iot.db-shm`) and size-rotated logs (`app.log`..`app.log.5`, 10 MB x 5) remain intact across container rebuilds.
- Container memory limit is capped at `256m` in `docker-compose.yml`.
