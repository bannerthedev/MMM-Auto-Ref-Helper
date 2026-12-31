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
const liveLeague = require('./live-league');
const bracketPoints = require('./bracket-points');
const autorefRules = require('./autoref-rules');
const rankings = require('./rankings');

const DISCORD_API = 'https://discord.com/api/v10';
const DISCORD_CLIENT_ID = (process.env.DISCORD_CLIENT_ID || '1578572263429505185').trim();
const MAX_BODY_BYTES = 256 * 1024;
// MP4/GIF clip encoded as base64 plus metadata: an 8 MB clip is ~10.7 MB of base64.
const CHEAT_CLIP_BODY_BYTES = 12 * 1024 * 1024;
const STATS_FILE = (process.env.PLAYER_STATS_FILE || path.join(__dirname, 'data', 'player-stats.json')).trim();
// Player sessions live beside the stats file (normally on the Railway /data volume)
// so closing the browser, restarting the service or redeploying does not sign players out.
function sessionsFilePath() {
  return (process.env.PLAYER_SESSIONS_FILE || path.join(path.dirname(STATS_FILE), 'player-sessions.json')).trim();
}
// CORS: the API uses bearer tokens (never cookies), so any site origin can call
// it safely. Reflecting the caller's origin keeps https://mmmleague.org, the
// www host, local previews, and Cloudflare Pages preview URLs all working.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const sessions = new Map();      // token  -> { userId, createdAt, expiresAt, profile }
const revokedTokens = new Set(); // sha256(token) values explicitly signed out
const players = new Map();       // userId -> aggregate record
const processedMatches = new Map(); // matchId -> summary (prevents double-counted retries)
let statsUpdatedAt = '';
let statsFileReady = false;
let guildMemberCache = { at: 0, list: [] };
const GUILD_MEMBER_CACHE_MS = 5 * 60 * 1000;

function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function hasConfiguredBracketGroups() {
  const raw = league.load();
  return Boolean(raw && bracketPoints.normalizeGroups(raw.groups).length);
}

/**
 * After a completed match updates team records, post the group tables. Groups
 * stay hidden/disabled until real teams are assigned in data/league.json, so
 * this is a no-op for the current league. The match webhook message itself is
 * sent separately and keeps its exact format.
 */
async function postBracketPointsForMatch() {
  if (!hasConfiguredBracketGroups()) return { configured: false, posted: false };
  let live = null;
  try { live = await liveLeague.getLiveLeague(); } catch (err) { live = null; }
  const groups = live && Array.isArray(live.groups) ? live.groups : [];
  const text = groups.length ? bracketPoints.formatBracketPoints(groups) : '';
  if (!text) return { configured: false, posted: false };
  const result = await autorefRules.postBracketPointsText(text);
  return { configured: true, posted: Boolean(result.posted), error: result.error || '' };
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
  if (activeMatch) {
    return {
      name: String(activeMatch.name || team.name),
      tag: String(activeMatch.tag || activeMatch.abbr || team.tag || ''),
      retired: false,
    };
  }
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
    runRounds: null,
    roundsPlayed: null,
    totalTags: null,
    longestRunSeconds: null,
    timeCaps: null,
    seasonStats: {},
    seedingPosition: null,
    bracketPosition: null,
    updatedAt: '',
  };
}

function normalizeSeasonStats(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [label, bucket] of Object.entries(value)) {
    const season = String(label || '').trim();
    if (!season || !bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    const copy = {
      wins: numOrNull(bucket.wins),
      losses: numOrNull(bucket.losses),
      averageRunSeconds: numOrNull(bucket.averageRunSeconds !== undefined ? bucket.averageRunSeconds : bucket.avgRunTime),
      runRounds: numOrNull(bucket.runRounds),
      roundsPlayed: numOrNull(bucket.roundsPlayed),
      totalTags: numOrNull(bucket.totalTags !== undefined ? bucket.totalTags : bucket.tags),
      longestRunSeconds: numOrNull(bucket.longestRunSeconds !== undefined ? bucket.longestRunSeconds : bucket.longestRun),
      timeCaps: numOrNull(bucket.timeCaps),
    };
    out[season] = copy;
  }
  return out;
}

function currentSeasonLabel() {
  try {
    const state = liveLeague.getTeamStats();
    if (state && state.season && state.season.season) return state.season.season;
  } catch (err) { /* fall back to the snapshot */ }
  const leagueData = league.load();
  return leagueData && leagueData.season ? leagueData.season : '';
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
  if (raw.runRounds !== undefined) record.runRounds = numOrNull(raw.runRounds);
  if (raw.roundsPlayed !== undefined) record.roundsPlayed = numOrNull(raw.roundsPlayed);
  if (raw.longestRunSeconds !== undefined || raw.longestRun !== undefined) {
    record.longestRunSeconds = numOrNull(raw.longestRunSeconds !== undefined ? raw.longestRunSeconds : raw.longestRun);
  }
  if (raw.timeCaps !== undefined) record.timeCaps = numOrNull(raw.timeCaps);
  if (raw.seasonStats !== undefined) record.seasonStats = normalizeSeasonStats(raw.seasonStats);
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
    if (raw && Array.isArray(raw.matches)) {
      for (const entry of raw.matches) {
        if (!entry) continue;
        if (typeof entry === 'string') processedMatches.set(entry, { matchId: entry });
        else if (entry.matchId) processedMatches.set(String(entry.matchId), entry);
      }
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
      matches: Array.from(processedMatches.values()).slice(-200),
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

function loadSessions() {
  sessions.clear();
  revokedTokens.clear();
  const file = sessionsFilePath();
  try {
    if (!fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && Array.isArray(raw.revoked)) {
      for (const hash of raw.revoked) if (/^[0-9a-f]{64}$/i.test(String(hash || ''))) revokedTokens.add(String(hash).toLowerCase());
    }
    const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.sessions) ? raw.sessions : []);
    const now = Date.now();
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const token = String(item.token || '').trim();
      const userId = String(item.userId || '').trim();
      if (!token || !/^\d{1,25}$/.test(userId)) continue;
      const expiresAt = Number(item.expiresAt) || 0;
      if (expiresAt > 0 && expiresAt < now) continue;
      const rawProfile = item.profile && typeof item.profile === 'object' ? item.profile : {};
      const profile = {
        name: String(rawProfile.name || '').slice(0, 120),
        username: String(rawProfile.username || '').slice(0, 80),
        avatar: String(rawProfile.avatar || '').slice(0, 500),
        banner: String(rawProfile.banner || '').slice(0, 500),
      };
      sessions.set(token, {
        userId,
        createdAt: item.createdAt ? String(item.createdAt) : new Date(now).toISOString(),
        expiresAt: 0,
        profile,
      });
    }
  } catch (err) {
    console.warn('[sessions] Could not read session file:', err.message);
  }
}

function saveSessions() {
  const file = sessionsFilePath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = {
      updatedAt: new Date().toISOString(),
      sessions: Array.from(sessions.entries()).map(([token, session]) => ({
        token,
        userId: session.userId,
        createdAt: session.createdAt || '',
        expiresAt: 0,
        profile: session.profile || null,
      })),
      revoked: Array.from(revokedTokens).slice(-5000),
    };
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n');
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    console.warn('[sessions] Could not save session file:', err.message);
    return false;
  }
}

function sessionProfileFromRecord(record) {
  return {
    name: String(record && record.name || ''),
    username: String(record && record.username || ''),
    avatar: String(record && record.avatar || ''),
    banner: String(record && record.banner || ''),
  };
}

loadStats();
loadSessions();

