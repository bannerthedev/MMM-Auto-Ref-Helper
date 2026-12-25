// Public HTTP API for the MMM League website.
// Served by the same Railway service as the Discord bot, so the site can
// auto-connect with /health, read league data, and run Discord sign-in.

const crypto = require('crypto');
const league = require('./league');

const DISCORD_API = 'https://discord.com/api/v10';
const DISCORD_CLIENT_ID = (process.env.DISCORD_CLIENT_ID || '1578572263429505185').trim();
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const CODE_LENGTH = 10;
const MAX_BODY_BYTES = 64 * 1024;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || [
  'https://monkeleague.netlify.app',
  'http://localhost:4173',
  'http://localhost:5173',
].join(','))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const pendingCodes = new Map(); // userId -> { code, expiresAt }
const sessions = new Map();      // token  -> { userId, expiresAt }
const players = new Map();       // userId -> aggregate record

function corsHeaders(req) {
  const origin = req.headers.origin;
  const headers = {
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    Vary: 'Origin',
  };
  if (origin && ALLOWED_ORIGINS.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function sendJson(res, status, payload, req) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(req ? corsHeaders(req) : {}),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) { resolve({}); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (err) { reject(Object.assign(new Error('Request body must be valid JSON.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function issueCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  const bytes = crypto.randomBytes(CODE_LENGTH);
  for (let i = 0; i < CODE_LENGTH; i += 1) code += alphabet[bytes[i] % alphabet.length];
  return code;
}

function issueToken() {
  return crypto.randomBytes(32).toString('hex');
}

async function discordFetch(apiPath, options = {}) {
  const response = await fetch(DISCORD_API + apiPath, options);
  const text = await response.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch (err) { data = null; } }
  if (!response.ok) {
    const err = new Error((data && data.message) || `Discord API error ${response.status}`);
    err.status = response.status;
    throw err;
  }
  return data;
}

function upsertPlayer(user) {
  const id = String(user.id);
  const existing = players.get(id) || {
    id, wins: 0, losses: 0, games: 0, tags: 0, longestRun: 0, avgRunTime: 0, timeCaps: 0, teams: [],
  };
  existing.id = id;
  existing.name = user.global_name || user.username || 'MMM player';
  existing.username = user.username || '';
  const ext = user.avatar && user.avatar.startsWith('a_') ? 'gif' : 'png';
  existing.avatar = user.avatar ? `https://cdn.discordapp.com/avatars/${id}/${user.avatar}.${ext}?size=256` : '';
  existing.banner = user.banner ? `https://cdn.discordapp.com/banners/${id}/${user.banner}.${ext}?size=600` : '';
  players.set(id, existing);
  return existing;
}

function publicPlayer(record) {
  return {
    id: record.id,
    name: record.name,
    username: record.username,
    avatar: record.avatar || '',
    banner: record.banner || '',
    team: record.team || '',
    teams: Array.isArray(record.teams) ? record.teams : [],
    wins: record.wins || 0,
    losses: record.losses || 0,
    games: record.games || (record.wins || 0) + (record.losses || 0),
    winRate: record.games ? (record.wins || 0) / record.games : 0,
    tags: record.tags || 0,
    longestRun: record.longestRun || 0,
    avgRunTime: record.avgRunTime || 0,
    timeCaps: record.timeCaps || 0,
    seedingPosition: record.seedingPosition || 0,
    bracketPosition: record.bracketPosition || 0,
    rank: record.rank || 0,
    season: record.season || '',
  };
}

async function sendVerificationDm(client, discordId, code) {
  if (!client || !client.isReady || !client.isReady()) return { sent: false, reason: 'bot_offline' };
  try {
    const user = await client.users.fetch(String(discordId));
    await user.send({
      content: `Your MMM player portal verification code is **${code}**. It expires in 5 minutes.`,
      allowedMentions: { parse: [] },
    });
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: err && err.code === 50007 ? 'dms_disabled' : 'dm_failed' };
  }
}

async function handleSiteApi(req, res, deps) {
  const requestUrl = new URL(req.url || '/', 'http://localhost');
  const pathname = requestUrl.pathname.replace(/\/+$/, '') || '/';
  const method = req.method || 'GET';
  const client = deps && typeof deps.getClient === 'function' ? deps.getClient() : null;
  const status = deps && typeof deps.getStatus === 'function' ? deps.getStatus() : {};

  if (method === 'OPTIONS' && (pathname.startsWith('/auth/') || pathname === '/player/me')) {
    res.writeHead(204, corsHeaders(req));
    res.end();
    return true;
  }

  if (method === 'GET' && pathname === '/health') {
    const summary = league.seasonSummary();
    sendJson(res, 200, {
      ok: true,
      service: 'MMM Auto Ref Helper',
      time: new Date().toISOString(),
      agentOnline: Boolean(status.agentOnline),
      gameRunning: Boolean(status.gameRunning),
      modOnline: Boolean(status.modOnline),
      league: summary ? { season: summary.season, teams: summary.teamCount, updatedAt: summary.updatedAt } : null,
    }, req);
    return true;
  }

  if (method === 'GET' && pathname === '/public/league') {
    const data = league.load();
    if (!data) { sendJson(res, 503, { error: 'League data is not available.' }, req); return true; }
    sendJson(res, 200, data, req);
    return true;
  }
  if (method === 'GET' && pathname === '/public/season') {
    const data = league.seasonSummary();
    if (!data) { sendJson(res, 503, { error: 'League data is not available.' }, req); return true; }
    sendJson(res, 200, data, req);
    return true;
  }
  if (method === 'GET' && pathname === '/public/teams') {
    const data = league.load();
    if (!data) { sendJson(res, 503, { error: 'League data is not available.' }, req); return true; }
    sendJson(res, 200, { season: data.season, updatedAt: data.updatedAt, teams: data.teams }, req);
    return true;
  }
  if (method === 'GET' && pathname === '/public/standings') {
    const data = league.load();
    if (!data) { sendJson(res, 503, { error: 'League data is not available.' }, req); return true; }
    sendJson(res, 200, { season: data.season, updatedAt: data.updatedAt, standings: data.standings }, req);
    return true;
  }
  if (method === 'GET' && pathname === '/public/bracket') {
    const data = league.load();
    if (!data) { sendJson(res, 503, { error: 'League data is not available.' }, req); return true; }
    sendJson(res, 200, { season: data.season, updatedAt: data.updatedAt, bracket: data.bracket }, req);
    return true;
  }
  if (method === 'GET' && pathname === '/public/champions') {
    const data = league.load();
    if (!data) { sendJson(res, 503, { error: 'League data is not available.' }, req); return true; }
    sendJson(res, 200, { updatedAt: data.updatedAt, champions: data.champions }, req);
    return true;
  }

  if (method === 'GET' && pathname === '/public/player-stats') {
    const list = Array.from(players.values())
      .filter((record) => record.games > 0 || record.tags > 0)
      .map(publicPlayer)
      .sort((a, b) => b.winRate - a.winRate || b.tags - a.tags);
    sendJson(res, 200, { updatedAt: new Date().toISOString(), players: list }, req);
    return true;
  }

  if (method === 'POST' && pathname === '/auth/discord') {
    const body = await readBody(req);
    const code = body && body.code;
    if (!code || typeof code !== 'string') {
      sendJson(res, 400, { error: 'Missing Discord authorization code.' }, req);
      return true;
    }
    const clientSecret = (process.env.DISCORD_CLIENT_SECRET || '').trim();
    const codeVerifier = body && typeof body.codeVerifier === 'string' ? body.codeVerifier.trim() : '';
    if (!clientSecret && !codeVerifier) {
      sendJson(res, 400, { error: 'Missing Discord PKCE verifier.' }, req);
      return true;
    }
    const redirectUri = typeof body.redirectUri === 'string' && body.redirectUri
      ? body.redirectUri
      : (process.env.DISCORD_REDIRECT_URI || 'https://monkeleague.netlify.app/');
    let token;
    let user;
    try {
      const form = new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
      });
      // PKCE works without a client secret; fall back to the secret when PKCE is absent.
      if (codeVerifier) form.set('code_verifier', codeVerifier);
      else form.set('client_secret', clientSecret);
      token = await discordFetch('/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form,
      });
      user = await discordFetch('/users/@me', {
        headers: { Authorization: `Bearer ${token.access_token}` },
      });
    } catch (err) {
      sendJson(res, 401, { error: 'Discord authorization failed. Try signing in again.' }, req);
      return true;
    }
    upsertPlayer(user);
    const verifyCode = issueCode();
    console.log('[auth] issued verification code for', String(user.id));
    pendingCodes.set(String(user.id), { code: verifyCode, expiresAt: Date.now() + CODE_TTL_MS });
    const delivery = await sendVerificationDm(client, user.id, verifyCode);
    if (!delivery.sent) {
      sendJson(res, 409, {
        error: delivery.reason === 'dms_disabled'
          ? 'The MMM bot could not DM you. Enable direct messages from server members and try again.'
          : delivery.reason === 'bot_offline'
            ? 'The MMM bot is still connecting to Discord. Try again in a moment.'
            : 'The MMM bot could not send a verification code right now. Try again shortly.',
        reason: delivery.reason,
      }, req);
      return true;
    }
    sendJson(res, 200, { userId: String(user.id), delivered: true }, req);
    return true;
  }

  if (method === 'POST' && pathname === '/auth/verify') {
    const body = await readBody(req);
    const userId = body && body.userId;
    const code = body && body.code;
    if (!userId || !code) {
      sendJson(res, 400, { error: 'Missing user or code.' }, req);
      return true;
    }
    const pending = pendingCodes.get(String(userId));
    if (!pending || pending.expiresAt < Date.now()) {
      pendingCodes.delete(String(userId));
      sendJson(res, 400, { error: 'That verification code expired. Sign in again.' }, req);
      return true;
    }
    const expected = Buffer.from(pending.code);
    const supplied = Buffer.from(String(code).trim().toUpperCase());
    if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) {
      sendJson(res, 400, { error: 'That verification code is not correct.' }, req);
      return true;
    }
    pendingCodes.delete(String(userId));
    const token = issueToken();
    sessions.set(token, { userId: String(userId), expiresAt: Date.now() + SESSION_TTL_MS });
    sendJson(res, 200, { token, expiresIn: SESSION_TTL_MS / 1000 }, req);
    return true;
  }

  if (method === 'GET' && pathname === '/player/me') {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) { sendJson(res, 401, { error: 'Sign in required.' }, req); return true; }
    const session = sessions.get(token);
    if (!session || session.expiresAt < Date.now()) {
      sessions.delete(token);
      sendJson(res, 401, { error: 'Session expired.' }, req);
      return true;
    }
    const record = players.get(session.userId);
    if (!record) { sendJson(res, 404, { error: 'Player record not found.' }, req); return true; }
    sendJson(res, 200, {
      id: record.id,
      displayName: record.name,
      username: record.username,
      avatar: record.avatar || '',
      banner: record.banner || '',
      team: record.team || '',
      teams: record.teams || [],
      wins: record.wins || 0,
      losses: record.losses || 0,
      totalTags: record.tags || 0,
      longestRun: record.longestRun || 0,
      timeCaps: record.timeCaps || 0,
      seedingPosition: record.seedingPosition || 0,
      bracketPosition: record.bracketPosition || 0,
    }, req);
    return true;
  }

  if (method === 'GET' && pathname === '/privacy') {
    sendJson(res, 200, {
      service: 'MMM Auto Ref Helper',
      collection: [
        'Discord user ID, username, display name, avatar and banner for sign-in',
        'One-time verification codes delivered by Discord DM',
        'Verified match statistics submitted by MMM referees',
      ],
      use: 'Only to authenticate players, display verified league statistics and operate the MMM player portal.',
      retention: 'Verification codes expire after 5 minutes. Player session tokens expire after 7 days.',
      contact: 'Open a ticket in the official MMM Discord: https://discord.gg/mmml',
    }, req);
    return true;
  }

  return false;
}

module.exports = { handleSiteApi };
