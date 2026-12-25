// Public HTTP API for the MMM League website.
// Served by the same Railway service as the Discord bot, so the site can
// auto-connect with /health, read league data, and run Discord sign-in.
//
// Player stats are stored in data/player-stats.json (override the path with
// PLAYER_STATS_FILE on hosts that attach a persistent volume). Staff/Auto Ref
// can sync verified records through /admin/player-stats using BOT_API_KEY or
// AGENT_TOKEN; public responses never include Discord user IDs.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const league = require('./league');

const DISCORD_API = 'https://discord.com/api/v10';
const DISCORD_CLIENT_ID = (process.env.DISCORD_CLIENT_ID || '1578572263429505185').trim();
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const CODE_LENGTH = 10;
const MAX_BODY_BYTES = 64 * 1024;
const STATS_FILE = (process.env.PLAYER_STATS_FILE || path.join(__dirname, 'data', 'player-stats.json')).trim();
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
let statsUpdatedAt = '';
let statsFileReady = false;

function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeTeamEntry(entry) {
  if (typeof entry === 'string') {
    const name = entry.trim();
    return name ? { name, tag: '', role: '', captain: false, retired: false } : null;
  }
  if (!entry || typeof entry !== 'object') return null;
  const name = String(entry.name || entry.team || entry.teamName || '').trim();
  if (!name) return null;
  const role = String(entry.role || (entry.captain ? 'Captain' : '')).trim();
  const out = {
    name,
    tag: String(entry.tag || entry.abbr || entry.short || '').trim(),
    role,
    captain: Boolean(entry.captain || /captain/i.test(role)),
    retired: Boolean(entry.retired),
  };
  if (entry.joinedAt) out.joinedAt = String(entry.joinedAt);
  if (entry.leftAt) out.leftAt = String(entry.leftAt);
  return out;
}

function findLeagueTeam(team) {
  const leagueData = league.load();
  if (!leagueData || !team) return null;
  const key = team.name.toLowerCase();
  const tagKey = team.tag.toLowerCase();
  const retired = Array.isArray(leagueData.retired) ? leagueData.retired : [];
  const active = Array.isArray(leagueData.teams) ? leagueData.teams : [];
  const matches = (entry) => {
    if (!entry) return false;
    const name = String(entry.name || '').trim().toLowerCase();
    const tag = String(entry.tag || entry.abbr || '').trim().toLowerCase();
    return (name && name === key) || (tag && (tag === key || (tagKey && tag === tagKey)));
  };
  const retiredMatch = retired.find(matches);
  if (retiredMatch) {
    return {
      name: String(retiredMatch.name || team.name),
      tag: team.tag || String(retiredMatch.tag || retiredMatch.abbr || ''),
      retired: true,
      captain: String(retiredMatch.captain || ''),
    };
  }
  const activeMatch = active.find(matches);
  if (activeMatch) return { name: String(activeMatch.name || team.name), retired: false };
  return null;
}

function normalizeTeamHistory(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    let team = normalizeTeamEntry(item);
    if (!team) continue;
    const known = findLeagueTeam(team);
    if (known) {
      team = {
        ...team,
        name: known.name,
        tag: team.tag || known.tag || '',
        retired: Boolean(team.retired || known.retired),
      };
    }
    const key = team.name.toLowerCase();
    if (seen.has(key)) {
      const existing = out.find((t) => t.name.toLowerCase() === key);
      if (existing) {
        existing.tag = existing.tag || team.tag;
        existing.role = existing.role || team.role;
        existing.captain = existing.captain || team.captain;
        existing.retired = existing.retired || team.retired;
      }
      continue;
    }
    seen.add(key);
    out.push(team);
  }
  return out;
}

function blankPlayer(id) {
  return {
    id: String(id),
    name: '',
    username: '',
    avatar: '',
    banner: '',
    team: '',
    teamHistory: [],
    season: '',
    rank: null,
    wins: null,
    losses: null,
    averageRunSeconds: null,
    totalTags: null,
    longestRunSeconds: null,
    timeCaps: null,
    seedingPosition: null,
    bracketPosition: null,
    updatedAt: '',
  };
}