function corsHeaders(req) {
  const origin = req.headers.origin;
  const headers = {
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,x-api-key',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (origin && (ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin))) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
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

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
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

function issueToken() {
  return crypto.randomBytes(32).toString('hex');
}

// Signed, non-expiring player session tokens. The server still keeps a session
// map (so "Log out" can revoke a token), but a valid signed token can restore a
// session even if the Railway volume is reset or the service restarts without
// its session file. This keeps players signed in "no matter what".
let cachedSessionSecret = null;
function sessionSecret() {
  if (cachedSessionSecret) return cachedSessionSecret;
  const envSecret = String(
    process.env.SESSION_SECRET
    || process.env.DISCORD_CLIENT_SECRET
    || process.env.DISCORD_TOKEN
    || process.env.BOT_API_KEY
    || process.env.AGENT_TOKEN
    || ''
  ).trim();
  if (envSecret) {
    cachedSessionSecret = crypto.createHash('sha256').update('mmm-player-session:' + envSecret).digest();
    return cachedSessionSecret;
  }
  const secretFile = path.join(path.dirname(sessionsFilePath()), '.player-session-secret');
  try {
    if (fs.existsSync(secretFile)) {
      const saved = fs.readFileSync(secretFile, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(saved)) {
        cachedSessionSecret = Buffer.from(saved, 'hex');
        return cachedSessionSecret;
      }
    }
    const generated = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(secretFile), { recursive: true });
    fs.writeFileSync(secretFile, generated.toString('hex') + '\n', { mode: 0o600 });
    cachedSessionSecret = generated;
    return cachedSessionSecret;
  } catch (err) {
    console.warn('[sessions] Could not read/write session secret file:', err.message);
    cachedSessionSecret = crypto.randomBytes(32);
    return cachedSessionSecret;
  }
}

function base64UrlEncode(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(text) {
  const normalized = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

function createPersistentToken(userId, profile, createdAt) {
  const payload = {
    v: 1,
    u: String(userId || ''),
    n: String(profile && profile.name || '').slice(0, 120),
    un: String(profile && profile.username || '').slice(0, 80),
    a: String(profile && profile.avatar || '').slice(0, 500),
    b: String(profile && profile.banner || '').slice(0, 500),
    t: String(createdAt || new Date().toISOString()),
  };
  const body = base64UrlEncode(Buffer.from(JSON.stringify(payload), 'utf8'));
  const signature = base64UrlEncode(crypto.createHmac('sha256', sessionSecret()).update('s1.' + body).digest());
  return 's1.' + body + '.' + signature;
}

function verifyPersistentToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== 's1') return null;
  const expected = base64UrlEncode(crypto.createHmac('sha256', sessionSecret()).update('s1.' + parts[1]).digest());
  if (!timingSafeEqualText(parts[2], expected)) return null;
  try {
    const data = JSON.parse(base64UrlDecode(parts[1]).toString('utf8'));
    const userId = String(data && data.u || '').trim();
    if (!/^\d{1,25}$/.test(userId)) return null;
    return {
      userId,
      createdAt: String(data.t || new Date().toISOString()),
      expiresAt: 0,
      profile: {
        name: String(data.n || '').slice(0, 120),
        username: String(data.un || '').slice(0, 80),
        avatar: String(data.a || '').slice(0, 500),
        banner: String(data.b || '').slice(0, 500),
      },
    };
  } catch (err) {
    return null;
  }
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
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

function currentTimeCapSeconds() {
  const leagueData = league.load();
  const seconds = Number(leagueData && leagueData.timeCapSeconds);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : rankings.DEFAULT_TIME_CAP_SECONDS;
}

function buildRankingContext() {
  const published = Array.from(players.values()).filter(hasPublishedData);
  return rankings.rankPlayers(published, {
    currentSeason: currentSeasonLabel(),
    timeCapSeconds: currentTimeCapSeconds(),
  });
}

function rankingInfoFor(record, context) {
  const ctx = context || buildRankingContext();
  const id = String(record && record.id || '');
  const found = ctx.byId.get(id);
  if (found) return found;
  // Signed-in profiles that are not published yet still show their verified
  // metrics when they have any, but never receive a fabricated rank.
  const total = rankings.aggregate(record);
  total.rating = rankings.playerRating(total, ctx.timeCapSeconds);
  const bucket = rankings.seasonBucket(record, ctx.season);
  const season = bucket ? rankings.aggregate(bucket) : null;
  if (season) season.rating = rankings.playerRating(season, ctx.timeCapSeconds);
  return {
    id,
    total,
    season,
    rating: total.rating,
    seasonRating: season ? season.rating : null,
    globalRank: null,
    seasonRank: null,
    groupRank: null,
    winRateRank: null,
  };
}

function publicPlayer(record, context) {
  const history = publicTeamHistory(record.teamHistory);
  const info = rankingInfoFor(record, context);
  const total = info.total;
  const season = info.season;
  const wins = total.wins;
  const losses = total.losses;
  const games = total.matchesPlayed;
  const winRate = total.winRate;
  const ranks = {
    global: info.globalRank,
    season: info.seasonRank,
    group: info.groupRank,
    winRate: info.winRateRank,
  };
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
    matchesPlayed: total.matchesPlayed,
    winRate,
    totalTags: total.totalTags,
    tags: total.totalTags,
    roundsPlayed: total.roundsPlayed,
    runRounds: total.runRounds,
    tagsPerRound: total.tagsPerRound,
    longestRunSeconds: total.longestRunSeconds,
    longestRun: total.longestRunSeconds,
    averageRunSeconds: total.averageRunSeconds,
    avgRunTime: total.averageRunSeconds,
    timeCaps: total.timeCaps,
    rating: total.rating,
    seasonRating: season ? season.rating : null,
    globalRank: info.globalRank,
    seasonRank: info.seasonRank,
    groupRank: info.groupRank,
    winRateRank: info.winRateRank,
    ranks,
    seedingPosition: record.seedingPosition,
    bracketPosition: record.bracketPosition,
    rank: record.rank,
    season: record.season || '',
    statsRecorded: hasPublishedData(record),
    updatedAt: record.updatedAt || '',
  };
}

function privatePlayer(record, context) {
  const base = publicPlayer(record, context);
  return {
    ...base,
    id: record.id,
    // Compatibility with the existing account renderer.
    team: record.team || '',
    teams: base.teams,
    teamHistory: base.teamHistory,
    wins: base.wins,
    losses: base.losses,
    totalTags: base.totalTags,
    longestRun: base.longestRunSeconds,
    longestRunSeconds: base.longestRunSeconds,
    timeCaps: base.timeCaps,
    seedingPosition: record.seedingPosition,
    bracketPosition: record.bracketPosition,
  };
}

function hasPublishedData(record) {
  if (!record) return false;
  // Only publish players with recorded league stats/standings. A profile that
  // merely linked Discord or inherited a retired team history has no verified
  // match data yet and stays out of the public directory until stats arrive.
  return [
    record.wins, record.losses, record.totalTags, record.longestRunSeconds,
    record.averageRunSeconds, record.roundsPlayed, record.timeCaps, record.rank,
    record.seedingPosition, record.bracketPosition,
  ].some((value) => value !== null && value !== undefined && value !== '');
}

function upsertRecord(raw, fallbackId) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(fallbackId || raw.discordId || raw.userId || raw.id || '').trim();
  if (!/^\d{5,25}$/.test(id)) return null;
  const existing = players.get(id) || blankPlayer(id);
  const record = applyRecord(existing, raw, id);
  if (!record.name) record.name = record.username || 'MMM player';
  if (!record.season) {
    const season = currentSeasonLabel();
    if (season) record.season = season;
  }
  mergeLeagueHistory(record);
  record.updatedAt = new Date().toISOString();
  players.set(id, record);
  return record;
}

// ---------------------------------------------------------------- AutoRef match reports

