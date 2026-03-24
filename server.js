/**
 * Ryobi GDO Local TiwiConnect Spoof Server
 *
 * Impersonates tti.tiwiconnect.com so the GD201 talks to this server
 * instead of Ryobi's cloud. Exposes a REST API for Hubitat/HA to call.
 *
 * Endpoints (REST):
 *   GET  /api/devices?username=X&password=X  → device list (for GDO initial setup)
 *   GET  /api/status                          → current door states
 *   POST /api/door/:doorId/open               → send open command
 *   POST /api/door/:doorId/close              → send close command
 *   GET  /health                              → liveness probe
 *
 * WebSocket:
 *   ws[s]://host/api/wsrpc                   → GDO device connects here
 */

'use strict';

const http        = require('http');
const https       = require('https');
const fs          = require('fs');
const path        = require('path');
const { URL }     = require('url');
const WebSocket   = require('ws');

// ─── Config ────────────────────────────────────────────────────────────────
const PORT_HTTP  = parseInt(process.env.PORT_HTTP  || '80',  10);
const PORT_HTTPS = parseInt(process.env.PORT_HTTPS || '443', 10);
const TLS_CERT   = process.env.TLS_CERT_PATH || '/certs/tls.crt';
const TLS_KEY    = process.env.TLS_KEY_PATH  || '/certs/tls.key';
const API_TOKEN  = process.env.API_TOKEN     || '';        // optional bearer auth for REST
const LOG_LEVEL  = process.env.LOG_LEVEL     || 'info';    // debug | info | warn | error

// ─── Logging ───────────────────────────────────────────────────────────────
const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const lvl    = LEVELS[LOG_LEVEL] ?? 1;
const log = {
  debug : (...a) => lvl <= 0 && console.debug ('[DEBUG]', ...a),
  info  : (...a) => lvl <= 1 && console.info  ('[INFO] ', ...a),
  warn  : (...a) => lvl <= 2 && console.warn  ('[WARN] ', ...a),
  error : (...a) => lvl <= 3 && console.error ('[ERROR]', ...a),
};

// ─── Door State Store ──────────────────────────────────────────────────────
// Keyed by doorId (varName).  Updated by push messages from the device.
// doorState values:  0=closed  1=open  2=closing  3=opening
const STATE_LABELS = ['closed', 'open', 'closing', 'opening'];
const doors = new Map();   // doorId → { state, position, lightOn, lastSeen, ws }

function ensureDoor(id) {
  if (!doors.has(id)) {
    doors.set(id, { state: -1, position: null, lightOn: false, lastSeen: null, ws: null });
  }
  return doors.get(id);
}

// ─── Connected device WebSocket sessions ───────────────────────────────────
// Maps doorId → WebSocket (only the most recent connection per door)
const sessions = new Map();

// ─── REST API helpers ──────────────────────────────────────────────────────
function send(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type'  : 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    'Access-Control-Allow-Origin': '*',
  });
  res.end(payload);
}

function authOk(req) {
  if (!API_TOKEN) return true;
  const hdr = req.headers['authorization'] || '';
  return hdr === `Bearer ${API_TOKEN}`;
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; });
    req.on('end',  () => { try { resolve(JSON.parse(data || '{}')); } catch(e) { reject(e); }});
    req.on('error', reject);
  });
}

// ─── TiwiConnect protocol helpers ──────────────────────────────────────────
function authSuccessMsg(id) {
  return JSON.stringify({
    jsonrpc : '2.0',
    id,
    result  : { auth: 'ok', authorised: true },
  });
}

function buildCommand(doorId, doorCommand) {
  // doorCommand: 1=open, 0=close
  // moduleType 11 / portId 4 matches GD201 (confirmed by community research)
  return JSON.stringify({
    jsonrpc : '2.0',
    method  : 'gdoModuleCommand',
    params  : {
      msgType   : 16,
      moduleType: 11,
      portId    : 4,
      moduleMsg : { doorCommand },
      topic     : doorId,
    },
  });
}

function buildLightCommand(doorId, on) {
  return JSON.stringify({
    jsonrpc : '2.0',
    method  : 'gdoModuleCommand',
    params  : {
      msgType   : 16,
      moduleType: 5,
      portId    : 7,
      moduleMsg : { lightState: on },
      topic     : doorId,
    },
  });
}

