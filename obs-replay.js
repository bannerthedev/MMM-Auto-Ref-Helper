// Minimal OBS WebSocket v5 client used for cheat evidence replays.
//
// Runs locally inside agent.js. Credentials come only from the local helper .env
// (OBS_WEBSOCKET_URL / OBS_WEBSOCKET_PASSWORD) and are never logged or forwarded.
// Uses Node's built-in global WebSocket when available (Node 22+), with an optional
// `ws` fallback for older Node installs. No npm dependency is required here.

const fs = require('fs');
const crypto = require('crypto');

const DEFAULT_OBS_URL = 'ws://127.0.0.1:4455';
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_POLL_MS = 250;
const IDENTIFY_EVENT_SUBSCRIPTIONS = 2047; // All (includes Outputs -> ReplayBufferSaved)

function envValue(env, name) {
  const value = env && env[name] != null ? env[name] : '';
  return String(value).trim().replace(/^['"]|['"]$/g, '').trim();
}

function cleanReason(value, maxLength = 240) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

/** Reads OBS connection settings from the local environment. Never exposes the password. */
function getConfig(env = process.env) {
  const rawUrl = envValue(env, 'OBS_WEBSOCKET_URL');
  const url = rawUrl || DEFAULT_OBS_URL;
  const password = envValue(env, 'OBS_WEBSOCKET_PASSWORD');
  const validUrl = /^wss?:\/\//i.test(url);
  return {
    url,
    password,
    validUrl,
    enabled: Boolean(password) && validUrl,
  };
}

function describeConfig(config) {
  if (!config || !config.password) return 'OBS Replay Buffer: not configured (set OBS_WEBSOCKET_PASSWORD in .env)';
  if (!config.validUrl) return 'OBS Replay Buffer: OBS_WEBSOCKET_URL must start with ws:// or wss://';
  return `OBS Replay Buffer: enabled at ${config.url}`;
}

/** OBS WebSocket v5 Identify authentication string: base64(sha256(base64(sha256(password + salt)) + challenge)). */
function computeIdentifyAuth(password, salt, challenge) {
  const secret = crypto.createHash('sha256')
    .update(String(password) + String(salt), 'utf8')
    .digest('base64');
  return crypto.createHash('sha256')
    .update(secret + String(challenge), 'utf8')
    .digest('base64');
}

function resolveWebSocket(override) {
  if (override) return override;
  if (typeof WebSocket === 'function') return WebSocket;
  try {
    const ws = require('ws');
    return ws && typeof ws === 'function' ? ws : null;
  } catch {
    return null;
  }
}

function addListener(socket, type, handler) {
  if (typeof socket.addEventListener === 'function') socket.addEventListener(type, handler);
  else if (typeof socket.on === 'function') socket.on(type, handler);
}

function eventPayload(arg) {
  if (arg && typeof arg === 'object' && Object.prototype.hasOwnProperty.call(arg, 'data')) return arg.data;
  return arg;
}

function eventCloseCode(arg) {
  if (!arg) return 0;
  if (typeof arg.code === 'number') return arg.code;
  if (arg.error && typeof arg.error.code === 'number') return arg.error.code;
  return 0;
}

function dataToText(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  return null;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scrub(text, config) {
  let out = String(text == null ? '' : text);
  if (config && config.password) out = out.split(config.password).join('***');
  return cleanReason(out, 240);
}

function replayFilesEqual(a, b) {
  if (!a || !b) return false;
  const left = String(a);
  const right = String(b);
  if (process.platform === 'win32') return left.toLowerCase() === right.toLowerCase();
  return left === right;
}

/**
 * Connects to OBS, triggers SaveReplayBuffer and waits for the new replay file.
 * Resolves { ok: true, path, bytes } or { ok: false, reason }. Never rejects.
 * Options are injectable for tests (WebSocketImpl, fsImpl, timeoutMs, pollMs).
 */
function saveReplayBuffer(options = {}) {
  const config = options.config || getConfig(options.env || process.env);
  if (!config.password) {
    return Promise.resolve({ ok: false, reason: 'OBS WebSocket password is not configured' });
  }
  if (!config.validUrl) {
    return Promise.resolve({ ok: false, reason: 'OBS WebSocket URL must start with ws:// or wss://' });
  }
  const WebSocketImpl = resolveWebSocket(options.WebSocketImpl);
  if (!WebSocketImpl) {
    return Promise.resolve({ ok: false, reason: 'No WebSocket client is available (use Node.js 22+ or install ws)' });
  }
  const fsImpl = options.fsImpl || fs;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const pollMs = Number(options.pollMs) > 0 ? Number(options.pollMs) : DEFAULT_POLL_MS;

  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    let requestCounter = 0;
    let baselinePath = '';
    let baselineMtimeMs = 0;
    let savedEventPath = '';
    let triggerStartedAt = 0;
    let sessionStarted = false;
    const pending = new Map();

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      for (const entry of pending.values()) {
        try { clearTimeout(entry.timer); } catch { }
        try { entry.resolve({ ok: false, code: 0, comment: 'OBS connection closed', data: {} }); } catch { }
      }
      pending.clear();
      if (socket) {
        try { socket.close(); } catch { }
      }
      resolve(result);
    };
    const fail = (reason) => finish({ ok: false, reason: scrub(reason, config) });

    const totalTimer = setTimeout(() => {
      fail('OBS WebSocket timed out waiting for the replay buffer');
    }, timeoutMs);

    const request = (requestType, requestData = {}) => new Promise((resolveRequest) => {
      if (settled || !socket) {
        resolveRequest({ ok: false, code: 0, comment: 'OBS connection is closed', data: {} });
        return;
      }
      const requestId = `autoref-${Date.now()}-${++requestCounter}`;
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolveRequest({ ok: false, code: 0, comment: 'OBS request timed out', data: {} });
      }, Math.max(500, Math.min(4000, timeoutMs)));
      pending.set(requestId, {
        timer,
        resolve: (response) => {
          clearTimeout(timer);
          pending.delete(requestId);
          resolveRequest(response);
        },
      });
      try {
        socket.send(JSON.stringify({
          op: 6,
          d: { requestType, requestId, requestData },
        }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(requestId);
        resolveRequest({ ok: false, code: 0, comment: (err && err.message) || String(err), data: {} });
      }
    });

    const replayReady = (filePath) => {
      if (!filePath) return null;
      let stat;
      try { stat = fsImpl.statSync(filePath); } catch { return null; }
      if (!stat || typeof stat.isFile === 'function' && !stat.isFile()) return null;
      if (!(stat.size > 0)) return null;
      const mtime = Number(stat.mtimeMs) || 0;
      if (replayFilesEqual(filePath, baselinePath)) {
        // Same path can only count when OBS overwrote it after this save request.
        if (!(mtime > baselineMtimeMs + 200) && !(mtime >= triggerStartedAt - 1000)) return null;
      }
      return { bytes: stat.size };
    };

    const waitForReplay = async () => {
      while (!settled) {
        let candidate = savedEventPath;
        if (!candidate) {
          const last = await request('GetLastReplayBufferReplay');
          if (settled) return;
          if (last.ok && last.data && last.data.savedReplayPath)
            candidate = String(last.data.savedReplayPath);
        }
        if (candidate) {
          const ready = replayReady(candidate);
          if (ready) {
            finish({ ok: true, path: candidate, bytes: ready.bytes });
            return;
          }
        }
        await wait(pollMs);
      }
    };

    const startSession = async () => {
      try {
        // Remember the previous replay so a stale path can never be accepted as the new clip.
        const previous = await request('GetLastReplayBufferReplay');
        if (settled) return;
        if (previous.ok && previous.data && previous.data.savedReplayPath) {
          baselinePath = String(previous.data.savedReplayPath);
          try {
            const stat = fsImpl.statSync(baselinePath);
            baselineMtimeMs = Number(stat && stat.mtimeMs) || 0;
          } catch { baselineMtimeMs = 0; }
        }
        triggerStartedAt = Date.now();
        const save = await request('SaveReplayBuffer');
        if (settled) return;
        if (!save.ok) {
          fail('OBS could not save the replay buffer: ' +
            (save.comment || ('request failed with code ' + save.code)));
          return;
        }
        await waitForReplay();
      } catch (err) {
        fail((err && err.message) || String(err));
      }
    };

    const handleMessage = (msg) => {
      if (settled || !msg || typeof msg !== 'object') return;
      if (msg.op === 0) {
        const hello = msg.d || {};
        const authInfo = hello.authentication;
        const identify = {
          rpcVersion: 1,
          eventSubscriptions: IDENTIFY_EVENT_SUBSCRIPTIONS,
        };
        if (authInfo && authInfo.challenge && authInfo.salt) {
          if (!config.password) {
            fail('OBS WebSocket authentication is required (set OBS_WEBSOCKET_PASSWORD in .env)');
            return;
          }
          identify.authentication = computeIdentifyAuth(config.password, authInfo.salt, authInfo.challenge);
        }
        try {
          socket.send(JSON.stringify({ op: 1, d: identify }));
        } catch (err) {
          fail('Could not identify with OBS: ' + ((err && err.message) || String(err)));
        }
        return;
      }
      if (msg.op === 2) {
        if (!sessionStarted) {
          sessionStarted = true;
          startSession();
        }
        return;
      }
      if (msg.op === 7) {
        const response = msg.d || {};
        const entry = pending.get(response.requestId);
        if (!entry) return;
        const status = response.requestStatus || {};
        entry.resolve({
          ok: status.result === true,
          code: Number(status.code) || 0,
          comment: status.comment || '',
          data: response.responseData || {},
        });
        return;
      }
      if (msg.op === 5) {
        const d = msg.d || {};
        if (d.eventType === 'ReplayBufferSaved') {
          const saved = d.eventData && d.eventData.savedReplayPath;
          if (saved && !savedEventPath) savedEventPath = String(saved);
        }
      }
    };

    try {
      socket = new WebSocketImpl(config.url);
    } catch (err) {
      fail('Could not connect to OBS WebSocket: ' + ((err && err.message) || String(err)));
      return;
    }

    addListener(socket, 'message', (event) => {
      const raw = eventPayload(event);
      const text = dataToText(raw);
      if (text != null) {
        try { handleMessage(JSON.parse(text)); }
        catch { }
        return;
      }
      if (raw && typeof raw.text === 'function') {
        raw.text().then((value) => {
          try { handleMessage(JSON.parse(value)); }
          catch { }
        }).catch(() => { });
      }
    });
    addListener(socket, 'error', (event) => {
      const code = eventCloseCode(event);
      const message = event && event.message ? event.message : '';
      fail('Could not connect to OBS WebSocket' +
        (code ? ` (code ${code})` : '') + (message ? `: ${message}` : ''));
    });
    addListener(socket, 'close', (event) => {
      const code = eventCloseCode(event);
      if (code === 4009) {
        fail('OBS WebSocket rejected the password (check OBS_WEBSOCKET_PASSWORD)');
        return;
      }
      fail('OBS WebSocket closed' + (code ? ` (code ${code})` : ''));
    });
  });
}

module.exports = {
  DEFAULT_OBS_URL,
  getConfig,
  describeConfig,
  computeIdentifyAuth,
  resolveWebSocket,
  saveReplayBuffer,
};