function normalizeKey(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function nonNegativeNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function addIdentityKeys(target, value) {
  for (const form of autorefRules.keyForms(value)) {
    if (form) target.add(form);
  }
  return target;
}

function playerNameKeys(player) {
  const gameName = String(player.gameName || player.name || '').trim();
  const team = String(player.team || player.currentTeam || '').trim();
  const keys = new Set();
  const full = normalizeKey(gameName);
  if (full) addIdentityKeys(keys, gameName);

  const teamNames = new Set();
  if (team) teamNames.add(team);
  const known = findLeagueTeam({ name: team, tag: '' });
  if (known) {
    if (known.name) teamNames.add(known.name);
    if (known.tag) teamNames.add(known.tag);
  }

  for (const teamName of teamNames) {
    const teamKey = normalizeKey(teamName);
    if (!teamKey) continue;
    if (full.startsWith(teamKey) && full.length > teamKey.length) {
      addIdentityKeys(keys, full.slice(teamKey.length));
    }
    if (full.endsWith(teamKey) && full.length > teamKey.length) {
      addIdentityKeys(keys, full.slice(0, full.length - teamKey.length));
    }
    const teamTokens = String(teamName).split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(normalizeKey);
    const tokens = gameName.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const stripped = normalizeKey(tokens.filter((token) => !teamTokens.includes(normalizeKey(token))).join(''));
    if (stripped && stripped !== full) addIdentityKeys(keys, stripped);
  }
  return Array.from(keys).filter((key) => key.length > 0);
}

async function loadGuildMembers() {
  const now = Date.now();
  if (now - guildMemberCache.at < GUILD_MEMBER_CACHE_MS) return guildMemberCache.list;
  const token = String(process.env.DISCORD_TOKEN || '').trim().replace(/^Bot\s+/i, '');
  const guildId = String(process.env.GUILD_ID || '').trim();
  if (!token || !guildId) {
    guildMemberCache = { at: now, list: [] };
    return [];
  }
  try {
    const members = [];
    let after = '';
    for (let page = 0; page < 10; page += 1) {
      const apiPath = `/guilds/${guildId}/members?limit=1000${after ? `&after=${encodeURIComponent(after)}` : ''}`;
      const batch = await discordFetch(apiPath, { headers: { Authorization: `Bot ${token}` } });
      if (!Array.isArray(batch) || !batch.length) break;
      for (const member of batch) {
        const user = member && member.user;
        const id = String((user && user.id) || '');
        if (!/^\d{5,25}$/.test(id)) continue;
        members.push({
          id,
          username: String(user.username || ''),
          globalName: String(user.global_name || user.globalName || ''),
          avatar: String(user.avatar || ''),
          nick: String(member.nick || ''),
          roles: Array.isArray(member.roles) ? member.roles.map(String) : [],
        });
      }
      if (batch.length < 1000) break;
      const lastId = batch[batch.length - 1] && batch[batch.length - 1].user && batch[batch.length - 1].user.id;
      if (!lastId || String(lastId) === after) break;
      after = String(lastId);
    }
    guildMemberCache = { at: Date.now(), list: members };
    return members;
  } catch (err) {
    console.warn('[stats] Could not fetch Discord guild members:', err.message);
    guildMemberCache = { at: Date.now(), list: [] };
    return [];
  }
}

const guildMemberDetailCache = new Map(); // userId -> { at, member }
const GUILD_MEMBER_DETAIL_CACHE_MS = 60 * 1000;

// Roles that are never a competitive team. Team roles are normally placed in the
// "Team Roles" section, but brand-new team roles (for example a freshly created
// Discord team role recognised by /autoref code) can sit anywhere on the list.
const NON_TEAM_ROLE_KEYS = new Set([
  'teamexecutive', 'captain', 'cocaptain', 'teamplayer',
  'owner', 'coowner', 'serverowner', 'administrator', 'admin', 'moderator', 'trialmoderator',
  'mmmmanager', 'mmmdeveloper', 'mmmoverseer', 'communitymanager', 'boardofdirectors',
  'staff', 'headcaster', 'caster', 'headcommentator', 'commentator', 'referee', 'headreferee',
  'seniorreferee', 'scrimreferee', 'checker', 'headchecker', 'eventhost', 'editor', 'partner',
  'sponsor', 'serverbooster', 'booster', 'bronze', 'silver', 'gold', 'platinum', 'diamond',
  'master', 'masterii', 'legend', 'emerald', 'amethyst', 'sapphire', 'iron', 'muted',
  'timecapper', 'unborncaptain', 'thankyou', 'firstintheserver', 'youtubeaccess', 'imgperms',
  'streamcord', 'discohookutils', 'antiraid', 'apexinnosponsor', 'pulsemanager', 'devisaura',
  'mmmautorefhelper', 'mmmapphelper', 'moderationbot',
]);

function roleKey(role) {
  return String((role && role.name) || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function looksLikeTeamRole(role) {
  if (!role || role.managed) return false;
  const name = String(role.name || '').trim();
  if (!name || name === '@everyone') return false;
  const key = roleKey(role);
  if (!key) return false;
  if (/teamroles|miscroles/.test(key)) return false;
  if (/(ping|access|perms)$/.test(key)) return false;
  if (/^season\d+champion$/.test(key)) return false;
  if (NON_TEAM_ROLE_KEYS.has(key)) return false;
  return true;
}

function retiredLeagueKeys(leagueData) {
  const data = leagueData || league.load() || {};
  return new Set((Array.isArray(data.retired) ? data.retired : [])
    .flatMap((entry) => [normalizeKey(entry && entry.name), normalizeKey(entry && (entry.tag || entry.abbr))])
    .filter(Boolean));
}

function registeredTeamNames() {
  try {
    const stats = liveLeague.getTeamStats();
    return (Array.isArray(stats.registeredTeams) ? stats.registeredTeams : [])
      .map((entry) => String(entry && entry.name ? entry.name : entry || '').trim())
      .filter(Boolean);
  } catch (err) {
    return [];
  }
}

/**
 * Team roles held by a Discord member. Authoritative teams (Team Roles section,
 * known league teams, or live /autoref code teams) win; otherwise a brand-new
 * Discord team role outside the section is accepted as the current team.
 */
function teamRolesForMember(member, roles, leagueData, registeredTeams) {
  const roleList = Array.isArray(roles) ? roles : [];
  const roleById = new Map(roleList.map((role) => [String((role && role.id) || ''), role]));
  const heldIds = new Set((member && Array.isArray(member.roles) ? member.roles : []).map(String));
  const held = Array.from(heldIds).map((id) => roleById.get(id)).filter(Boolean);
  if (!held.length) return [];

  const data = leagueData || league.load() || {};
  const retired = retiredLeagueKeys(data);
  const active = autorefRules.listTeamRoles(roleList, data);
  const activeIds = new Set(active.map((role) => String(role.id)));
  const activeKeys = new Set(active.map((role) => normalizeKey(role.name)).filter(Boolean));
  const registeredKeys = new Set((registeredTeams || []).map((entry) => normalizeKey(entry)).filter(Boolean));
  const knownKeys = new Set((Array.isArray(data.teams) ? data.teams : [])
    .flatMap((team) => [normalizeKey(team && team.name), normalizeKey(team && (team.tag || team.abbr))])
    .filter(Boolean));

  const authoritative = held.filter((role) => {
    const key = normalizeKey(role.name);
    if (!key || retired.has(key)) return false;
    return activeIds.has(String(role.id))
      || activeKeys.has(key)
      || registeredKeys.has(key)
      || knownKeys.has(key);
  });

  let pool = authoritative;
  if (!pool.length) {
    pool = held.filter((role) => {
      const key = normalizeKey(role.name);
      return key && !retired.has(key) && looksLikeTeamRole(role);
    });
  }
  return pool.slice().sort((a, b) => (
    (Number(b.position) || 0) - (Number(a.position) || 0)
    || String(a.name || '').localeCompare(String(b.name || ''))
  ));
}

function memberHasCaptainRole(member, roles) {
  const roleById = new Map((Array.isArray(roles) ? roles : [])
    .map((role) => [String((role && role.id) || ''), role]));
  const heldIds = Array.isArray(member && member.roles) ? member.roles.map(String) : [];
  return heldIds.some((id) => roleKey(roleById.get(id)) === 'captain');
}

async function fetchGuildMember(userId) {
  const key = String(userId || '');
  if (!/^\d{5,25}$/.test(key)) return null;
  const now = Date.now();
  const cached = guildMemberDetailCache.get(key);
  if (cached && now - cached.at < GUILD_MEMBER_DETAIL_CACHE_MS) return cached.member;
  const token = String(process.env.DISCORD_TOKEN || '').trim().replace(/^Bot\s+/i, '');
  const guildId = String(process.env.GUILD_ID || '').trim();
  if (!token || !guildId) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const member = await discordFetch(`/guilds/${guildId}/members/${key}`, {
      headers: { Authorization: `Bot ${token}` },
      signal: controller.signal,
    });
    guildMemberDetailCache.set(key, { at: Date.now(), member });
    return member;
  } catch (err) {
    if (err && err.status === 404) guildMemberDetailCache.set(key, { at: Date.now(), member: null });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Derive the player's current team and active team history from their Discord
 * team role. Discord is the source of truth for current team membership; match
 * reports only add stats and match history on top of it.
 */
async function syncDiscordTeam(record) {
  if (!record || !/^\d{5,25}$/.test(String(record.id || ''))) return record;
  const member = await fetchGuildMember(record.id);
  if (!member) return record;
  let roles = [];
  try { roles = await autorefRules.fetchGuildRolesCached(false); } catch (err) { roles = []; }
  if (!Array.isArray(roles) || !roles.length) return record;
  const leagueData = league.load();
  const teamRoles = teamRolesForMember(member, roles, leagueData, registeredTeamNames());
  if (!teamRoles.length) return record;

  const current = teamRoles[0];
  const teamName = String(current.name || '').trim();
  if (!teamName) return record;
  const captain = memberHasCaptainRole(member, roles);
  const history = normalizeTeamHistory(record.teamHistory);
  const key = normalizeKey(teamName);
  let changed = false;

  if (record.team !== teamName) {
    record.team = teamName;
    changed = true;
  }
  const existing = history.find((entry) => normalizeKey(entry.name) === key);
  if (existing) {
    if (captain && !existing.captain) {
      existing.captain = true;
      existing.role = existing.role || 'Captain';
      changed = true;
    }
  } else {
    history.push({
      name: teamName,
      tag: '',
      role: captain ? 'Captain' : '',
      captain,
      retired: false,
    });
    changed = true;
  }
  if (changed) {
    record.teamHistory = history;
    record.updatedAt = new Date().toISOString();
    saveStats();
  }
  return record;
}

function addTeamKeys(target, teamName) {
  const key = normalizeKey(teamName);
  if (key) target.add(key);
  const known = findLeagueTeam({ name: String(teamName || ''), tag: '' });
  if (known) {
    if (known.name) target.add(normalizeKey(known.name));
    if (known.tag) target.add(normalizeKey(known.tag));
  }
  return target;
}

function recordHasTeam(id, team) {
  const record = players.get(String(id));
  if (!record) return false;
  const teamKey = normalizeKey(team);
  if (!teamKey) return false;
  const keys = new Set([teamKey]);
  const known = findLeagueTeam({ name: team, tag: '' });
  if (known) {
    if (known.name) keys.add(normalizeKey(known.name));
    if (known.tag) keys.add(normalizeKey(known.tag));
  }
  if (record.team && keys.has(normalizeKey(record.team))) return true;
  return (record.teamHistory || []).some((entry) => (
    keys.has(normalizeKey(entry.name)) || (entry.tag && keys.has(normalizeKey(entry.tag)))
  ));
}

function buildMatchCandidates(guildMembers, roles, leagueData) {
  const map = new Map();
  const roleList = Array.isArray(roles) ? roles : [];
  const roleById = new Map(roleList.map((role) => [String((role && role.id) || ''), role]));
  const teamRoleIds = new Set(autorefRules
    .listTeamRoles(roleList, leagueData || league.load())
    .map((role) => String(role.id)));
  for (const member of guildMembers) {
    if (!member || !/^\d{5,25}$/.test(String(member.id || ''))) continue;
    const id = String(member.id);
    if (!map.has(id)) map.set(id, { id, aliases: [], username: '', globalName: '', avatar: '', teamKeys: new Set() });
    const candidate = map.get(id);
    candidate.aliases.push(member.username, member.globalName, member.nick);
    if (!candidate.username && member.username) candidate.username = member.username;
    if (!candidate.globalName && member.globalName) candidate.globalName = member.globalName;
    if (!candidate.avatar && member.avatar) candidate.avatar = member.avatar;
    for (const roleId of Array.isArray(member.roles) ? member.roles : []) {
      const role = roleById.get(String(roleId));
      if (!role) continue;
      if (teamRoleIds.has(String(role.id)) || looksLikeTeamRole(role)) {
        addTeamKeys(candidate.teamKeys, role.name);
      }
    }
  }
  for (const record of players.values()) {
    if (!/^\d{5,25}$/.test(String(record.id || ''))) continue;
    const id = String(record.id);
    if (!map.has(id)) map.set(id, { id, aliases: [], username: '', globalName: '', avatar: '', teamKeys: new Set() });
    const candidate = map.get(id);
    candidate.aliases.push(record.username, record.name);
    if (!candidate.username && record.username) candidate.username = record.username;
    if (!candidate.globalName && record.name) candidate.globalName = record.name;
    if (!candidate.avatar && record.avatar) candidate.avatar = record.avatar;
    if (record.team) addTeamKeys(candidate.teamKeys, record.team);
    for (const entry of Array.isArray(record.teamHistory) ? record.teamHistory : []) {
      if (entry && entry.name) addTeamKeys(candidate.teamKeys, entry.name);
    }
  }
  return Array.from(map.values()).map((candidate) => ({
    ...candidate,
    keys: Array.from(new Set(candidate.aliases.flatMap((alias) => autorefRules.keyForms(alias)).filter(Boolean))),
    teamKeys: Array.from(candidate.teamKeys),
  }));
}

function candidateHasTeam(candidate, team) {
  if (!candidate) return false;
  if (recordHasTeam(candidate.id, team)) return true;
  const teamKey = normalizeKey(team);
  if (!teamKey) return false;
  const wanted = addTeamKeys(new Set(), team);
  return (candidate.teamKeys || []).some((key) => wanted.has(key));
}

function resolveMatchPlayer(player, candidates) {
  if (player && /^\d{5,25}$/.test(String(player.discordId || ''))) {
    return { discordId: String(player.discordId), candidate: null, score: 1000 };
  }
  const wantedKeys = playerNameKeys(player || {});
  if (!wantedKeys.length) return null;
  const team = String((player && player.team) || '');

  const scored = [];
  for (const candidate of candidates) {
    let score = 0;
    for (const key of wantedKeys) {
      for (const alias of candidate.keys) {
        if (key === alias) {
          score = Math.max(score, 100 + Math.min(key.length, 25));
        } else if (key.length >= 4 && alias.length >= 4 && (alias.endsWith(key) || key.endsWith(alias))) {
          score = Math.max(score, 70 + Math.min(key.length, alias.length));
        }
      }
    }
    if (score > 0) scored.push({ candidate, score, teamMatch: candidateHasTeam(candidate, team) });
  }
  if (!scored.length) return null;

  const bestScore = Math.max(...scored.map((entry) => entry.score));
  let top = scored.filter((entry) => entry.score === bestScore);
  const teamPreferred = top.filter((entry) => entry.teamMatch);
  if (teamPreferred.length) top = teamPreferred;
  if (top.length !== 1) return null;
  return { discordId: top[0].candidate.id, candidate: top[0].candidate, score: bestScore, teamMatch: top[0].teamMatch };
}

function ensureMatchTeam(record, team) {
  const rawTeam = String(team || '').trim();
  if (!rawTeam) return;
  const known = findLeagueTeam({ name: rawTeam, tag: '' });
  const teamName = known ? known.name : rawTeam;
  record.team = teamName;
  const history = Array.isArray(record.teamHistory) ? record.teamHistory : [];
  const key = normalizeKey(teamName);
  const existing = history.find((entry) => normalizeKey(entry.name) === key);
  if (existing) {
    if (known && known.tag && !existing.tag) existing.tag = known.tag;
  } else {
    history.push({
      name: teamName,
      tag: known && known.tag ? known.tag : '',
      role: '',
      captain: false,
      retired: Boolean(known && known.retired),
    });
  }
  record.teamHistory = history;
}

function autorefSessionSummary(session) {
  if (!session || typeof session !== 'object') return null;
  return {
    action: session.action || 'JOIN',
    team1: String(session.team1 || ''),
    team2: String(session.team2 || ''),
    caster: Boolean(session.caster),
    matchType: String(session.matchType || 'Seeding'),
    targetPlayers: Number(session.targetPlayers) || 0,
    playersJoined: session.playersJoined == null ? null : Number(session.playersJoined),
    round: session.round == null ? null : Number(session.round),
    roundHalf: session.roundHalf == null ? null : Number(session.roundHalf),
    stage: String(session.stage || ''),
    phase: String(session.phase || ''),
    queuedAt: session.queuedAt || '',
  };
}

function blankSeasonStatBucket() {
  return {
    wins: null,
    losses: null,
    averageRunSeconds: null,
    runRounds: null,
    roundsPlayed: null,
    totalTags: null,
    longestRunSeconds: null,
    timeCaps: null,
  };
}

function snapshotStatTotals(record) {
  return {
    wins: numOrNull(record.wins),
    losses: numOrNull(record.losses),
    averageRunSeconds: numOrNull(record.averageRunSeconds),
    runRounds: numOrNull(record.runRounds),
    roundsPlayed: numOrNull(record.roundsPlayed),
    totalTags: numOrNull(record.totalTags),
    longestRunSeconds: numOrNull(record.longestRunSeconds),
    timeCaps: numOrNull(record.timeCaps),
  };
}

function hasAnyRecordedStat(record) {
  return [
    record.wins, record.losses, record.averageRunSeconds, record.runRounds,
    record.roundsPlayed, record.totalTags, record.longestRunSeconds, record.timeCaps,
  ].some((value) => value !== null && value !== undefined);
}

function ensureSeasonStatsMap(record) {
  if (!record.seasonStats || typeof record.seasonStats !== 'object' || Array.isArray(record.seasonStats)) {
    record.seasonStats = {};
  }
  return record.seasonStats;
}

function applyStatTotals(target, entry, report) {
  const tags = nonNegativeNumber(entry.tags != null ? entry.tags : entry.totalTags);
  target.totalTags = (target.totalTags == null ? 0 : nonNegativeNumber(target.totalTags)) + tags;

  const longest = nonNegativeNumber(entry.longestRunSeconds);
  const runRounds = nonNegativeNumber(entry.runRounds);
  if (longest > 0 || runRounds > 0) {
    target.longestRunSeconds = target.longestRunSeconds == null
      ? longest
      : Math.max(nonNegativeNumber(target.longestRunSeconds), longest);
  }

  if (runRounds > 0) {
    const previousRounds = target.runRounds != null && nonNegativeNumber(target.runRounds) > 0
      ? nonNegativeNumber(target.runRounds)
      : (target.averageRunSeconds != null ? 1 : 0);
    const previousAverage = target.averageRunSeconds != null ? nonNegativeNumber(target.averageRunSeconds) : 0;
    const totalRounds = previousRounds + runRounds;
    const totalSeconds = previousAverage * previousRounds + nonNegativeNumber(entry.runSeconds);
    target.averageRunSeconds = totalRounds > 0 ? Math.round((totalSeconds / totalRounds) * 10) / 10 : null;
    target.runRounds = totalRounds;
  }

  target.timeCaps = (target.timeCaps == null ? 0 : nonNegativeNumber(target.timeCaps)) +
    nonNegativeNumber(entry.timeCaps);

  let winAdd = numOrNull(entry.wins);
  let lossAdd = numOrNull(entry.losses);
  if (winAdd == null && lossAdd == null) {
    const winnerKey = normalizeKey(report.winnerTeam || '');
    const teamKey = normalizeKey(entry.team || '');
    const team1Key = normalizeKey(report.team1 || '');
    const team2Key = normalizeKey(report.team2 || '');
    if (teamKey && teamKey === winnerKey) { winAdd = 1; lossAdd = 0; }
    else if (teamKey && (teamKey === team1Key || teamKey === team2Key)) { winAdd = 0; lossAdd = 1; }
    else { winAdd = 0; lossAdd = 0; }
  }
  target.wins = (target.wins == null ? 0 : nonNegativeNumber(target.wins)) + nonNegativeNumber(winAdd);
  target.losses = (target.losses == null ? 0 : nonNegativeNumber(target.losses)) + nonNegativeNumber(lossAdd);

  const roundsPlayed = entry.roundsPlayed != null ? entry.roundsPlayed : report.roundsPlayed;
  if (roundsPlayed != null && nonNegativeNumber(roundsPlayed) > 0) {
    target.roundsPlayed = (target.roundsPlayed == null ? 0 : nonNegativeNumber(target.roundsPlayed)) +
      nonNegativeNumber(roundsPlayed);
  }
  return target;
}

function applyMatchPlayer(record, entry, report) {
  const currentSeason = currentSeasonLabel()
    || String((report && report.season) || '').trim()
    || record.season
    || 'Current season';
  if (!record.season) record.season = currentSeason;
  ensureMatchTeam(record, entry.team || '');

  const seasonMap = ensureSeasonStatsMap(record);
  // Records created before season buckets existed only hold one aggregate.
  // Preserve that aggregate under its labelled season before adding new data.
  if (!Object.keys(seasonMap).length && record.season && hasAnyRecordedStat(record)) {
    seasonMap[record.season] = snapshotStatTotals(record);
  }
  let seasonKey = Object.keys(seasonMap)
    .find((label) => rankings.normalizeSeason(label) === rankings.normalizeSeason(currentSeason));
  if (!seasonKey) {
    seasonKey = currentSeason;
    seasonMap[seasonKey] = blankSeasonStatBucket();
  }

  applyStatTotals(record, entry, report || {});
  applyStatTotals(seasonMap[seasonKey], entry, report || {});
  record.seasonStats = seasonMap;
  record.updatedAt = new Date().toISOString();
  return record;
}

async function handleSiteApi(req, res, deps) {
  const requestUrl = new URL(req.url || '/', 'http://localhost');
  const pathname = requestUrl.pathname.replace(/\/+$/, '') || '/';
  const method = req.method || 'GET';
  const client = deps && typeof deps.getClient === 'function' ? deps.getClient() : null;
  const status = deps && typeof deps.getStatus === 'function' ? deps.getStatus() : {};

  if (method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    res.end();
    return true;
  }

  if (method === 'GET' && pathname === '/health') {
    let liveForHealth = null;
    try { liveForHealth = await liveLeague.getLiveLeague(); } catch (err) { liveForHealth = null; }
    const summary = league.seasonSummary(liveForHealth || undefined);
    const discordOnline = Boolean(client && typeof client.isReady === 'function' && client.isReady());
    const autoref = deps && typeof deps.getAutorefStatus === 'function'
      ? deps.getAutorefStatus()
      : (status && status.autoref ? status.autoref : null);
    sendJson(res, 200, {
      ok: true,
      service: 'MMM Auto Ref Helper',
      time: new Date().toISOString(),
      discordOnline,
      botOnline: discordOnline,
      discordTag: client && client.user ? client.user.tag : null,
      agentOnline: Boolean(status.agentOnline || (autoref && autoref.agentOnline)),
      gameRunning: Boolean(status.gameRunning || (autoref && autoref.gameRunning)),
      modOnline: Boolean(status.modOnline || (autoref && autoref.modOnline)),
      pluginVersion: autoref ? (autoref.pluginVersion || null) : null,
      autorefStatus: autoref ? (autoref.status || 'offline') : 'offline',
      currentMatch: autoref && autoref.session ? autorefSessionSummary(autoref.session) : null,
      matchHeartbeat: autoref && autoref.matchHeartbeat ? autoref.matchHeartbeat : null,
      lastMatch: autoref ? (autoref.lastMatch || null) : null,
      speech: autoref ? (autoref.speech || null) : null,
      speechEvents: autoref && Array.isArray(autoref.speechEvents) ? autoref.speechEvents.slice(0, 12) : [],
      playersLoaded: players.size,
      statsUpdatedAt: statsUpdatedAt || null,
      league: summary ? {
        season: summary.season,
        seasonNumber: summary.seasonNumber,
        seasonRoman: summary.seasonRoman,
        applications: summary.applications ? summary.applications.status : 'open',
        bracketUrl: summary.bracketUrl || '',
        bracketResolved: Boolean(summary.bracketData),
        bracketData: summary.bracketData ? {
          title: summary.bracketData.title || '',
          url: summary.bracketData.url || '',
          fetchedAt: summary.bracketData.fetchedAt || '',
          sourceUpdatedAt: summary.bracketData.sourceUpdatedAt || '',
          updatedAt: summary.bracketData.updatedAt || '',
          winnersRounds: Array.isArray(summary.bracketData.winners) ? summary.bracketData.winners.length : 0,
          losersRounds: Array.isArray(summary.bracketData.losers) ? summary.bracketData.losers.length : 0,
          finalsMatches: Array.isArray(summary.bracketData.finals) ? summary.bracketData.finals.length : 0,
        } : null,
        teams: summary.teamCount,
        updatedAt: summary.updatedAt,
        syncedAt: liveForHealth && liveForHealth.live ? liveForHealth.live.syncedAt : null,
      } : null,
      webhookConfigured: autorefRules.hasMatchWebhook(),
      cheatWebhookConfigured: autorefRules.hasCheatWebhook(),
      bansCount: autorefRules.listBans().length,
    }, req);
    return true;
  }

  if (method === 'GET' && pathname === '/public/autoref') {
    const autoref = deps && typeof deps.getAutorefStatus === 'function'
      ? deps.getAutorefStatus()
      : (status && status.autoref ? status.autoref : {
        agentOnline: Boolean(status && status.agentOnline),
        gameRunning: Boolean(status && status.gameRunning),
        modOnline: Boolean(status && status.modOnline),
        pluginVersion: null,
        status: status && status.agentOnline ? 'idle' : 'offline',
        phase: 'idle',
        session: null,
        matchHeartbeat: null,
        lastMatch: null,
        events: [],
        speech: null,
        speechEvents: [],
        updatedAt: new Date().toISOString(),
      });
    let live = null;
    try { live = await liveLeague.getLiveLeague(); } catch (err) { live = null; }
    const recentMatches = live && live.live && Array.isArray(live.live.recentMatches)
      ? live.live.recentMatches.slice(-6).reverse()
      : [];
    const discordOnline = Boolean(client && typeof client.isReady === 'function' && client.isReady());
    sendJson(res, 200, {
      ok: true,
      service: 'MMM Auto Ref Helper',
      time: new Date().toISOString(),
      updatedAt: autoref.updatedAt || new Date().toISOString(),
      discordOnline,
      botOnline: discordOnline,
      discordTag: client && client.user ? client.user.tag : null,
      agentOnline: Boolean(autoref.agentOnline),
      gameRunning: Boolean(autoref.gameRunning),
      modOnline: Boolean(autoref.modOnline),
      pluginVersion: autoref.pluginVersion || null,
      status: autoref.status || 'offline',
      phase: autoref.phase || 'idle',
      session: autoref.session || null,
      matchHeartbeat: autoref.matchHeartbeat || null,
      lastMatch: recentMatches[0] || autoref.lastMatch || null,
      recentMatches,
      events: Array.isArray(autoref.events) ? autoref.events : [],
      speech: autoref.speech || null,
      speechEvents: Array.isArray(autoref.speechEvents) ? autoref.speechEvents : [],
      league: live ? {
        season: live.season,
        teams: Array.isArray(live.teams) ? live.teams.length : 0,
        updatedAt: live.updatedAt,
        syncedAt: live.live ? live.live.syncedAt : null,
        discordTeams: live.live ? live.live.discordTeams.length : 0,
        addedTeams: live.live ? live.live.addedTeams : [],
        matchCount: live.live ? live.live.matchCount : 0,
      } : null,
      bracketUrl: live && live.bracketUrl ? live.bracketUrl : '',
      webhookConfigured: autorefRules.hasMatchWebhook(),
      cheatWebhookConfigured: autorefRules.hasCheatWebhook(),
    }, req);
    return true;
  }

  if (method === 'GET' && pathname === '/public/league') {
    const data = await liveLeague.getLiveLeague();
    if (!data) { sendJson(res, 503, { error: 'League data is not available.' }, req); return true; }
    sendJson(res, 200, data, req);
    return true;
  }
  if (method === 'GET' && pathname === '/public/season') {
    const live = await liveLeague.getLiveLeague();
    const data = league.seasonSummary(live);
    if (!data) { sendJson(res, 503, { error: 'League data is not available.' }, req); return true; }
    sendJson(res, 200, data, req);
    return true;
  }
  if (method === 'GET' && pathname === '/public/teams') {
    const data = await liveLeague.getLiveLeague();
    if (!data) { sendJson(res, 503, { error: 'League data is not available.' }, req); return true; }
    sendJson(res, 200, {
      season: data.season,
      updatedAt: data.updatedAt,
      teamCount: data.teams.length,
      teams: data.teams,
      teamRankings: data.teamRankings || [],
      teamRankingFormula: data.teamRankingFormula || rankings.FORMULAS.teamRating,
      retired: data.retired || [],
      live: data.live || null,
    }, req);
    return true;
  }
  if (method === 'GET' && pathname === '/public/standings') {
    const data = await liveLeague.getLiveLeague();
    if (!data) { sendJson(res, 503, { error: 'League data is not available.' }, req); return true; }
    sendJson(res, 200, {
      season: data.season,
      updatedAt: data.updatedAt,
      teamCount: data.teams.length,
      standings: data.standings,
      teamRankings: data.teamRankings || [],
      teamRankingFormula: data.teamRankingFormula || rankings.FORMULAS.teamRating,
      live: data.live || null,
    }, req);
    return true;
  }
  if (method === 'GET' && pathname === '/public/bracket') {
    const data = await liveLeague.getLiveLeague();
    if (!data) { sendJson(res, 503, { error: 'League data is not available.' }, req); return true; }
    sendJson(res, 200, {
      season: data.season,
      updatedAt: data.updatedAt,
      url: data.bracketUrl || '',
      link: data.bracketLink || null,
      data: data.bracketData || null,
      bracket: data.bracket,
    }, req);
    return true;
  }
  if (method === 'GET' && pathname === '/public/champions') {
    const data = await liveLeague.getLiveLeague();
    if (!data) { sendJson(res, 503, { error: 'League data is not available.' }, req); return true; }
    sendJson(res, 200, { updatedAt: data.updatedAt, champions: data.champions }, req);
    return true;
  }

  if (method === 'GET' && pathname === '/public/player-stats') {
    const context = buildRankingContext();
    const list = Array.from(players.values())
      .filter(hasPublishedData)
      .map((record) => publicPlayer(record, context))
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
    sendJson(res, 200, {
      updatedAt: statsUpdatedAt || new Date().toISOString(),
      season: context.season,
      timeCapSeconds: context.timeCapSeconds,
      count: list.length,
      formulas: rankings.FORMULAS,
      players: list,
    }, req);
    return true;
  }

  if (method === 'GET' && pathname === '/public/rankings') {
    const live = await liveLeague.getLiveLeague();
    if (!live) { sendJson(res, 503, { error: 'League data is not available.' }, req); return true; }
    const context = buildRankingContext();
    const playerList = Array.from(players.values())
      .filter(hasPublishedData)
      .map((record) => publicPlayer(record, context))
      .sort((a, b) => {
        const rankA = a.globalRank == null ? Number.MAX_SAFE_INTEGER : Number(a.globalRank);
        const rankB = b.globalRank == null ? Number.MAX_SAFE_INTEGER : Number(b.globalRank);
        if (rankA !== rankB) return rankA - rankB;
        const ratingA = a.rating == null ? -1 : Number(a.rating);
        const ratingB = b.rating == null ? -1 : Number(b.rating);
        if (ratingA !== ratingB) return ratingB - ratingA;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });
    const teamByKey = new Map((live.teams || []).map((team) => [
      rankings.normalizeKey(team && team.name),
      team,
    ]));
    const teamList = (live.teamRankings || []).map((ranked) => {
      const team = teamByKey.get(rankings.normalizeKey(ranked.name)) || {};
      return {
        name: ranked.name,
        globalRank: ranked.globalRank,
        rating: ranked.rating,
        ratingRank: ranked.ratingRank,
        championships: ranked.championships,
        championshipSeasons: ranked.championshipSeasons || [],
        seasonRank: ranked.seasonRank,
        record: team.record || '',
        wins: team.wins,
        losses: team.losses,
        played: team.played,
        winPct: team.winPct,
        diff: team.diff,
        status: team.status,
        monogram: team.monogram || '',
      };
    });
    sendJson(res, 200, {
      season: live.season,
      seasonNumber: live.seasonNumber,
      seasonRoman: live.seasonRoman,
      updatedAt: live.updatedAt || statsUpdatedAt || new Date().toISOString(),
      statsUpdatedAt: statsUpdatedAt || null,
      timeCapSeconds: context.timeCapSeconds,
      playerCount: playerList.length,
      teamCount: teamList.length,
      formulas: rankings.FORMULAS,
      players: playerList,
      teams: teamList,
    }, req);
    return true;
  }

  if ((method === 'GET' || method === 'PUT' || method === 'POST') && pathname === '/admin/player-stats') {
    if (!adminAuthorized(req)) {
      sendJson(res, 401, { error: 'Staff API key required.' }, req);
      return true;
    }
    if (method === 'GET') {
      const context = buildRankingContext();
      sendJson(res, 200, {
        updatedAt: statsUpdatedAt || null,
        players: Array.from(players.values()).map((record) => ({ ...privatePlayer(record, context) })),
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
    const updatedIds = [];
    const rejected = [];
    for (const item of incoming) {
      const record = upsertRecord(item, item && (item.discordId || item.userId || item.id));
      if (record) updatedIds.push(record);
      else rejected.push((item && (item.discordId || item.id)) || 'unknown');
    }
    const context = buildRankingContext();
    const updated = updatedIds.map((record) => privatePlayer(record, context));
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
    const updatedRecords = [];
    for (const item of incoming) {
      const record = upsertRecord(item, item && (item.discordId || item.userId || item.id));
      if (record) updatedRecords.push(record);
    }
    const context = buildRankingContext();
    const updated = updatedRecords.map((record) => privatePlayer(record, context));
    if (!updated.length) {
      sendJson(res, 400, { error: 'No valid Auto Ref player records.' }, req);
      return true;
    }
    const saved = saveStats();
    sendJson(res, 200, { ok: true, saved, updatedAt: statsUpdatedAt, players: updated }, req);
    return true;
  }

  if (method === 'POST' && pathname === '/autoref/match-report') {
    if (!adminAuthorized(req)) {
      sendJson(res, 401, { error: 'Auto Ref agent token required.' }, req);
      return true;
    }
    let body;
    try { body = await readBody(req); }
    catch (err) { sendJson(res, err.status || 400, { error: err.message }, req); return true; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { error: 'Send a match report object from AutoRef.' }, req);
      return true;
    }
    const matchId = String(body.matchId || '').trim();
    if (!matchId) {
      sendJson(res, 400, { error: 'Match report needs a matchId.' }, req);
      return true;
    }
    if (processedMatches.has(matchId)) {
      const previous = processedMatches.get(matchId) || {};
      let webhookPosted = Boolean(previous.webhookPosted);
      let webhookError = previous.webhookError || '';
      if (body.complete !== false && !webhookPosted && !previous.webhookInFlight && autorefRules.hasMatchWebhook()) {
        previous.webhookInFlight = true;
        const hook = await autorefRules.postMatchWebhook(body);
        previous.webhookInFlight = false;
        webhookPosted = Boolean(hook.posted);
        previous.webhookPosted = webhookPosted;
        previous.webhookConfigured = Boolean(hook.configured);
        if (hook.error) {
          webhookError = hook.error;
          previous.webhookError = hook.error;
        } else {
          delete previous.webhookError;
          webhookError = '';
        }
        saveStats();
      }
      let bracketPointsPosted = Boolean(previous.bracketPointsPosted);
      let bracketPointsError = previous.bracketPointsError || '';
      if (body.complete !== false && !bracketPointsPosted && !previous.bracketPointsInFlight) {
        previous.bracketPointsInFlight = true;
        const bp = await postBracketPointsForMatch();
        previous.bracketPointsInFlight = false;
        if (bp.configured) {
          previous.bracketPointsConfigured = true;
          previous.bracketPointsPosted = Boolean(bp.posted);
          bracketPointsPosted = Boolean(bp.posted);
          if (bp.error) {
            bracketPointsError = bp.error;
            previous.bracketPointsError = bp.error;
          } else {
            delete previous.bracketPointsError;
            bracketPointsError = '';
          }
          saveStats();
        }
      }
      sendJson(res, 200, {
        ok: true,
        duplicate: true,
        matchId,
        matchedCount: previous.matchedCount || 0,
        updated: previous.updated || 0,
        unmatched: previous.unmatched || [],
        teamsUpdated: previous.teamsUpdated || null,
        updatedAt: statsUpdatedAt || null,
        webhookConfigured: autorefRules.hasMatchWebhook(),
        webhookPosted,
        ...(webhookError ? { webhookError } : {}),
        bracketPointsConfigured: Boolean(previous.bracketPointsConfigured),
        bracketPointsPosted,
        ...(bracketPointsError ? { bracketPointsError } : {}),
      }, req);
      return true;
    }
    const entries = Array.isArray(body.players) ? body.players.filter((p) => p && typeof p === 'object') : [];
    if (!entries.length) {
      sendJson(res, 400, { error: 'Match report contains no players.' }, req);
      return true;
    }

    const guildMembers = await loadGuildMembers();
    let guildRoles = [];
    try { guildRoles = await autorefRules.fetchGuildRolesCached(false); } catch (err) { guildRoles = []; }
    const candidates = buildMatchCandidates(guildMembers, guildRoles, league.load());
    const matched = [];
    const unmatched = [];
    const updatedIds = new Set();
    const seenReportNames = new Set();

    for (const entry of entries) {
      const gameName = String(entry.gameName || entry.name || '').trim();
      if (!gameName) continue;
      const reportKey = normalizeKey(gameName);
      if (reportKey && seenReportNames.has(reportKey)) continue;
      if (reportKey) seenReportNames.add(reportKey);

      const resolution = resolveMatchPlayer(entry, candidates);
      if (!resolution) {
        unmatched.push(gameName);
        continue;
      }
      const id = String(resolution.discordId);
      const record = players.get(id) || blankPlayer(id);
      if (resolution.candidate) {
        const c = resolution.candidate;
        if (!record.username && c.username) record.username = c.username;
        if ((!record.name || record.name === 'MMM player') && (c.globalName || c.username)) {
          record.name = c.globalName || c.username;
        }
        if (!record.avatar && c.avatar) {
          const ext = c.avatar.startsWith('a_') ? 'gif' : 'png';
          record.avatar = `https://cdn.discordapp.com/avatars/${id}/${c.avatar}.${ext}?size=256`;
        }
      }
      applyMatchPlayer(record, { ...entry, gameName }, body);
      mergeLeagueHistory(record);
      if (!record.name || record.name === 'MMM player') record.name = gameName;
      record.updatedAt = new Date().toISOString();
      players.set(id, record);
      updatedIds.add(id);
      matched.push({
        gameName,
        discordId: id,
        name: record.name || record.username || gameName,
        score: resolution.score,
      });
    }

    let teamUpdate = null;
    try {
      teamUpdate = liveLeague.recordMatchTeams(body, matchId);
    } catch (err) {
      console.warn('[team-stats] Could not update team records:', (err && err.message) || err);
    }

    const summary = {
      matchId,
      matchedCount: matched.length,
      updated: updatedIds.size,
      unmatched,
      at: new Date().toISOString(),
      teamsUpdated: teamUpdate && teamUpdate.applied ? {
        team1: teamUpdate.team1,
        team2: teamUpdate.team2,
        team1Score: teamUpdate.team1Score,
        team2Score: teamUpdate.team2Score,
        winnerTeam: teamUpdate.winnerTeam,
        saved: Boolean(teamUpdate.saved),
      } : null,
      webhookConfigured: autorefRules.hasMatchWebhook(),
      webhookPosted: false,
      webhookInFlight: false,
      bracketPointsConfigured: false,
      bracketPointsPosted: false,
      bracketPointsInFlight: false,
    };
    processedMatches.set(matchId, summary);
    while (processedMatches.size > 200) {
      const oldest = processedMatches.keys().next().value;
      if (oldest === undefined) break;
      processedMatches.delete(oldest);
    }

    if (body.complete !== false && summary.webhookConfigured) {
      summary.webhookInFlight = true;
      const hook = await autorefRules.postMatchWebhook(body);
      summary.webhookInFlight = false;
      summary.webhookPosted = Boolean(hook.posted);
      if (hook.error) summary.webhookError = hook.error;
    } else if (body.complete !== false) {
      console.warn(`[webhook] Match report ${matchId} is complete, but no match webhook is configured.`);
    }

    if (body.complete !== false && !summary.bracketPointsPosted) {
      summary.bracketPointsInFlight = true;
      const bp = await postBracketPointsForMatch();
      summary.bracketPointsInFlight = false;
      if (bp.configured) {
        summary.bracketPointsConfigured = true;
        summary.bracketPointsPosted = Boolean(bp.posted);
        if (bp.error) summary.bracketPointsError = bp.error;
      }
    }

    const saved = saveStats();
    console.log(`[stats] Match report ${matchId}: matched ${matched.length}/${entries.length}, updated ${updatedIds.size}, unmatched ${unmatched.length}.`);
    sendJson(res, 200, {
      ok: true,
      matchId,
      matchedCount: matched.length,
      updated: updatedIds.size,
      matched,
      unmatched,
      teamsUpdated: summary.teamsUpdated,
      saved,
      updatedAt: statsUpdatedAt,
      webhookConfigured: summary.webhookConfigured,
      webhookPosted: Boolean(summary.webhookPosted),
      ...(summary.webhookError ? { webhookError: summary.webhookError } : {}),
      bracketPointsConfigured: Boolean(summary.bracketPointsConfigured),
      bracketPointsPosted: Boolean(summary.bracketPointsPosted),
      ...(summary.bracketPointsError ? { bracketPointsError: summary.bracketPointsError } : {}),
      ...(saved ? {} : { warning: 'Stats saved in memory only; set PLAYER_STATS_FILE to a persistent volume.' }),
    }, req);
    return true;
  }

  if (method === 'GET' && pathname === '/autoref/rules') {
    if (!adminAuthorized(req)) {
      sendJson(res, 401, { error: 'Auto Ref agent token required.' }, req);
      return true;
    }
    try {
      const document = await autorefRules.getRulesDocument({
        team1: requestUrl.searchParams.get('team1') || '',
        team2: requestUrl.searchParams.get('team2') || '',
        caster: requestUrl.searchParams.get('caster') || '',
      });
      const bodyText = Buffer.from(document, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/tab-separated-values; charset=utf-8',
        'Content-Length': bodyText.length,
        'Cache-Control': 'no-store',
      });
      res.end(bodyText);
    } catch (err) {
      sendJson(res, 500, { error: err && err.message ? err.message : 'Could not build roster rules.' }, req);
    }
    return true;
  }

  if (method === 'POST' && pathname === '/autoref/cheat-clip') {
    if (!adminAuthorized(req)) {
      sendJson(res, 401, { error: 'Auto Ref agent token required.' }, req);
      return true;
    }
    let body;
    try { body = await readBody(req, CHEAT_CLIP_BODY_BYTES); }
    catch (err) { sendJson(res, err.status || 400, { error: err.message }, req); return true; }
    let prepared;
    try {
      prepared = autorefRules.prepareCheatClipPayload(body);
    } catch (err) {
      sendJson(res, (err && err.status) || 400, { error: (err && err.message) || 'Invalid cheat clip.' }, req);
      return true;
    }
    const hook = await autorefRules.postCheatWebhook(prepared);
    if (!hook.configured) {
      sendJson(res, 503, { ok: false, posted: false, configured: false, error: hook.error }, req);
      return true;
    }
    if (!hook.posted) {
      sendJson(res, 502, { ok: false, posted: false, configured: true, error: hook.error || 'Cheat webhook failed.' }, req);
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      posted: true,
      filename: hook.filename,
      bytes: hook.bytes,
      contentType: hook.contentType,
    }, req);
    return true;
  }

  if (method === 'POST' && pathname === '/autoref/room-switch') {
    if (!adminAuthorized(req)) {
      sendJson(res, 401, { error: 'Auto Ref agent token required.' }, req);
      return true;
    }
    let body;
    try { body = await readBody(req); }
    catch (err) { sendJson(res, err.status || 400, { error: err.message }, req); return true; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { error: 'Send a room switch object from AutoRef.' }, req);
      return true;
    }
    try {
      const result = await autorefRules.notifyRoomSwitch(body);
      const status = result.ok ? 200 : (result.newCode ? 502 : 400);
      sendJson(res, status, result, req);
    } catch (err) {
      console.error('[switch] Room switch notification failed:', err && err.message ? err.message : err);
      sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'Could not notify players.' }, req);
    }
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
      : (process.env.DISCORD_REDIRECT_URI || 'https://mmmleague.org/');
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
    const record = upsertPlayer(user);
    try { await syncDiscordTeam(record); } catch (err) { console.warn('[player] Could not sync Discord team role:', err && err.message ? err.message : err); }
    // Discord OAuth already proves account ownership, so issue the player
    // session directly instead of sending a second verification code by DM.
    // Sessions have no expiry and are saved beside the stats file so closing
    // the browser or restarting/redeploying the helper keeps players signed in.
    const createdAt = new Date().toISOString();
    const profile = sessionProfileFromRecord(record);
    const sessionToken = createPersistentToken(String(user.id), profile, createdAt);
    sessions.set(sessionToken, {
      userId: String(user.id),
      createdAt,
      expiresAt: 0,
      profile,
    });
    const saved = saveSessions();
    sendJson(res, 200, {
      userId: String(user.id),
      token: sessionToken,
      expiresIn: 0,
      persistent: true,
      ...(saved ? {} : { warning: 'Session saved in memory only; set PLAYER_SESSIONS_FILE on a persistent volume.' }),
    }, req);
    return true;
  }

  if (method === 'POST' && pathname === '/auth/logout') {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (token) {
      revokedTokens.add(tokenHash(token));
      sessions.delete(token);
      saveSessions();
    }
    sendJson(res, 200, { ok: true }, req);
    return true;
  }

  if (method === 'POST' && pathname === '/auth/verify') {
    sendJson(res, 410, { error: 'Discord sign-in no longer needs a verification code. Sign in again to continue.' }, req);
    return true;
  }

  if (method === 'GET' && pathname === '/player/me') {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) { sendJson(res, 401, { error: 'Sign in required.' }, req); return true; }
    let session = sessions.get(token);
    if (!session) {
      // Self-heal: a valid signed token still identifies the player even if
      // the session store was wiped or the service restarted without it.
      const recovered = revokedTokens.has(tokenHash(token)) ? null : verifyPersistentToken(token);
      if (recovered) {
        session = recovered;
        sessions.set(token, session);
        saveSessions();
      }
    }
    if (!session) {
      sendJson(res, 401, { error: 'Sign in required.' }, req);
      return true;
    }
    if (session.expiresAt && session.expiresAt < Date.now()) {
      sessions.delete(token);
      saveSessions();
      sendJson(res, 401, { error: 'Sign in required.' }, req);
      return true;
    }
    let record = players.get(session.userId);
    if (!record) {
      // Recover the player record from the saved session profile if the stats
      // file was reset; the login itself must still survive.
      const profile = session.profile || {};
      record = blankPlayer(session.userId);
      record.name = profile.name || record.name;
      record.username = profile.username || record.username;
      record.avatar = profile.avatar || record.avatar;
      record.banner = profile.banner || record.banner;
      mergeLeagueHistory(record);
      record.updatedAt = new Date().toISOString();
      players.set(record.id, record);
      saveStats();
    }
    try { await syncDiscordTeam(record); } catch (err) { console.warn('[player] Could not sync Discord team role:', err && err.message ? err.message : err); }
    sendJson(res, 200, privatePlayer(record), req);
    return true;
  }

  if (method === 'GET' && pathname === '/privacy') {
    sendJson(res, 200, {
      service: 'MMM Auto Ref Helper',
      collection: [
        'Discord user ID, username, display name, avatar and banner for sign-in',
        'Verified match statistics submitted by MMM referees and the Auto Ref',
      ],
      use: 'Only to authenticate players, display verified league statistics and operate the MMM player portal.',
      retention: 'Player session tokens stay on the server and in the browser until you sign out; they do not expire on their own.',
      contact: 'Open a ticket in the official MMM Discord: https://discord.gg/mmml',
    }, req);
    return true;
  }

  return false;
}