/**
 * Parse a push update from the device.
 * The GDO sends something like:
 * {
 *   "jsonrpc": "2.0",
 *   "method": "wskAttributeUpdateNtfy",
 *   "params": {
 *     "varName": "<doorId>",
 *     "attributes": {
 *       "garageDoor_7": { "doorState": { "value": 0 }, "doorPosition": { "value": 0 } },
 *       "modulePort_7": { "portStatus": { "value": 1 } }
 *     }
 *   }
 * }
 *
 * Also handles the older flat format seen in some firmware versions.
 */
function parseDeviceUpdate(msg, doorId) {
  try {
    const data = typeof msg === 'string' ? JSON.parse(msg) : msg;
    log.debug('Device msg:', JSON.stringify(data));

    const method = data.method || '';
    const params = data.params || {};

    if (method === 'srvWebSocketAuth') {
      // The device itself sometimes sends auth; treat as handshake echo — ignore
      return null;
    }

    if (method === 'wskAttributeUpdateNtfy' || method === 'gdoNotification') {
      const attrs  = params.attributes || params;
      const id     = params.varName || doorId;
      const door   = ensureDoor(id);
      door.lastSeen = new Date().toISOString();

      // Walk all attribute keys looking for garageDoor_N
      for (const [key, val] of Object.entries(attrs)) {
        if (/^garageDoor_\d+$/.test(key)) {
          if (val?.doorState?.value !== undefined) {
            const prev = door.state;
            door.state = val.doorState.value;
            if (prev !== door.state) {
              log.info(`Door ${id}: ${STATE_LABELS[prev] ?? prev} → ${STATE_LABELS[door.state] ?? door.state}`);
            }
          }
          if (val?.doorPosition?.value !== undefined) {
            door.position = val.doorPosition.value;
          }
        }
        if (/^modulePort_\d+$/.test(key)) {
          // light state often lives here
          if (val?.lightState?.value !== undefined) {
            door.lightOn = Boolean(val.lightState.value);
          }
        }
      }
      return { id, door };
    }

    // Unknown method — log at debug
    log.debug(`Unhandled device method: ${method}`);
    return null;
  } catch (e) {
    log.warn('Failed to parse device message:', e.message, '| raw:', msg);
    return null;
  }
}

// ─── WebSocket server (handles device connections) ─────────────────────────
function createWss(server) {
  const wss = new WebSocket.Server({ server, path: '/api/wsrpc' });

  wss.on('connection', (ws, req) => {
    const ip = req.socket.remoteAddress;
    log.info(`Device connected from ${ip}`);
    let deviceId = null;
    let authed   = false;
    let pingTimer;

    // Keep-alive ping every 30 s (mirrors Ryobi cloud behaviour)
    pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 30_000);

    ws.on('message', raw => {
      let data;
      try { data = JSON.parse(raw); } catch { return; }

      // ── Auth handshake ──────────────────────────────────────────────────
      if (data.method === 'srvWebSocketAuth') {
        const reqId = data.id ?? 3;
        deviceId    = data.params?.varName;   // this is the email, not doorId
        authed      = true;
        log.info(`Auth from varName=${deviceId}`);
        ws.send(authSuccessMsg(reqId));
        return;
      }

      if (!authed) {
        log.warn('Unauthenticated message from device — ignoring');
        return;
      }

      // ── State update push ───────────────────────────────────────────────
      const parsed = parseDeviceUpdate(data, deviceId);
      if (parsed) {
        // Register this ws for the specific door so we can send commands
        const { id } = parsed;
        if (id && !sessions.has(id)) {
          log.info(`Registered door session: ${id}`);
        }
        if (id) {
          sessions.set(id, ws);
          ensureDoor(id).ws = ws;
        }
      }
    });

    ws.on('pong', () => log.debug(`Pong from device ${deviceId}`));

    ws.on('close', (code, reason) => {
      log.info(`Device ${deviceId} disconnected (${code}): ${reason}`);
      clearInterval(pingTimer);
      // Clean up session map
      for (const [id, sock] of sessions.entries()) {
        if (sock === ws) sessions.delete(id);
      }
    });

    ws.on('error', err => log.error(`Device WS error (${deviceId}):`, err.message));
  });

  return wss;
}

