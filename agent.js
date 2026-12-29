// Gorilla Tag Auto Ref - local PC agent
// Runs on the gaming PC. Polls the cloud bot (Railway) for the latest /autoref command,
// serves it to the BepInEx plugin at http://127.0.0.1:38471/command, and launches
// Gorilla Tag through Steam when a JOIN needs the game opened.

const fs = require('fs');
const path = require('path');
const http = require('http');
const { gorillaTagRunning, launchGorillaTag, STEAM_URI } = require('./game-control');
const { restampForStartup, parseCommand, isFreshJoin } = require('./command-state');
const clipEncode = require('./clip-encode');
const obsReplay = require('./obs-replay');

const ENV_PATH = path.join(__dirname, '.env');
require('dotenv').config({ path: ENV_PATH, override: true, quiet: true });

const BOT_URL = (process.env.RAILWAY_URL || process.env.BOT_URL || '')
  .trim()
  .replace(/^['"]|['"]$/g, '')
  .replace(/\/+$/, '');
const AGENT_TOKEN = (process.env.AGENT_TOKEN || '')
  .trim()
  .replace(/^['"]|['"]$/g, '');
const HOST = '127.0.0.1';
const PORT = Number(process.env.LOCAL_PORT) || 38471;
const POLL_MS = 1000;
const PLUGIN_ONLINE_WINDOW_MS = 5000;
// Plugin clips are 640x360 RGB565 at 10 fps (up to 80 frames = ~36.9 MB raw, ~49.2 MB base64).
const CHEAT_CLIP_BODY_LIMIT = 64 * 1024 * 1024;
const CHEAT_CLIP_MAX_FRAMES = 80;
const CHEAT_CLIP_MAX_RAW_BYTES = 48 * 1024 * 1024;
const CHEAT_CLIP_MAX_BYTES = 8 * 1024 * 1024;
const CHEAT_ALERT_BODY_LIMIT = 16 * 1024;
const OBS_CONFIG = obsReplay.getConfig(process.env);
let obsLastResult = '';
let obsProcessing = Promise.resolve();

if (!BOT_URL || !/^https?:\/\//i.test(BOT_URL)) {
  console.error('Missing RAILWAY_URL (or BOT_URL), e.g. https://your-bot.up.railway.app');
  process.exit(1);
}
if (!AGENT_TOKEN) {
  console.error('Missing AGENT_TOKEN. It must match the AGENT_TOKEN variable on the cloud bot.');
  process.exit(1);
}

let currentCommand = `${Date.now()}|NONE`;
let lastRemoteCommand = null;
let initialized = false;
let pendingLaunch = false;
let lastLaunchAt = 0;
let lastPluginPollAt = 0;
let lastGameRunning = false;
let connected = false;
let lastError = '';

function pluginIsOnline() {
  return Date.now() - lastPluginPollAt < PLUGIN_ONLINE_WINDOW_MS;
}

function applyRemoteCommand(remote, gameRunning) {
  const parsed = parseCommand(remote);
  if (!parsed) {
    console.warn(`[agent] Ignoring malformed cloud command: ${remote}`);
    return;
  }

  if (!initialized) {
    initialized = true;
    lastRemoteCommand = remote;
    currentCommand = remote;
    if (parsed.verb === 'JOIN' && isFreshJoin(remote, Date.now())) {
      console.log(`[agent] Fresh JOIN waiting on startup: ${remote}`);
      handleJoin(gameRunning);
    } else {
      console.log(`[agent] Baseline cloud command '${remote}' (not launched).`);
    }
    return;
  }

  if (remote === lastRemoteCommand) {
    // Keep any locally restamped id; do not overwrite it with the old cloud id.
    return;
  }

  lastRemoteCommand = remote;
  currentCommand = remote;
  console.log(`[agent] Command from cloud: ${remote}`);

  if (parsed.verb === 'JOIN')
    handleJoin(gameRunning);
}

function handleJoin(gameRunning) {
  if (!gameRunning) {
    pendingLaunch = true;
    if (Date.now() - lastLaunchAt > 60000) {
      lastLaunchAt = Date.now();
      console.log(`[agent] Gorilla Tag not running; launching ${STEAM_URI}`);
      launchGorillaTag();
    } else {
      console.log('[agent] Game launch already requested; keeping the new JOIN queued.');
    }
    return;
  }

  if (!pluginIsOnline()) {
    pendingLaunch = true;
    console.log('[agent] Plugin is not polling yet; JOIN will be re-stamped for its first poll.');
  }
}

async function pollOnce() {
  let gameRunning = false;
  try {
    gameRunning = await gorillaTagRunning();
  } catch (err) {
    gameRunning = false;
  }
  lastGameRunning = gameRunning;

  const mod = pluginIsOnline();
  const url = `${BOT_URL}/agent/command?game=${gameRunning ? 1 : 0}&mod=${mod ? 1 : 0}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);

  let remote;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        'Cache-Control': 'no-store',
      },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok)
      throw new Error(`HTTP ${res.status}`);
    remote = (await res.text()).trim();
  } catch (err) {
    clearTimeout(timer);
    const message = err && err.name === 'AbortError' ? 'request timed out' : (err && err.message) || String(err);
    if (connected)
      console.warn(`[agent] Lost cloud bot: ${message}`);
    else if (message !== lastError)
      console.warn(`[agent] Waiting for cloud bot at ${BOT_URL}: ${message}`);
    connected = false;
    lastError = message;
    return;
  }

  if (!connected)
    console.log(`[agent] Connected to cloud bot at ${BOT_URL}`);
  connected = true;
  lastError = '';

  applyRemoteCommand(remote, gameRunning);
}

function cleanAgentText(value, maxLength = 200) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function slugPart(value, maxLength = 24) {
  const slug = String(value || '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength);
  return slug || 'clip';
}

function decodeCheatClipPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw Object.assign(new Error('Cheat clip payload must be a JSON object.'), { status: 400 });

  const width = Number(payload.width);
  const height = Number(payload.height);
  const fps = Number(payload.fps);
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 16 || height < 16 || width > 960 || height > 540 ||
      (width % 2) !== 0 || (height % 2) !== 0) {
    throw Object.assign(new Error('Invalid cheat clip dimensions.'), { status: 400 });
  }
  if (!Number.isInteger(fps) || fps < 1 || fps > 15)
    throw Object.assign(new Error('Invalid cheat clip frame rate.'), { status: 400 });
  if (!Array.isArray(payload.frames) || !payload.frames.length ||
      payload.frames.length > CHEAT_CLIP_MAX_FRAMES) {
    throw Object.assign(new Error('Cheat clip frame count is invalid.'), { status: 400 });
  }

  const frameFormat = payload.frameFormat
    ? String(payload.frameFormat).trim().toLowerCase()
    : 'rgb332';
  if (frameFormat !== 'rgb332' && frameFormat !== 'rgb565')
    throw Object.assign(new Error('Unsupported cheat clip frame format.'), { status: 400 });
  const expected = width * height * (frameFormat === 'rgb565' ? 2 : 1);
  const maxEncodedLength = Math.ceil(expected / 3) * 4 + 4;
  const frames = [];
  let totalBytes = 0;
  for (let i = 0; i < payload.frames.length; i++) {
    const encoded = payload.frames[i];
    if (typeof encoded !== 'string' || encoded.length > maxEncodedLength ||
        (encoded.length % 4) !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      throw Object.assign(new Error(`Cheat clip frame ${i} is not valid base64.`), { status: 400 });
    }
    const frame = Buffer.from(encoded, 'base64');
    if (frame.length !== expected)
      throw Object.assign(new Error(`Cheat clip frame ${i} has the wrong size.`), { status: 400 });
    totalBytes += frame.length;
    if (totalBytes > CHEAT_CLIP_MAX_RAW_BYTES)
      throw Object.assign(new Error('Cheat clip frames are too large.'), { status: 413 });
    frames.push(frame);
  }

  const reasons = Array.isArray(payload.reasons)
    ? payload.reasons.map((r) => cleanAgentText(r, 40)).filter(Boolean).slice(0, 8)
    : [];
  if (!reasons.length) reasons.push('cheating');

  return {
    width,
    height,
    fps,
    frameFormat,
    frames,
    player: cleanAgentText(payload.player, 80) || 'Unknown Player',
    reasons,
    detail: cleanAgentText(payload.detail, 300),
    team1: cleanAgentText(payload.team1, 80),
    team2: cleanAgentText(payload.team2, 80),
    roomCode: cleanAgentText(payload.roomCode, 40),
    recordedAt: cleanAgentText(payload.recordedAt, 40),
    durationSeconds: Number.isFinite(Number(payload.durationSeconds))
      ? Number(payload.durationSeconds)
      : frames.length / fps,
  };
}

async function forwardCheatClip(req, res) {
  let payload;
  try {
    const raw = await readRequestBody(req, CHEAT_CLIP_BODY_LIMIT, 'Cheat clip');
    payload = JSON.parse(raw);
  } catch (err) {
    const status = err && err.status ? err.status : 400;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      error: status === 413 ? 'Cheat clip is too large.' : 'Cheat clip must be valid JSON.',
    }));
    return;
  }

  let clip;
  try {
    clip = decodeCheatClipPayload(payload);
  } catch (err) {
    const status = err && err.status ? err.status : 400;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: (err && err.message) || 'Invalid cheat clip.' }));
    return;
  }

  let encoded;
  try {
    encoded = await clipEncode.encodeClip(clip.frames, clip.width, clip.height, clip.fps, {
      frameFormat: clip.frameFormat,
    });
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    console.warn('[agent] Could not encode cheat clip as MP4:', message);
    const missingFfmpeg = /FFmpeg is required/i.test(message);
    res.writeHead(missingFfmpeg ? 503 : 500, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({
      error: missingFfmpeg
        ? 'FFmpeg is not installed on the host; MP4 clip not uploaded.'
        : 'Could not encode cheat clip as MP4.',
    }));
    return;
  }

  const filename = cheatFilename(clip.reasons, clip.player, encoded.ext);
  const metadata = {
    player: clip.player,
    reasons: clip.reasons,
    detail: clip.detail,
    team1: clip.team1,
    team2: clip.team2,
    roomCode: clip.roomCode,
    recordedAt: clip.recordedAt,
    durationSeconds: clip.durationSeconds,
    fps: clip.fps,
    width: clip.width,
    height: clip.height,
    frameFormat: clip.frameFormat,
    encoder: encoded.encoder,
  };
  const uploaded = await uploadCheatClipToCloud({ filename, encoded, metadata });
  if (uploaded.summary) {
    console.log(`[agent] Cheat clip forwarded (${encoded.encoder}, ${encoded.buffer.length} bytes, ` +
      `${clip.frames.length} frames): HTTP ${uploaded.status}${uploaded.summary}`);
  } else {
    console.warn(`[agent] Cheat clip forward failed: ${uploaded.error}`);
  }
  res.writeHead(uploaded.status, {
    'Content-Type': uploaded.contentType,
    'Cache-Control': 'no-store',
  });
  res.end(uploaded.text);
}

function cheatFilename(reasons, player, ext) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const reason = Array.isArray(reasons) && reasons.length ? reasons[0] : 'cheating';
  return `cheat-${slugPart(reason, 24)}-${slugPart(player, 24)}-${stamp}.${ext}`;
}

async function uploadCheatClipToCloud({ filename, encoded, metadata }) {
  const forwardBody = JSON.stringify({
    filename,
    contentType: encoded.contentType,
    clipBase64: encoded.buffer.toString('base64'),
    metadata,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const response = await fetch(`${BOT_URL}/autoref/cheat-clip`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: forwardBody,
      signal: controller.signal,
    });
    clearTimeout(timer);
    const text = await response.text();
    let summary = '';
    try {
      const data = JSON.parse(text);
      if (data && data.posted) summary = ` posted=${data.filename || filename}`;
      else if (data && data.error) summary = ` error=${cleanAgentText(data.error, 120)}`;
    } catch { }
    return {
      status: response.status,
      text,
      contentType: response.headers.get('content-type') || 'application/json; charset=utf-8',
      summary,
      error: '',
      ok: response.ok,
    };
  } catch (err) {
    clearTimeout(timer);
    const message = err && err.name === 'AbortError' ? 'railway timed out' : (err && err.message) || String(err);
    return {
      status: 502,
      text: JSON.stringify({ error: 'Could not reach the MMM cloud bot: ' + message }),
      contentType: 'application/json; charset=utf-8',
      summary: '',
      error: message,
      ok: false,
    };
  }
}

function decodeCheatAlertPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw Object.assign(new Error('Cheat alert payload must be a JSON object.'), { status: 400 });
  const reasons = Array.isArray(payload.reasons)
    ? payload.reasons.map((r) => cleanAgentText(r, 40)).filter(Boolean).slice(0, 8)
    : [];
  if (!reasons.length) reasons.push('cheating');
  return {
    player: cleanAgentText(payload.player, 80) || 'Unknown Player',
    reasons,
    detail: cleanAgentText(payload.detail, 300),
    team1: cleanAgentText(payload.team1, 80),
    team2: cleanAgentText(payload.team2, 80),
    roomCode: cleanAgentText(payload.roomCode, 40),
    recordedAt: cleanAgentText(payload.recordedAt, 40) || new Date().toISOString(),
    pluginVersion: cleanAgentText(payload.pluginVersion, 40),
  };
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function postAgentEvent(line) {
  const text = cleanAgentText(line, 400);
  if (!text) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    await fetch(`${BOT_URL}/agent/event`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        'Content-Type': 'text/plain; charset=utf-8',
      },
      body: text,
      signal: controller.signal,
    });
  } catch { }
  finally {
    clearTimeout(timer);
  }
}

async function processObsReplay(savedPath, metadata) {
  const player = cleanAgentText(metadata.player, 40) || 'Unknown Player';
  obsLastResult = `transcoding replay for ${player}`;
  try {
    const encoded = await clipEncode.encodeVideoFile(savedPath, { maxBytes: CHEAT_CLIP_MAX_BYTES });
    const clipMetadata = {
      player: metadata.player,
      reasons: metadata.reasons,
      detail: metadata.detail,
      team1: metadata.team1,
      team2: metadata.team2,
      roomCode: metadata.roomCode,
      recordedAt: metadata.recordedAt,
      durationSeconds: 0,
      fps: 0,
      width: encoded.width,
      height: encoded.height,
      frameFormat: 'obs',
      encoder: encoded.encoder,
    };
    const filename = cheatFilename(metadata.reasons, metadata.player, encoded.ext);
    const uploaded = await uploadCheatClipToCloud({ filename, encoded, metadata: clipMetadata });
    if (uploaded.summary) {
      console.log(`[agent] OBS cheat clip forwarded (${encoded.encoder}, ${encoded.buffer.length} bytes): ` +
        `HTTP ${uploaded.status}${uploaded.summary}`);
    }
    if (uploaded.ok) {
      obsLastResult = `uploaded replay for ${player}`;
      await postAgentEvent(`cheat: OBS clip uploaded for ${player} [${metadata.reasons.join(', ')}]`);
    } else {
      const detail = uploaded.summary
        ? uploaded.summary.trim()
        : (uploaded.error || `HTTP ${uploaded.status}`);
      obsLastResult = `upload failed for ${player}: ${cleanAgentText(detail, 120)}`;
      console.warn(`[agent] OBS cheat clip upload failed for ${player}: ${cleanAgentText(detail, 160)}`);
      await postAgentEvent(`cheat: OBS clip upload failed for ${player} (${cleanAgentText(detail, 100)})`);
    }
  } catch (err) {
    const message = cleanAgentText((err && err.message) || String(err), 160);
    obsLastResult = `failed for ${player}: ${cleanAgentText(message, 120)}`;
    console.warn(`[agent] OBS cheat clip failed for ${player}: ${message}`);
    await postAgentEvent(`cheat: OBS clip failed for ${player}: ${cleanAgentText(message, 100)}`);
  }
}

async function handleCheatAlert(req, res) {
  let metadata;
  try {
    const raw = await readRequestBody(req, CHEAT_ALERT_BODY_LIMIT, 'Cheat alert');
    metadata = decodeCheatAlertPayload(JSON.parse(raw));
  } catch (err) {
    const status = err && err.status ? err.status : 400;
    sendJson(res, status, { ok: false, accepted: false, error: 'Cheat alert must be valid JSON.' });
    return;
  }

  const player = cleanAgentText(metadata.player, 40) || 'Unknown Player';
  const reasonSummary = metadata.reasons.map((r) => cleanAgentText(r, 20)).filter(Boolean).join(', ');
  const postCheatEvent = (line) => {
    // Never delay the plugin response while forwarding diagnostics to the cloud log.
    postAgentEvent(line).catch(() => { });
  };

  if (!clipEncode.findFfmpeg()) {
    const reason = 'FFmpeg is missing on the host';
    obsLastResult = 'not accepted: ' + reason;
    console.warn(`[agent] OBS replay skipped for ${player}: ${reason}`);
    sendJson(res, 200, { ok: true, accepted: false, reason });
    postCheatEvent(`cheat: OBS replay unavailable for ${player}: ${reason}`);
    return;
  }
  if (!OBS_CONFIG.enabled) {
    const reason = !OBS_CONFIG.validUrl
      ? 'OBS_WEBSOCKET_URL is invalid'
      : 'OBS Replay Buffer is not configured (set OBS_WEBSOCKET_PASSWORD in .env)';
    obsLastResult = 'not accepted: ' + reason;
    sendJson(res, 200, { ok: true, accepted: false, reason });
    postCheatEvent(`cheat: OBS replay unavailable for ${player}: ${reason}`);
    return;
  }

  const result = await obsReplay.saveReplayBuffer({ config: OBS_CONFIG });
  if (!result.ok) {
    const reason = cleanAgentText(result.reason, 140) || 'unknown OBS error';
    console.warn(`[agent] OBS replay unavailable for ${player}: ${reason}; ` +
      'plugin will record the in-game fallback clip');
    obsLastResult = 'not accepted: ' + cleanAgentText(reason, 120);
    sendJson(res, 200, { ok: true, accepted: false, reason: result.reason });
    postCheatEvent(`cheat: OBS replay unavailable for ${player}: ${reason}`);
    return;
  }

  console.log(`[agent] OBS replay saved for ${player} (${result.bytes} bytes); ` +
    `uploading to cheat webhook for [${reasonSummary}]`);
  obsLastResult = `saved replay for ${player}`;
  sendJson(res, 200, { ok: true, accepted: true, source: 'obs' });
  postCheatEvent(`cheat: OBS replay saved for ${player} [${reasonSummary}]`);
  obsProcessing = obsProcessing
    .then(() => processObsReplay(result.path, metadata))
    .catch((err) => console.warn('[agent] OBS processing queue failed:', err && err.message ? err.message : err));
}

function readRequestBody(req, limitBytes, label = 'Request') {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error(`${label} is too large.`), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function forwardMatchReport(req, res) {
  let raw;
  try {
    raw = await readRequestBody(req, 256 * 1024, 'Match report');
    JSON.parse(raw);
  } catch (err) {
    const status = err && err.status ? err.status : 400;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: status === 413 ? 'Match report is too large.' : 'Match report must be valid JSON.' }));
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(`${BOT_URL}/autoref/match-report`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: raw,
      signal: controller.signal,
    });
    clearTimeout(timer);
    const text = await response.text();
    let summary = '';
    try {
      const data = JSON.parse(text);
      if (data && data.ok) {
        summary = ` matched=${data.matchedCount ?? '?'} updated=${data.updated ?? '?'}` +
          (Array.isArray(data.unmatched) && data.unmatched.length ? ` unmatched=${data.unmatched.length}` : '') +
          (data.duplicate ? ' duplicate' : '');
      }
    } catch { }
    console.log(`[agent] Match report forwarded: HTTP ${response.status}${summary}`);
    res.writeHead(response.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(text);
  } catch (err) {
    clearTimeout(timer);
    const message = err && err.name === 'AbortError' ? 'railway timed out' : (err && err.message) || String(err);
    console.warn(`[agent] Match report forward failed: ${message}`);
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Could not reach the MMM cloud bot: ' + message }));
  }
}

async function forwardRules(req, res, search) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(`${BOT_URL}/autoref/rules${search || ''}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        'Cache-Control': 'no-store',
      },
      signal: controller.signal,
    });
    clearTimeout(timer);
    const text = await response.text();
    if (!response.ok) {
      console.warn(`[agent] Roster rules request failed: HTTP ${response.status}`);
    }
    res.writeHead(response.status, {
      'Content-Type': response.headers.get('content-type') || 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(text);
  } catch (err) {
    clearTimeout(timer);
    const message = err && err.name === 'AbortError' ? 'railway timed out' : (err && err.message) || String(err);
    console.warn(`[agent] Roster rules request failed: ${message}`);
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Could not reach the MMM cloud bot: ' + message }));
  }
}

async function forwardRoomSwitch(req, res) {
  let raw;
  try {
    raw = await readRequestBody(req, 64 * 1024, 'Room switch notice');
    JSON.parse(raw);
  } catch (err) {
    const status = err && err.status ? err.status : 400;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: status === 413 ? 'Room switch notice is too large.' : 'Room switch notice must be valid JSON.' }));
    return;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const response = await fetch(`${BOT_URL}/autoref/room-switch`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${AGENT_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: raw,
      signal: controller.signal,
    });
    clearTimeout(timer);
    const text = await response.text();
    let summary = '';
    try {
      const data = JSON.parse(text);
      if (data && data.ok) {
        summary = ` newCode=${data.newCode || '?'} dmSent=${data.dmSent ?? '?'} dmFailed=${data.dmFailed ?? '?'}` +
          ` dmSkipped=${data.dmSkipped ?? '?'} channelPosted=${data.channelPosted ? 'yes' : 'no'}`;
      }
    } catch { }
    console.log(`[agent] Room switch notice forwarded: HTTP ${response.status}${summary}`);
    res.writeHead(response.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(text);
  } catch (err) {
    clearTimeout(timer);
    const message = err && err.name === 'AbortError' ? 'railway timed out' : (err && err.message) || String(err);
    console.warn(`[agent] Room switch notice forward failed: ${message}`);
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Could not reach the MMM cloud bot: ' + message }));
  }
}