function applyRecord(target, raw, id) {
  if (!raw || typeof raw !== 'object') return target;
  const record = target || blankPlayer(id);
  record.id = String(id || raw.discordId || raw.userId || raw.id || record.id);
  const name = raw.name != null ? raw.name : (raw.displayName != null ? raw.displayName : undefined);
  if (name !== undefined) record.name = String(name);
  if (raw.username !== undefined) record.username = String(raw.username || '').replace(/^@/, '');
  if (raw.avatar !== undefined) record.avatar = String(raw.avatar || '');
  if (raw.banner !== undefined) record.banner = String(raw.banner || '');

  const teamValue = raw.currentTeam !== undefined ? raw.currentTeam : raw.team;
  if (teamValue !== undefined) {
    record.team = typeof teamValue === 'string' ? teamValue.trim() : '';
  }
  if (raw.teamHistory !== undefined || raw.teams !== undefined) {
    record.teamHistory = normalizeTeamHistory(raw.teamHistory !== undefined ? raw.teamHistory : raw.teams);
  }
  if (raw.season !== undefined) record.season = String(raw.season || '');
  if (raw.rank !== undefined) record.rank = numOrNull(raw.rank);
  if (raw.wins !== undefined) record.wins = numOrNull(raw.wins);
  if (raw.losses !== undefined) record.losses = numOrNull(raw.losses);
  if (raw.averageRunSeconds !== undefined || raw.avgRunTime !== undefined) {
    record.averageRunSeconds = numOrNull(raw.averageRunSeconds !== undefined ? raw.averageRunSeconds : raw.avgRunTime);
  }
  if (raw.totalTags !== undefined || raw.tags !== undefined) {
    record.totalTags = numOrNull(raw.totalTags !== undefined ? raw.totalTags : raw.tags);
  }
  if (raw.longestRunSeconds !== undefined || raw.longestRun !== undefined) {
    record.longestRunSeconds = numOrNull(raw.longestRunSeconds !== undefined ? raw.longestRunSeconds : raw.longestRun);
  }
  if (raw.timeCaps !== undefined) record.timeCaps = numOrNull(raw.timeCaps);
  if (raw.seedingPosition !== undefined) {
    record.seedingPosition = raw.seedingPosition === null || raw.seedingPosition === '' ? null : raw.seedingPosition;
  }
  if (raw.bracketPosition !== undefined) {
    record.bracketPosition = raw.bracketPosition === null || raw.bracketPosition === '' ? null : raw.bracketPosition;
  }
  record.updatedAt = raw.updatedAt ? String(raw.updatedAt) : new Date().toISOString();
  return record;
}

function publicTeamHistory(list) {
  return normalizeTeamHistory(list);
}

function mergeLeagueHistory(record) {
  const leagueData = league.load();
  const retired = leagueData && Array.isArray(leagueData.retired) ? leagueData.retired : [];
  const username = String(record.username || '').replace(/^@/, '').trim().toLowerCase();
  const history = normalizeTeamHistory(record.teamHistory);

  if (record.team) {
    const knownTeam = findLeagueTeam({ name: record.team, tag: '' });
    if (knownTeam) record.team = knownTeam.name;
  }

  for (const entry of retired) {
    if (!entry) continue;
    const entryName = String(entry.name || '').trim();
    const entryTag = String(entry.tag || entry.abbr || '').trim();
    if (!entryName && !entryTag) continue;
    const captainMatches = Boolean(username && entry.captain
      && String(entry.captain).replace(/^@/, '').trim().toLowerCase() === username);
    const existing = history.find((team) => (
      team.name.toLowerCase() === entryName.toLowerCase()
      || (entryTag && (team.tag.toLowerCase() === entryTag.toLowerCase()))
    ));
    if (!existing && !captainMatches) continue;
    const addition = {
      name: entryName || entryTag,
      tag: entryTag,
      role: captainMatches ? 'Captain' : '',
      captain: captainMatches,
      retired: true,
    };
    if (!existing) history.push(addition);
    else {
      existing.name = addition.name;
      existing.tag = existing.tag || addition.tag;
      existing.role = existing.role || addition.role;
      existing.captain = existing.captain || addition.captain;
      existing.retired = true;
    }
  }
  record.teamHistory = history;
  return record;
}