module.exports = {
  handleSiteApi,
  _test: {
    blankPlayer,
    applyRecord,
    applyMatchPlayer,
    mergeLeagueHistory,
    teamRolesForMember,
    syncDiscordTeam,
    looksLikeTeamRole,
    playerNameKeys,
    buildMatchCandidates,
    resolveMatchPlayer,
    normalizeKey,
    buildRankingContext,
    publicPlayer,
    privatePlayer,
    hasPublishedData,
    sessions: {
      get filePath() { return sessionsFilePath(); },
      createToken(userId, profile, createdAt) { return createPersistentToken(userId, profile, createdAt); },
      verifyToken(token) { return verifyPersistentToken(token); },
      clear() { sessions.clear(); revokedTokens.clear(); },
      set(token, userId, profile) {
        sessions.set(String(token), {
          userId: String(userId),
          createdAt: new Date().toISOString(),
          expiresAt: 0,
          profile: profile || { name: '', username: '', avatar: '', banner: '' },
        });
      },
      seed(token, userId, profile) {
        sessions.set(String(token), {
          userId: String(userId),
          createdAt: new Date().toISOString(),
          expiresAt: 0,
          profile: profile || { name: '', username: '', avatar: '', banner: '' },
        });
        return saveSessions();
      },
      has(token) { return sessions.has(String(token)); },
      reload() { loadSessions(); },
    },
  },
};