async function forwardEvent(req, res) {
  let raw;
  try {
    raw = await readRequestBody(req, 8 * 1024, 'Plugin event');
  } catch (err) {
    const status = err && err.status ? err.status : 400;
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Invalid plugin event.');
    return;
  }
  const line = cleanAgentText(raw, 400);
  if (!line) {
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  console.log(`[plugin] ${line}`);
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
  await postAgentEvent(line);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');

  if (req.method === 'POST' && (url.pathname === '/autoref/event' || url.pathname === '/event')) {
    forwardEvent(req, res).catch((err) => {
      console.error('[agent] Plugin event handler failed:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Could not process plugin event.');
      } else {
        res.end();
      }
    });
    return;
  }

  if (req.method === 'GET' && (url.pathname === '/autoref/rules' || url.pathname === '/rules')) {
    forwardRules(req, res, url.search).catch((err) => {
      console.error('[agent] Roster rules handler failed:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Could not process roster rules request.' }));
      } else {
        res.end();
      }
    });
    return;
  }

  if (req.method === 'POST' && (url.pathname === '/autoref/room-switch' || url.pathname === '/room-switch')) {
    forwardRoomSwitch(req, res).catch((err) => {
      console.error('[agent] Room switch handler failed:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Could not process room switch notice.' }));
      } else {
        res.end();
      }
    });
    return;
  }

  if (req.method === 'POST' && (url.pathname === '/autoref/match-report' || url.pathname === '/match-report')) {
    forwardMatchReport(req, res).catch((err) => {
      console.error('[agent] Match report handler failed:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Could not process match report.' }));
      } else {
        res.end();
      }
    });
    return;
  }

  if (req.method === 'POST' && (url.pathname === '/autoref/cheat-alert' || url.pathname === '/cheat-alert')) {
    handleCheatAlert(req, res).catch((err) => {
      console.error('[agent] Cheat alert handler failed:', err);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, accepted: false, error: 'Could not process cheat alert.' });
      } else {
        res.end();
      }
    });
    return;
  }

  if (req.method === 'POST' && (url.pathname === '/autoref/cheat-clip' || url.pathname === '/cheat-clip')) {
    forwardCheatClip(req, res).catch((err) => {
      console.error('[agent] Cheat clip handler failed:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Could not process cheat clip.' }));
      } else {
        res.end();
      }
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/command') {
    lastPluginPollAt = Date.now();

    if (pendingLaunch) {
      pendingLaunch = false;
      const next = restampForStartup(currentCommand, Date.now());
      currentCommand = next.command;
      console.log(`[agent] Re-stamped command for game startup: ${currentCommand}`);
    }

    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(currentCommand);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(
      `AutoRef local agent running.\n` +
      `Cloud bot: ${BOT_URL}\n` +
      `Cloud connected: ${connected}\n` +
      `Gorilla Tag running: ${lastGameRunning}\n` +
      `Plugin online: ${pluginIsOnline()}\n` +
      `${obsReplay.describeConfig(OBS_CONFIG)}\n` +
      (obsLastResult ? `OBS last: ${obsLastResult}\n` : ''),
    );
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Close the other program using it and try again.`);
  } else {
    console.error('Agent HTTP server error:', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const ffmpeg = clipEncode.findFfmpeg();
  console.log(`[agent] Serving plugin at http://${HOST}:${PORT}/command`);
  console.log(`[agent] Polling cloud bot at ${BOT_URL}/agent/command`);
  console.log(`[agent] Cheat clips: ${ffmpeg ? 'MP4 via FFmpeg' : 'FFmpeg MISSING - MP4 clips cannot be sent; run setup to install FFmpeg'}`);
  console.log(`[agent] ${obsReplay.describeConfig(OBS_CONFIG)}`);
});

let polling = false;
function schedulePoll() {
  if (polling) return;
  polling = true;
  pollOnce().finally(() => {
    polling = false;
  });
}

schedulePoll();
setInterval(schedulePoll, POLL_MS);

process.on('SIGINT', () => {
  server.close();
  process.exit(0);
});