function loadStats() {
  try {
    if (!fs.existsSync(STATS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
    const list = Array.isArray(raw)
      ? raw
      : (raw && Array.isArray(raw.players)
        ? raw.players
        : (raw && raw.players && typeof raw.players === 'object'
          ? Object.entries(raw.players).map(([id, rec]) => ({ id, ...(rec || {}) }))
          : []));
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const id = item.discordId || item.userId || item.id;
      if (!id) continue;
      const record = applyRecord(blankPlayer(id), item, id);
      players.set(String(id), record);
    }
    if (raw && raw.updatedAt) statsUpdatedAt = String(raw.updatedAt);
  } catch (err) {
    console.warn('[stats] Could not read player stats file:', err.message);
  }
}

function saveStats() {
  try {
    fs.mkdirSync(path.dirname(STATS_FILE), { recursive: true });
    statsUpdatedAt = new Date().toISOString();
    const payload = {
      updatedAt: statsUpdatedAt,
      players: Array.from(players.values()).map((record) => ({ ...record })),
    };
    const tmp = `${STATS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n');
    fs.renameSync(tmp, STATS_FILE);
    statsFileReady = true;
    return true;
  } catch (err) {
    console.warn('[stats] Could not save player stats file:', err.message);
    return false;
  }
}

loadStats();

function corsHeaders(req) {
  const origin = req.headers.origin;
  const headers = {
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,x-api-key',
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

function timingSafeEqualText(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (!left.length || left.length !== right.length) return false;
  try { return crypto.timingSafeEqual(left, right); } catch (err) { return false; }
}

function adminAuthorized(req) {
  const keys = [process.env.BOT_API_KEY, process.env.AGENT_TOKEN]
    .map((key) => String(key || '').trim())
    .filter(Boolean);
  if (!keys.length) return false;
  const headerKey = String(req.headers['x-api-key'] || '').trim();
  const auth = String(req.headers.authorization || '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return keys.some((key) => timingSafeEqualText(headerKey, key) || timingSafeEqualText(bearer, key));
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
  const existing = players.get(id) || blankPlayer(id);
  existing.id = id;
  existing.name = user.global_name || user.username || existing.name || 'MMM player';
  existing.username = user.username || existing.username || '';
  const ext = user.avatar && user.avatar.startsWith('a_') ? 'gif' : 'png';
  const bannerExt = user.banner && user.banner.startsWith('a_') ? 'gif' : 'png';
  existing.avatar = user.avatar ? `https://cdn.discordapp.com/avatars/${id}/${user.avatar}.${ext}?size=256` : (existing.avatar || '');
  existing.banner = user.banner ? `https://cdn.discordapp.com/banners/${id}/${user.banner}.${bannerExt}?size=600` : (existing.banner || '');
  mergeLeagueHistory(existing);
  existing.updatedAt = new Date().toISOString();
  players.set(id, existing);
  saveStats();
  return existing;
}

function publicPlayer(record) {
  const history = publicTeamHistory(record.teamHistory);
  const wins = record.wins;
  const losses = record.losses;
  const games = (wins != null || losses != null) ? (Number(wins || 0) + Number(losses || 0)) : null;
  const winRate = games ? Number(wins || 0) / games : null;
  return {
    name: record.name || record.username || 'MMM player',
    displayName: record.name || record.username || 'MMM player',
    username: record.username || '',
    avatar: record.avatar || '',
    banner: record.banner || '',
    team: record.team || '',
    currentTeam: record.team || '',
    // Legacy name for older site scripts; new UI uses teamHistory.
    teams: history.map((team) => team.name),
    teamHistory: history,
    wins,
    losses,
    games,
    winRate,
    totalTags: record.totalTags,
    tags: record.totalTags,
    longestRunSeconds: record.longestRunSeconds,
    longestRun: record.longestRunSeconds,
    averageRunSeconds: record.averageRunSeconds,
    avgRunTime: record.averageRunSeconds,
    timeCaps: record.timeCaps,
    seedingPosition: record.seedingPosition,
    bracketPosition: record.bracketPosition,
    rank: record.rank,
    season: record.season || '',
    updatedAt: record.updatedAt || '',
  };
}

function privatePlayer(record) {
  const base = publicPlayer(record);
  return {
    ...base,
    id: record.id,
    // Compatibility with the existing account renderer.
    team: record.team || '',
    teams: base.teams,
    teamHistory: base.teamHistory,
    wins: record.wins,
    losses: record.losses,
    totalTags: record.totalTags,
    longestRun: record.longestRunSeconds,
    longestRunSeconds: record.longestRunSeconds,
    timeCaps: record.timeCaps,
    seedingPosition: record.seedingPosition,
    bracketPosition: record.bracketPosition,
  };
}

function hasPublishedData(record) {
  if (!record) return false;
  if (record.team || (Array.isArray(record.teamHistory) && record.teamHistory.length)) return true;
  return [
    record.wins, record.losses, record.totalTags, record.longestRunSeconds,
    record.averageRunSeconds, record.timeCaps, record.rank, record.seedingPosition,
    record.bracketPosition,
  ].some((value) => value !== null && value !== undefined);
}

function upsertRecord(raw, fallbackId) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(fallbackId || raw.discordId || raw.userId || raw.id || '').trim();
  if (!/^\d{5,25}$/.test(id)) return null;
  const existing = players.get(id) || blankPlayer(id);
  const record = applyRecord(existing, raw, id);
  if (!record.name) record.name = record.username || 'MMM player';
  if (!record.season) {
    const leagueData = league.load();
    if (leagueData && leagueData.season) record.season = leagueData.season;
  }
  mergeLeagueHistory(record);
  record.updatedAt = new Date().toISOString();
  players.set(id, record);
  return record;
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

  if (method === 'OPTIONS' && (
    pathname.startsWith('/auth/')
    || pathname === '/player/me'
    || pathname.startsWith('/public/')
    || pathname.startsWith('/admin/player-stats')
    || pathname === '/autoref/player-stats'
  )) {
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
      playersLoaded: players.size,
      statsUpdatedAt: statsUpdatedAt || null,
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
    sendJson(res, 200, { season: data.season, updatedAt: data.updatedAt, teams: data.teams, retired: data.retired || [] }, req);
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
      .filter(hasPublishedData)
      .map(publicPlayer)
      .sort((a, b) => {
        const rankA = a.rank == null ? Number.MAX_SAFE_INTEGER : Number(a.rank);
        const rankB = b.rank == null ? Number.MAX_SAFE_INTEGER : Number(b.rank);
        if (rankA !== rankB) return rankA - rankB;
        const tagsA = a.totalTags == null ? -1 : Number(a.totalTags);
        const tagsB = b.totalTags == null ? -1 : Number(b.totalTags);
        if (tagsA !== tagsB) return tagsB - tagsA;
        const winsA = a.wins == null ? -1 : Number(a.wins);
        const winsB = b.wins == null ? -1 : Number(b.wins);
        if (winsA !== winsB) return winsB - winsA;
        return a.name.localeCompare(b.name);
      });
    sendJson(res, 200, { updatedAt: statsUpdatedAt || new Date().toISOString(), players: list }, req);
    return true;
  }

  if ((method === 'GET' || method === 'PUT' || method === 'POST') && pathname === '/admin/player-stats') {
    if (!adminAuthorized(req)) {
      sendJson(res, 401, { error: 'Staff API key required.' }, req);
      return true;
    }
    if (method === 'GET') {
      sendJson(res, 200, {
        updatedAt: statsUpdatedAt || null,
        players: Array.from(players.values()).map((record) => ({ ...privatePlayer(record) })),
      }, req);
      return true;
    }
    let body;
    try { body = await readBody(req); }
    catch (err) { sendJson(res, err.status || 400, { error: err.message }, req); return true; }
    const incoming = Array.isArray(body && body.players)
      ? body.players
      : (Array.isArray(body) ? body : (body && body.player ? [body.player] : (body && body.discordId ? [body] : [])));
    if (!incoming.length) {
      sendJson(res, 400, { error: 'Send {"player": {...}} or {"players": [...]} with a Discord ID.' }, req);
      return true;
    }
    const updated = [];
    const rejected = [];
    for (const item of incoming) {
      const record = upsertRecord(item, item && (item.discordId || item.userId || item.id));
      if (record) updated.push(privatePlayer(record));
      else rejected.push((item && (item.discordId || item.id)) || 'unknown');
    }
    if (!updated.length) {
      sendJson(res, 400, { error: 'No valid player records. Each needs a numeric discordId.', rejected }, req);
      return true;
    }
    const saved = saveStats();
    sendJson(res, 200, {
      ok: true,
      saved,
      updatedAt: statsUpdatedAt,
      players: updated,
      ...(rejected.length ? { rejected } : {}),
      ...(saved ? {} : { warning: 'Stats saved in memory only; set PLAYER_STATS_FILE to a persistent volume.' }),
    }, req);
    return true;
  }

  if (method === 'DELETE' && pathname.startsWith('/admin/player-stats/')) {
    if (!adminAuthorized(req)) {
      sendJson(res, 401, { error: 'Staff API key required.' }, req);
      return true;
    }
    const id = decodeURIComponent(pathname.slice('/admin/player-stats/'.length)).trim();
    if (!players.has(id)) {
      sendJson(res, 404, { error: 'Player record not found.' }, req);
      return true;
    }
    players.delete(id);
    const saved = saveStats();
    sendJson(res, 200, { ok: true, deleted: id, saved, updatedAt: statsUpdatedAt }, req);
    return true;
  }

  // Auto Ref agents/plugins can sync records with the AGENT_TOKEN as a bearer token.
  if ((method === 'POST' || method === 'PUT') && pathname === '/autoref/player-stats') {
    if (!adminAuthorized(req)) {
      sendJson(res, 401, { error: 'Auto Ref agent token required.' }, req);
      return true;
    }
    let body;
    try { body = await readBody(req); }
    catch (err) { sendJson(res, err.status || 400, { error: err.message }, req); return true; }
    const incoming = Array.isArray(body && body.players)
      ? body.players
      : (Array.isArray(body) ? body : (body && body.player ? [body.player] : (body && body.discordId ? [body] : [])));
    if (!incoming.length) {
      sendJson(res, 400, { error: 'Send {"players": [...]} from Auto Ref.' }, req);
      return true;
    }
    const updated = [];
    for (const item of incoming) {
      const record = upsertRecord(item, item && (item.discordId || item.userId || item.id));
      if (record) updated.push(privatePlayer(record));
    }
    if (!updated.length) {
      sendJson(res, 400, { error: 'No valid Auto Ref player records.' }, req);
      return true;
    }
    const saved = saveStats();
    sendJson(res, 200, { ok: true, saved, updatedAt: statsUpdatedAt, players: updated }, req);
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
    sendJson(res, 200, privatePlayer(record), req);
    return true;
  }

  if (method === 'GET' && pathname === '/privacy') {
    sendJson(res, 200, {
      service: 'MMM Auto Ref Helper',
      collection: [
        'Discord user ID, username, display name, avatar and banner for sign-in',
        'One-time verification codes delivered by Discord DM',
        'Verified match statistics submitted by MMM referees and the Auto Ref',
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