// ─── HTTP request router ───────────────────────────────────────────────────
async function handleRequest(req, res) {
  const u    = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const path = u.pathname;
  const meth = req.method;

  log.debug(`${meth} ${path}`);

  // CORS pre-flight
  if (meth === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin' : '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    });
    return res.end();
  }

  // ── Health / liveness ────────────────────────────────────────────────────
  if (path === '/health') {
    return send(res, 200, { ok: true, doors: doors.size, sessions: sessions.size });
  }

  // ── GET /api/devices  (called by GDO on boot to get its own device list) ─
  // Also called by clients wanting to discover doorIds.
  if (path === '/api/devices' && meth === 'GET') {
    const list = [...doors.entries()].map(([id, d]) => ({
      _id          : id,
      varName      : id,
      enabled      : true,
      deviceTypeIds: ['GD201'],
      metaData     : {
        name       : `Garage Door ${id.slice(-4)}`,
        description: 'RYOBI Connected Garage Door Opener Master Unit',
      },
    }));

    // If no doors registered yet, return empty (device will push state on connect)
    return send(res, 200, { result: list });
  }

  // ── GET /api/login  (device posts creds on initial setup) ────────────────
  if (path === '/api/login' && meth === 'POST') {
    let body;
    try { body = await parseBody(req); } catch { return send(res, 400, { error: 'bad body' }); }
    log.info(`Login from ${body.username}`);
    // Return a fake API key — the device stores this and uses it in WS auth
    return send(res, 200, {
      result: {
        auth    : 'ok',
        apiKey  : process.env.FAKE_API_KEY || 'ryobilocl',
        username: body.username,
      },
    });
  }

  // ── REST API for Hubitat / Home Assistant ─────────────────────────────────
  // Require bearer token if API_TOKEN is set
  if (!authOk(req)) return send(res, 401, { error: 'unauthorized' });

  // GET /api/status  → all door states
  if (path === '/api/status' && meth === 'GET') {
    const out = {};
    for (const [id, d] of doors.entries()) {
      out[id] = {
        state      : d.state,
        stateLabel : STATE_LABELS[d.state] ?? 'unknown',
        position   : d.position,
        lightOn    : d.lightOn,
        connected  : sessions.has(id),
        lastSeen   : d.lastSeen,
      };
    }
    return send(res, 200, out);
  }

  // POST /api/door/:doorId/open
  const openMatch  = path.match(/^\/api\/door\/([^/]+)\/open$/);
  const closeMatch = path.match(/^\/api\/door\/([^/]+)\/close$/);
  const lightMatch = path.match(/^\/api\/door\/([^/]+)\/light\/(on|off)$/);

  if ((openMatch || closeMatch || lightMatch) && meth === 'POST') {
    const doorId = (openMatch || closeMatch || lightMatch)[1];
    const ws     = sessions.get(doorId);

    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return send(res, 503, { error: 'door not connected', doorId });
    }

    let cmd;
    if (openMatch)              cmd = buildCommand(doorId, 1);
    else if (closeMatch)        cmd = buildCommand(doorId, 0);
    else if (lightMatch) {
      const on = lightMatch[2] === 'on';
      cmd = buildLightCommand(doorId, on);
    }

    ws.send(cmd, err => {
      if (err) {
        log.error(`Send cmd to ${doorId} failed:`, err.message);
        return send(res, 500, { error: err.message });
      }
      log.info(`Command sent to ${doorId}: ${cmd}`);
      send(res, 200, { ok: true, doorId, command: cmd });
    });
    return;
  }

  send(res, 404, { error: 'not found' });
}

// ─── Boot ──────────────────────────────────────────────────────────────────
function start() {
  // Always start plain HTTP (useful inside k8s, TLS terminated at ingress)
  const httpServer = http.createServer(handleRequest);
  createWss(httpServer);
  httpServer.listen(PORT_HTTP, () => log.info(`HTTP  listening on :${PORT_HTTP}`));

  // Start HTTPS only if cert files exist (for direct TLS without ingress)
  if (fs.existsSync(TLS_CERT) && fs.existsSync(TLS_KEY)) {
    const tlsOpts = {
      cert: fs.readFileSync(TLS_CERT),
      key : fs.readFileSync(TLS_KEY),
    };
    const httpsServer = https.createServer(tlsOpts, handleRequest);
    createWss(httpsServer);
    httpsServer.listen(PORT_HTTPS, () => log.info(`HTTPS listening on :${PORT_HTTPS}`));
  } else {
    log.warn(`TLS cert not found at ${TLS_CERT} — HTTPS disabled. Use ingress for TLS.`);
  }

  process.on('SIGTERM', () => {
    log.info('SIGTERM — shutting down');
    process.exit(0);
  });
}

start();
