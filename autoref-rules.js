// Auto Ref roster / ban rules, room-switch notifications and match result webhooks.
//
// The plugin asks the local agent for /autoref/rules?team1=...&team2=...; the agent
// forwards that to the cloud bot, which builds a tiny tab-separated document from
// Discord team roles and the ban list. The plugin matches in-game nicknames against
// that document. When AutoRef has to move a match to a new room code it posts to
// /autoref/room-switch, and this module DMs the matched players (never the removed
// player) and posts the new code in the scrim channel.
//
// Match reports call postMatchWebhook() once the score is complete.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const league = require('./league');
const bracketPoints = require('./bracket-points');

const DISCORD_API = 'https://discord.com/api/v10';
const GUILD_CACHE_MS = 2 * 60 * 1000;
const GUILD_ERROR_CACHE_MS = 15 * 1000;
const CHANNEL_CACHE_MS = 5 * 60 * 1000;
const DEFAULT_SCRIM_CHANNEL_ID = '1535885558113501194';

const STAFF_ROLE_NAMES = new Set([
  'mmm overseer', 'community manager', 'board of directors', 'administrator',
  'moderator', 'trial moderator', 'mmm developer', 'mmm manager', 'staff',
  'head caster', 'caster', 'head commentator', 'commentator',
  'head referee', 'senior referee', 'referee', 'event host',
  'head checker', 'checker', 'team executive', 'scrim referee',
]);

const BAN_REASONS = [
  'Cheating',
  'PSAing',
  'Exploiting',
  'Glitching',
  'Ban Evasion',
  'Toxicity',
  'Harassment',
  'Other',
];

const WEBHOOK_URL_RE = /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+(?:\?.*)?$/i;
const CHEAT_WEBHOOK_CONTENT = '@admin Do you guys think this is cheating?';
const CHEAT_CLIP_MAX_BYTES = 8 * 1024 * 1024;
const CHEAT_CONTENT_TYPES = { 'video/mp4': 'mp4' };

let guildCache = { at: 0, data: null, error: '' };
let rolesCache = { at: 0, attemptedAt: 0, roles: [], error: '' };
let channelCache = { at: 0, id: '' };
let bansState = null;
let settingsState = null;

function envValue(name) {
  return String(process.env[name] || '').trim().replace(/^['"]|['"]$/g, '').trim();
}

function getGuildId() {
  return envValue('GUILD_ID');
}

function getDiscordToken() {
  return envValue('DISCORD_TOKEN').replace(/^Bot\s+/i, '').trim();
}

function bansFilePath() {
  return envValue('AUTOREF_BANS_FILE') || path.join(__dirname, 'data', 'autoref-bans.json');
}

function settingsFilePath() {
  return envValue('AUTOREF_SETTINGS_FILE') || path.join(__dirname, 'data', 'autoref-settings.json');
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, filePath);
}

// ---------------------------------------------------------------- persistence

function loadBans() {
  if (bansState) return bansState;
  try {
    const filePath = bansFilePath();
    if (!fs.existsSync(filePath)) {
      bansState = [];
      return bansState;
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (Array.isArray(raw)) bansState = raw.filter((entry) => entry && typeof entry === 'object');
    else if (raw && Array.isArray(raw.bans)) bansState = raw.bans.filter((entry) => entry && typeof entry === 'object');
    else if (raw && typeof raw === 'object') bansState = Object.values(raw).filter((entry) => entry && typeof entry === 'object');
    else bansState = [];
  } catch (err) {
    console.warn('[rules] Could not read ban file:', err.message);
    bansState = [];
  }
  return bansState;
}

function saveBans() {
  try {
    writeJsonAtomic(bansFilePath(), { updatedAt: new Date().toISOString(), bans: loadBans() });
    return true;
  } catch (err) {
    console.warn('[rules] Could not save ban file:', err.message);
    return false;
  }
}

function loadSettings() {
  if (settingsState) return settingsState;
  try {
    const filePath = settingsFilePath();
    if (!fs.existsSync(filePath)) {
      settingsState = {};
      return settingsState;
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    settingsState = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (err) {
    console.warn('[rules] Could not read settings file:', err.message);
    settingsState = {};
  }
  return settingsState;
}

function saveSettings() {
  try {
    writeJsonAtomic(settingsFilePath(), loadSettings());
    return true;
  } catch (err) {
    console.warn('[rules] Could not save settings file:', err.message);
    return false;
  }
}

function getWebhookUrl() {
  const saved = String(loadSettings().webhookUrl || '').trim();
  return saved || envValue('MATCH_WEBHOOK_URL');
}

function getWebhookSource() {
  if (String(loadSettings().webhookUrl || '').trim()) return 'saved';
  if (envValue('MATCH_WEBHOOK_URL')) return 'env';
  return 'none';
}

function setWebhookUrl(url) {
  const settings = loadSettings();
  settings.webhookUrl = String(url || '').trim();
  return saveSettings();
}

function clearWebhookUrl() {
  return setWebhookUrl('');
}

function isValidWebhookUrl(url) {
  return typeof url === 'string' && WEBHOOK_URL_RE.test(url.trim());
}

function maskWebhookUrl(url) {
  const text = String(url || '').trim();
  if (!text) return 'not set';
  const match = /\/webhooks\/(\d+)\/[\w-]+/i.exec(text);
  return match ? `https://discord.com/api/webhooks/${match[1]}/***` : 'configured';
}

function describeWebhook() {
  const url = getWebhookUrl();
  return {
    configured: Boolean(url),
    valid: url ? isValidWebhookUrl(url) : false,
    source: getWebhookSource(),
    masked: url ? maskWebhookUrl(url) : 'not set',
  };
}

function hasMatchWebhook() {
  return Boolean(getWebhookUrl());
}

// ---------------------------------------------------------------- normalization / member helpers

/** Same shape as the plugin's NameMatcher.Normalize: letters and digits only, case-folded. */
function normalizeKey(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Identity key forms for a name. Besides the normalised full key, a mixed
 * letters+numbers name (normally a Discord username such as "banner1234")
 * also matches its letters-only form ("banner"). Gorilla Tag names cannot use
 * many Discord display names (for example "[クリスマス]バナー"), so players
 * drop the numbers or keep only the Latin letters in-game.
 */
function keyForms(value) {
  const key = normalizeKey(value);
  if (!key) return [];
  const forms = [key];
  if (/[\p{L}]/u.test(key) && /[\p{N}]/u.test(key)) {
    const letters = key.replace(/[\p{N}]+/gu, '');
    if (letters.length >= 2 && letters !== key) forms.push(letters);
  }
  return forms;
}

function cleanText(value, maxLength = 80) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function memberAliases(member) {
  if (!member) return [];
  const values = [
    member.username,
    member.globalName,
    member.global_name,
    member.nick,
    member.displayName,
  ];
  const out = [];
  const seen = new Set();
  for (const value of values) {
    const text = cleanText(value, 80);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function memberKeys(member) {
  const keys = [];
  for (const alias of memberAliases(member)) {
    for (const form of keyForms(alias)) {
      if (!keys.includes(form)) keys.push(form);
    }
  }
  return keys;
}

function uniqueStrings(values) {
  return Array.from(new Set(values.filter(Boolean)));
}

function editDistanceAtMost(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return false;
  let previous = new Array(b.length + 1);
  let current = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) previous[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    let rowMin = current[0];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      current[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > limit) return false;
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[b.length] <= limit;
}

function findLeagueTeam(teamName, leagueData) {
  const data = leagueData || league.load();
  if (!data || !teamName) return null;
  const key = normalizeKey(teamName);
  const rawLower = String(teamName || '').trim().toLowerCase();
  const teams = Array.isArray(data.teams) ? data.teams : [];
  for (const team of teams) {
    if (!team) continue;
    const name = String(team.name || '').trim();
    const tag = String(team.tag || team.abbr || '').trim();
    if (normalizeKey(name) === key || rawLower === name.toLowerCase()) return { name, tag };
    if (tag && (rawLower === tag.toLowerCase() || normalizeKey(tag) === key)) return { name, tag };
  }
  return null;
}

function findTeamRole(roles, teamName, leagueData) {
  const list = Array.isArray(roles) ? roles : [];
  const requested = cleanText(teamName, 80);
  if (!requested || !list.length) return null;
  const known = findLeagueTeam(requested, leagueData);
  const keys = new Set([normalizeKey(requested)]);
  if (known) {
    keys.add(normalizeKey(known.name));
    if (known.tag) keys.add(normalizeKey(known.tag));
  }
  keys.delete('');

  for (const role of list) {
    if (!role || role.managed) continue;
    const roleKey = normalizeKey(role.name);
    if (roleKey && keys.has(roleKey)) return role;
  }

  // Tolerate a role name with an emoji or prefix around the exact team name.
  let best = null;
  let bestLength = Infinity;
  for (const role of list) {
    if (!role || role.managed) continue;
    const roleKey = normalizeKey(role.name);
    if (!roleKey || roleKey.length < 4) continue;
    for (const key of keys) {
      if (key.length < 4) continue;
      if (roleKey.includes(key) || key.includes(roleKey)) {
        if (roleKey.length < bestLength) {
          best = role;
          bestLength = roleKey.length;
        }
      }
    }
  }
  return best;
}

const GENERIC_TEAM_ROLE_KEYS = new Set([
  'teamexecutive', 'captain', 'cocaptain', 'teamplayer',
]);

function sectionKey(role) {
  return String((role && role.name) || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Active Discord team roles that should be synced to the website and /autoref league.
 * The guild groups team roles between the "Team Roles" and "Misc Roles" separator
 * roles. Generic membership roles (Team Player, Captain, Co Captain, Team-Executive)
 * and separator roles are excluded. An exact match for an active league team counts
 * even if the role was moved elsewhere. Retired identities are not re-added.
 */
function listTeamRoles(roles, leagueData) {
  const data = leagueData || league.load();
  const list = (Array.isArray(roles) ? roles : []).filter((role) => role && !role.managed);
  const activeKeys = new Set(((data && data.teams) || [])
    .map((team) => normalizeKey(team && team.name)).filter(Boolean));
  const retiredKeys = new Set(((data && data.retired) || [])
    .map((team) => normalizeKey(team && team.name)).filter(Boolean));

  let teamMarker = null;
  let miscMarker = null;
  for (const role of list) {
    const key = sectionKey(role);
    if (!teamMarker && key.includes('teamroles')) teamMarker = role;
    if (!miscMarker && key.includes('miscroles')) miscMarker = role;
  }

  const out = [];
  for (const role of list) {
    const name = String(role.name || '').trim();
    if (!name || name === '@everyone') continue;
    const key = normalizeKey(name);
    if (!key || GENERIC_TEAM_ROLE_KEYS.has(key)) continue;
    if (/teamroles|miscroles/.test(key)) continue;
    const position = Number(role.position) || 0;
    const inTeamSection = Boolean(teamMarker)
      && position < (Number(teamMarker.position) || 0)
      && (!miscMarker || position > (Number(miscMarker.position) || 0));
    if (!inTeamSection && !activeKeys.has(key)) continue;
    if (!inTeamSection && retiredKeys.has(key) && !activeKeys.has(key)) continue;
    out.push({ id: String(role.id || ''), name, position });
  }
  out.sort((a, b) => b.position - a.position || a.name.localeCompare(b.name));
  return out;
}

/**
 * Exact team-role check used by /autoref code for teams that are not in the static
 * league list yet (for example a freshly created Discord team role). Managed roles
 * and @everyone never count as teams, and matching is exact after normalisation so
 * test names cannot fuzzy-match unrelated roles.
 */
function hasExactTeamRole(roles, teamName) {
  const key = normalizeKey(teamName);
  if (!key) return false;
  for (const role of Array.isArray(roles) ? roles : []) {
    if (!role || role.managed) continue;
    if (String(role.name || '').trim() === '@everyone') continue;
    if (normalizeKey(role.name) === key) return true;
  }
  return false;
}

function roleMemberKeySet(role, members) {
  const keys = new Set();
  if (!role) return keys;
  for (const member of members || []) {
    if (!member || !Array.isArray(member.roles) || !member.roles.includes(role.id)) continue;
    for (const key of memberKeys(member)) keys.add(key);
  }
  return keys;
}

function bannedKeysFromStore(bans, members) {
  const keys = new Set();
  const memberById = new Map();
  for (const member of members || []) {
    if (member && member.id) memberById.set(String(member.id), member);
  }
  for (const ban of bans || []) {
    if (!ban || typeof ban !== 'object') continue;
    const current = ban.id ? memberById.get(String(ban.id)) : null;
    if (current) for (const key of memberKeys(current)) keys.add(key);
    for (const key of memberKeys(ban)) keys.add(key);
    if (Array.isArray(ban.aliases)) {
      for (const alias of ban.aliases) {
        for (const form of keyForms(alias)) keys.add(form);
      }
    }
    if (Array.isArray(ban.keys)) {
      for (const key of ban.keys) {
        for (const form of keyForms(key)) keys.add(form);
      }
    }
  }
  return keys;
}

function staffRoleIds(roles) {
  const ids = new Set();
  for (const role of roles || []) {
    if (!role || role.managed) continue;
    const name = String(role.name || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (STAFF_ROLE_NAMES.has(name)) ids.add(role.id);
  }
  return ids;
}

function staffKeysFromRoles(roles, members) {
  const keys = new Set();
  const ids = staffRoleIds(roles);
  if (!ids.size) return keys;
  for (const member of members || []) {
    if (!member || member.bot || !Array.isArray(member.roles)) continue;
    if (!member.roles.some((id) => ids.has(id))) continue;
    for (const key of memberKeys(member)) keys.add(key);
  }
  return keys;
}

function buildRulesDocument(options = {}) {
  const {
    team1 = '',
    team2 = '',
    caster = false,
    roles = [],
    members = [],
    bans = [],
    leagueData = null,
  } = options;
  const data = leagueData || league.load();
  const canonical1 = (findLeagueTeam(team1, data) || { name: cleanText(team1) }).name || cleanText(team1);
  const canonical2 = (findLeagueTeam(team2, data) || { name: cleanText(team2) }).name || cleanText(team2);
  const role1 = findTeamRole(roles, team1, data);
  const role2 = findTeamRole(roles, team2, data);
  const roster1 = Array.from(roleMemberKeySet(role1, members)).sort();
  const roster2 = Array.from(roleMemberKeySet(role2, members)).sort();
  const banned = Array.from(bannedKeysFromStore(bans, members)).sort();
  const staff = caster ? Array.from(staffKeysFromRoles(roles, members)).sort() : [];

  const safe = (value) => cleanText(value, 120).replace(/[\t\r\n]+/g, ' ');
  const lines = [];
  lines.push(`TEAM\t1\t${safe(canonical1)}`);
  lines.push(`TEAM\t2\t${safe(canonical2)}`);
  for (const key of roster1) lines.push(`ROSTER\t1\t${safe(key)}`);
  for (const key of roster2) lines.push(`ROSTER\t2\t${safe(key)}`);
  for (const key of banned) lines.push(`BANNED\t${safe(key)}`);
  for (const key of staff) lines.push(`STAFF\t${safe(key)}`);
  lines.push('END');
  return {
    text: lines.join('\n') + '\n',
    team1: canonical1,
    team2: canonical2,
    role1Missing: !role1,
    role2Missing: !role2,
    roster1Count: roster1.length,
    roster2Count: roster2.length,
    bannedCount: banned.length,
    staffCount: staff.length,
  };
}

// ---------------------------------------------------------------- Discord REST helpers

async function discordRest(method, apiPath, body, timeoutMs = 10000) {
  const token = getDiscordToken();
  if (!token) throw Object.assign(new Error('DISCORD_TOKEN is not configured'), { status: 503 });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { Authorization: `Bot ${token}` };
    if (body !== undefined && body !== null) headers['Content-Type'] = 'application/json';
    const response = await fetch(DISCORD_API + apiPath, {
      method,
      headers,
      body: body === undefined || body === null ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    if (!response.ok) {
      const err = new Error((data && (data.message || data.error)) || `Discord API error ${response.status}`);
      err.status = response.status;
      if (response.status === 429 && data && data.retry_after) err.retryAfterMs = data.retry_after * 1000;
      throw err;
    }
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('Discord request timed out');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function discordRestRetry(method, apiPath, body, timeoutMs = 10000) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await discordRest(method, apiPath, body, timeoutMs);
    } catch (err) {
      lastError = err;
      if (err && err.status === 429) {
        const wait = Math.min(5000, Math.max(250, Number(err.retryAfterMs) || 1000));
        await new Promise((resolve) => setTimeout(resolve, wait));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

async function loadGuildSnapshot(force = false) {
  const now = Date.now();
  if (!force && guildCache.data) {
    const maxAge = guildCache.data.ok ? GUILD_CACHE_MS : GUILD_ERROR_CACHE_MS;
    if (now - guildCache.at < maxAge) return guildCache.data;
  }
  const guildId = getGuildId();
  const token = getDiscordToken();
  if (!guildId || !token) {
    const failed = { ok: false, error: 'GUILD_ID or DISCORD_TOKEN is not configured', roles: [], members: [], at: now };
    guildCache = { at: now, data: failed, error: failed.error };
    return failed;
  }
  try {
    const roles = await discordRest('GET', `/guilds/${guildId}/roles`);
    const members = [];
    let after = '';
    for (let page = 0; page < 10; page += 1) {
      const apiPath = `/guilds/${guildId}/members?limit=1000${after ? `&after=${encodeURIComponent(after)}` : ''}`;
      const batch = await discordRest('GET', apiPath);
      if (!Array.isArray(batch) || !batch.length) break;
      for (const raw of batch) {
        const user = raw && raw.user;
        const id = String((user && user.id) || '');
        if (!/^\d{5,25}$/.test(id)) continue;
        members.push({
          id,
          username: String(user.username || ''),
          globalName: String(user.global_name || user.globalName || ''),
          avatar: String(user.avatar || ''),
          nick: String(raw.nick || ''),
          roles: Array.isArray(raw.roles) ? raw.roles.map(String) : [],
          bot: Boolean(user.bot),
        });
      }
      if (batch.length < 1000) break;
      const lastId = batch[batch.length - 1] && batch[batch.length - 1].user && batch[batch.length - 1].user.id;
      if (!lastId || String(lastId) === after) break;
      after = String(lastId);
    }
    const data = {
      ok: true,
      error: '',
      roles: Array.isArray(roles) ? roles : [],
      members,
      at: Date.now(),
    };
    guildCache = { at: data.at, data, error: '' };
    return data;
  } catch (err) {
    const message = (err && err.message) || String(err);
    console.warn('[rules] Could not load Discord guild roles/members:', message);
    const failed = { ok: false, error: message, roles: [], members: [], at: Date.now() };
    guildCache = { at: failed.at, data: failed, error: message };
    return failed;
  }
}

async function fetchFreshGuildRoles() {
  const guildId = getGuildId();
  const token = getDiscordToken();
  if (!guildId || !token) return null;
  try {
    const roles = await discordRest('GET', `/guilds/${guildId}/roles`, undefined, 5000);
    if (!Array.isArray(roles)) return null;
    rolesCache = { at: Date.now(), attemptedAt: Date.now(), roles, error: '' };
    const cachedRoles = guildCache.data && guildCache.data.ok ? guildCache.data.roles : null;
    if (Array.isArray(cachedRoles)) {
      const cachedIds = new Set(cachedRoles.map((role) => String((role && role.id) || '')));
      const freshIds = new Set(roles.map((role) => String((role && role.id) || '')));
      if (cachedIds.size !== freshIds.size || [...freshIds].some((id) => !cachedIds.has(id))) {
        // A team role was added/removed: drop the cached member roles too so the
        // plugin's next /autoref/rules request rebuilds rosters from fresh data.
        guildCache = { at: 0, data: null, error: '' };
      }
    }
    return roles;
  } catch (err) {
    console.warn('[rules] Could not load fresh Discord roles:', (err && err.message) || String(err));
    return null;
  }
}

/**
 * Cached guild role list for public league/team sync. This fetches only roles
 * (not the full member list) and keeps the last successful list if Discord fails.
 */
async function fetchGuildRolesCached(force = false) {
  const now = Date.now();
  if (!force && rolesCache.at && now - rolesCache.at < GUILD_CACHE_MS) return rolesCache.roles;
  if (!force && rolesCache.error && now - rolesCache.attemptedAt < GUILD_ERROR_CACHE_MS) {
    return rolesCache.roles || [];
  }
  const guildId = getGuildId();
  const token = getDiscordToken();
  if (!guildId || !token) return rolesCache.roles || [];
  rolesCache = { ...rolesCache, attemptedAt: now };
  try {
    const roles = await discordRest('GET', `/guilds/${guildId}/roles`, undefined, 5000);
    if (!Array.isArray(roles)) return rolesCache.roles || [];
    rolesCache = { at: Date.now(), attemptedAt: Date.now(), roles, error: '' };
    return roles;
  } catch (err) {
    rolesCache = { ...rolesCache, error: (err && err.message) || String(err) };
    return rolesCache.roles || [];
  }
}

async function getRulesDocument(query = {}) {
  const snapshot = await loadGuildSnapshot();
  const result = buildRulesDocument({
    team1: query.team1 || '',
    team2: query.team2 || '',
    caster: query.caster === true || query.caster === '1' || query.caster === 'true',
    roles: snapshot.roles,
    members: snapshot.members,
    bans: loadBans(),
    leagueData: league.load(),
  });
  if (!snapshot.ok) {
    console.warn('[rules] Building rules without Discord roles (bans still active):', snapshot.error);
  }
  if (result.role1Missing || result.role2Missing) {
    console.log(`[rules] Team role missing: ${result.role1Missing ? result.team1 : '-'} / ${result.role2Missing ? result.team2 : '-'}`);
  }
  return result.text;
}

// ---------------------------------------------------------------- resolving names to members / bans

function findMemberCandidates(query, members, limit = 8) {
  const raw = String(query || '').trim();
  const q = normalizeKey(raw);
  if (!raw || !q) return [];
  const list = Array.isArray(members) ? members : [];
  const scores = new Map();

  if (/^\d{5,25}$/.test(raw)) {
    for (const member of list) {
      if (member && String(member.id) === raw) {
        return [{ member, score: 1000 }];
      }
    }
  }

  const consider = (member, score) => {
    if (!member || !member.id) return;
    const id = String(member.id);
    const existing = scores.get(id);
    if (!existing || score > existing.score) scores.set(id, { member, score });
  };

  for (const member of list) {
    if (!member || !member.id) continue;
    const aliases = memberKeys(member);
    for (const alias of aliases) {
      if (!alias) continue;
      if (alias === q) {
        consider(member, 600 + Math.min(alias.length, 50));
      } else if (q.length >= 3 && alias.length >= 3) {
        if (alias.includes(q) || q.includes(alias)) {
          consider(member, 350 - Math.min(100, Math.abs(alias.length - q.length)));
        } else if (Math.min(alias.length, q.length) >= 5) {
          const limitDist = Math.max(alias.length, q.length) >= 9 ? 2 : 1;
          if (editDistanceAtMost(alias, q, limitDist)) {
            consider(member, 150 - Math.min(80, Math.abs(alias.length - q.length) * 5));
          }
        }
      }
    }
  }

  return Array.from(scores.values())
    .sort((a, b) => b.score - a.score
      || String(a.member.username || '').localeCompare(String(b.member.username || '')))
    .slice(0, limit);
}

function pickBestCandidate(candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  if (candidates.length === 1) return candidates[0].member;
  const first = candidates[0];
  const second = candidates[1];
  if (first.score >= 500 && first.score > second.score) return first.member;
  return null;
}

function banAliasKeys(ban, members) {
  const keys = new Set();
  const current = ban && ban.id
    ? (members || []).find((member) => member && String(member.id) === String(ban.id))
    : null;
  if (current) for (const key of memberKeys(current)) keys.add(key);
  for (const key of memberKeys(ban)) keys.add(key);
  for (const alias of Array.isArray(ban && ban.aliases) ? ban.aliases : []) {
    for (const form of keyForms(alias)) keys.add(form);
  }
  for (const key of Array.isArray(ban && ban.keys) ? ban.keys : []) {
    for (const form of keyForms(key)) keys.add(form);
  }
  return keys;
}

function findBanCandidates(query, bans, members, limit = 8) {
  const raw = String(query || '').trim();
  const q = normalizeKey(raw);
  if (!raw || !q) return [];
  const scores = [];

  for (const ban of bans || []) {
    if (!ban || typeof ban !== 'object') continue;
    if (/^\d{5,25}$/.test(raw) && String(ban.id) === raw) {
      scores.push({ ban, score: 1000 });
      continue;
    }
    const keys = banAliasKeys(ban, members);
    let best = 0;
    for (const alias of keys) {
      if (alias === q) best = Math.max(best, 600 + Math.min(alias.length, 50));
      else if (q.length >= 3 && alias.length >= 3) {
        if (alias.includes(q) || q.includes(alias)) best = Math.max(best, 350 - Math.min(100, Math.abs(alias.length - q.length)));
        else if (Math.min(alias.length, q.length) >= 5) {
          const limitDist = Math.max(alias.length, q.length) >= 9 ? 2 : 1;
          if (editDistanceAtMost(alias, q, limitDist)) best = Math.max(best, 150);
        }
      }
    }
    if (best > 0) scores.push({ ban, score: best });
  }
  return scores.sort((a, b) => b.score - a.score).slice(0, limit);
}

function addBan({ member, reason, note, bannedBy }) {
  const bans = loadBans();
  const aliases = memberAliases(member);
  const keys = memberKeys(member);
  const record = {
    id: String(member.id),
    username: String(member.username || ''),
    globalName: String(member.globalName || member.global_name || ''),
    nick: String(member.nick || ''),
    aliases,
    keys,
    reason: cleanText(reason, 60) || 'Other',
    note: cleanText(note, 200),
    bannedBy: String(bannedBy || ''),
    bannedAt: new Date().toISOString(),
  };
  const next = bans.filter((ban) => !ban || String(ban.id) !== record.id);
  next.push(record);
  bansState = next;
  const saved = saveBans();
  return { ban: record, saved };
}

function removeBan(id) {
  const bans = loadBans();
  const next = bans.filter((ban) => !ban || String(ban.id) !== String(id));
  const removed = next.length !== bans.length;
  bansState = next;
  if (removed) saveBans();
  return removed;
}

function listBans() {
  return loadBans().slice();
}

// ---------------------------------------------------------------- room switch notifications

function stripTeamTagKeys(name, teams) {
  const full = normalizeKey(name);
  const variants = [];
  const add = (value) => {
    for (const form of keyForms(value)) {
      if (form && !variants.includes(form)) variants.push(form);
    }
  };
  add(full);
  for (const team of teams || []) {
    const teamKey = normalizeKey(team);
    if (!teamKey || full.length <= teamKey.length) continue;
    if (full.startsWith(teamKey)) add(full.slice(teamKey.length));
    if (full.endsWith(teamKey)) add(full.slice(0, full.length - teamKey.length));
  }
  return variants;
}

function resolveRoomMember(name, members, teams) {
  const variants = stripTeamTagKeys(name, teams);
  if (!variants.length) return null;
  const scored = [];
  for (const member of members || []) {
    if (!member || !member.id || member.bot) continue;
    const keys = memberKeys(member);
    let best = 0;
    for (const variant of variants) {
      for (const alias of keys) {
        if (!alias) continue;
        if (variant === alias) {
          best = Math.max(best, 600 + Math.min(variant.length, 50));
        } else if (variant.length >= 4 && alias.length >= 4 &&
                   (alias.includes(variant) || variant.includes(alias))) {
          best = Math.max(best, 350 - Math.min(100, Math.abs(alias.length - variant.length)));
        }
      }
    }
    if (best > 0) scored.push({ member, score: best });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => b.score - a.score);
  if (scored.length === 1) return scored[0].member;
  if (scored[0].score > scored[1].score && scored[0].score >= 350) return scored[0].member;
  return null;
}

function reasonLabel(reason) {
  return reason === 'banned' ? 'is banned from MMM' : 'is not on either team roster';
}

function buildRoomSwitchMessages(body, safeNewCode) {
  const oldCode = cleanText(body.oldCode, 32) || 'old code';
  const flagged = cleanText(body.flagged, 80) || 'a player';
  const team1 = cleanText(body.team1, 60) || 'Team 1';
  const team2 = cleanText(body.team2, 60) || 'Team 2';
  const matchType = normalizeMatchType(body.matchType);
  const label = reasonLabel(body.reason);
  const dm = `**MMM Auto Ref:** the room code changed from \`${oldCode}\` to **\`${safeNewCode}\`** ` +
    `because **${flagged}** ${label}. Please join the new code.`;
  const channel = `**Room code changed**\n` +
    `Old code: \`${oldCode}\`\n` +
    `New code: **\`${safeNewCode}\`**\n` +
    `**${team1} vs ${team2}** — ${matchType} Match\n` +
    `**${flagged}** ${label} and was asked to leave. Please join the new code.`;
  return { dm, channel };
}

async function resolveScrimChannelId() {
  const configured = envValue('SCRIM_CHANNEL_ID') || String(loadSettings().scrimChannelId || '').trim();
  if (configured) return configured;
  const now = Date.now();
  if (channelCache.id && now - channelCache.at < CHANNEL_CACHE_MS) return channelCache.id;
  const guildId = getGuildId();
  if (guildId && getDiscordToken()) {
    try {
      const channels = await discordRest('GET', `/guilds/${guildId}/channels`);
      if (Array.isArray(channels)) {
        const scrim = channels.find((channel) => channel && channel.type === 0 &&
          String(channel.name || '').toLowerCase() === 'scrims') ||
          channels.find((channel) => channel && channel.type === 0 &&
            String(channel.name || '').toLowerCase().includes('scrim'));
        if (scrim && scrim.id) {
          channelCache = { at: now, id: String(scrim.id) };
          return channelCache.id;
        }
      }
    } catch (err) {
      console.warn('[switch] Could not look up the scrim channel:', (err && err.message) || err);
    }
  }
  channelCache = { at: now, id: DEFAULT_SCRIM_CHANNEL_ID };
  return channelCache.id;
}

async function sendDirectMessage(userId, content) {
  const dmChannel = await discordRestRetry('POST', '/users/@me/channels', { recipient_id: String(userId) }, 10000);
  const channelId = dmChannel && dmChannel.id;
  if (!channelId) throw new Error('Discord did not return a DM channel');
  await discordRestRetry('POST', `/channels/${channelId}/messages`, {
    content,
    allowed_mentions: { parse: [] },
  }, 10000);
}

async function notifyRoomSwitch(body, options = {}) {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Room switch body must be a JSON object.' };
  }
  const newCode = cleanText(body.newCode, 32).toUpperCase();
  if (!/^MMM[A-Z0-9]{2,12}$/.test(newCode)) {
    return { ok: false, error: 'newCode must be a generated MMM room code.' };
  }
  const snapshot = options.snapshot || await loadGuildSnapshot();
  const members = snapshot.members || [];
  const names = Array.isArray(body.players) ? body.players : [];
  const teams = [body.team1, body.team2];
  const flagged = cleanText(body.flagged, 80);
  const flaggedKey = normalizeKey(flagged);
  const flaggedMember = flagged ? resolveRoomMember(flagged, members, teams) : null;
  const flaggedId = flaggedMember ? String(flaggedMember.id) : '';
  const bans = loadBans();
  const bannedIds = new Set(bans.map((ban) => ban && ban.id ? String(ban.id) : '').filter(Boolean));
  const bannedKeys = bannedKeysFromStore(bans, members);

  const { dm, channel } = buildRoomSwitchMessages(body, newCode);
  const dmTargets = new Map();
  const skippedNames = [];
  for (const rawName of names) {
    const name = cleanText(rawName, 80);
    if (!name) continue;
    const key = normalizeKey(name);
    if (!key || (flaggedKey && key === flaggedKey)) continue;
    const member = resolveRoomMember(name, members, teams);
    if (!member) {
      skippedNames.push(name);
      continue;
    }
    if (flaggedId && String(member.id) === flaggedId) continue;
    if (bannedIds.has(String(member.id))) continue;
    if (flaggedKey && memberKeys(member).includes(flaggedKey)) continue;
    if (memberKeys(member).some((alias) => bannedKeys.has(alias))) continue;
    dmTargets.set(String(member.id), member);
  }

  const sendDm = options.sendDirectMessage || sendDirectMessage;
  const results = await Promise.allSettled(
    Array.from(dmTargets.values()).map((member) => sendDm(member.id, dm)),
  );
  let dmSent = 0;
  let dmFailed = 0;
  const dmErrors = [];
  for (let i = 0; i < results.length; i += 1) {
    const result = results[i];
    if (result.status === 'fulfilled') {
      dmSent += 1;
      continue;
    }
    dmFailed += 1;
    const member = Array.from(dmTargets.values())[i];
    const message = (result.reason && result.reason.message) || String(result.reason);
    dmErrors.push(`@${member && member.username ? member.username : '?'}: ${message}`);
  }

  let channelPosted = false;
  let channelError = '';
  let channelId = '';
  try {
    channelId = options.channelId || await resolveScrimChannelId();
    if (!channelId) throw new Error('No scrim channel configured');
    if (options.postChannel) {
      await options.postChannel(channelId, channel);
    } else {
      await discordRestRetry('POST', `/channels/${channelId}/messages`, {
        content: channel,
        allowed_mentions: { parse: [] },
      }, 10000);
    }
    channelPosted = true;
  } catch (err) {
    channelError = (err && err.message) || String(err);
  }

  console.log(`[switch] ${newCode}: DMs sent ${dmSent}, failed ${dmFailed}, skipped ${skippedNames.length}; ` +
    `scrim channel ${channelPosted ? 'posted' : `failed (${channelError})`}.`);
  if (skippedNames.length) {
    console.log(`[switch] No unique Discord member match for: ${skippedNames.join(', ')}`);
  }
  if (dmErrors.length) console.log(`[switch] DM errors: ${dmErrors.slice(0, 5).join('; ')}`);

  return {
    ok: channelPosted || dmSent > 0,
    newCode,
    dmSent,
    dmFailed,
    dmSkipped: skippedNames.length,
    dmTargets: dmTargets.size,
    channelPosted,
    ...(channelError ? { channelError } : {}),
    ...(dmErrors.length ? { dmErrors } : {}),
  };
}

// ---------------------------------------------------------------- match result webhook

function normalizeMatchType(value) {
  const text = String(value || '').trim();
  return text.toLowerCase() === 'bracket' ? 'Bracket' : 'Seeding';
}

function formatMatchWebhook(report = {}) {
  const matchType = normalizeMatchType(report.matchType || report.type);
  const team1 = cleanText(report.team1, 80) || 'Team 1';
  const team2 = cleanText(report.team2, 80) || 'Team 2';
  const score1 = Number.isFinite(Number(report.team1Score)) ? Math.max(0, Math.trunc(Number(report.team1Score))) : 0;
  const score2 = Number.isFinite(Number(report.team2Score)) ? Math.max(0, Math.trunc(Number(report.team2Score))) : 0;
  let winner = cleanText(report.winnerTeam, 80);
  if (!winner) winner = score1 >= score2 ? team1 : team2;
  return `**${matchType} Match**\n**${team1} vs ${team2}**\n${score1}-${score2}\n||${winner} wins!||`;
}

function buildWebhookPayload(report) {
  return {
    content: formatMatchWebhook(report),
    allowed_mentions: { parse: [] },
  };
}

async function postMatchWebhook(report, overrideUrl) {
  const url = String(overrideUrl || getWebhookUrl() || '').trim();
  if (!url) {
    return { configured: false, posted: false, error: 'No match webhook is configured.' };
  }
  if (!isValidWebhookUrl(url)) {
    return { configured: true, posted: false, error: 'The configured match webhook URL is invalid.' };
  }
  const payload = buildWebhookPayload(report);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!response.ok) {
      const text = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`webhook HTTP ${response.status}${text ? `: ${text}` : ''}`);
    }
    console.log(`[webhook] Posted match result ${report && report.matchId ? report.matchId : ''}: ${payload.content.replace(/\n/g, ' | ')}`);
    return { configured: true, posted: true, content: payload.content };
  } catch (err) {
    clearTimeout(timer);
    const message = err && err.name === 'AbortError' ? 'webhook request timed out' : ((err && err.message) || String(err));
    console.warn('[webhook] Could not post match result:', message);
    return { configured: true, posted: false, error: message };
  }
}

// ---------------------------------------------------------------- bracket points posting

function getBracketPointsChannelId() {
  const saved = String(loadSettings().bracketPointsChannelId || '').trim();
  const id = saved || envValue('BRACKET_POINTS_CHANNEL_ID');
  return /^\d{5,25}$/.test(id) ? id : '';
}

function hasBracketPointsTarget() {
  return Boolean(getBracketPointsChannelId() || getWebhookUrl());
}

async function postBracketPointsWebhook(url, content) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`webhook HTTP ${response.status}${text ? `: ${text}` : ''}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Posts the formatted group tables after a match report. Uses the Discord bot
 * in BRACKET_POINTS_CHANNEL_ID when configured, otherwise follows the match
 * result webhook so both messages land in the same channel.
 */
async function postBracketPointsText(text) {
  const content = String(text || '').trim();
  if (!content) return { configured: false, posted: false, error: 'No bracket points to post.' };
  const channelId = getBracketPointsChannelId();
  const webhookUrl = getWebhookUrl();
  const canUseChannel = Boolean(channelId && getDiscordToken());
  if (!canUseChannel && !webhookUrl) {
    return {
      configured: Boolean(channelId || webhookUrl),
      posted: false,
      error: 'No Discord channel or match webhook is available for bracket points.',
    };
  }
  const chunks = bracketPoints.splitDiscordContent(content);
  try {
    for (const chunk of chunks) {
      if (canUseChannel) {
        await discordRestRetry('POST', `/channels/${channelId}/messages`, {
          content: chunk,
          allowed_mentions: { parse: [] },
        });
      } else {
        await postBracketPointsWebhook(webhookUrl, chunk);
      }
    }
    console.log(`[bracket-points] Posted group table (${chunks.length} message${chunks.length === 1 ? '' : 's'}).`);
    return { configured: true, posted: true, target: canUseChannel ? 'channel' : 'webhook', messages: chunks.length };
  } catch (err) {
    const message = err && err.name === 'AbortError'
      ? 'bracket points request timed out'
      : ((err && err.message) || String(err));
    console.warn('[bracket-points] Could not post group table:', message);
    return { configured: true, posted: false, error: message };
  }
}

// ---------------------------------------------------------------- cheating clip webhook

function getCheatWebhookUrl() {
  return envValue('CHEAT_WEBHOOK_URL');
}

function describeCheatWebhook() {
  const url = getCheatWebhookUrl();
  return {
    configured: Boolean(url),
    valid: url ? isValidWebhookUrl(url) : false,
    source: url ? 'env' : 'none',
    masked: url ? maskWebhookUrl(url) : 'not set',
  };
}

function hasCheatWebhook() {
  return Boolean(getCheatWebhookUrl());
}

function clipError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function clipSlug(value, maxLength = 24) {
  const slug = String(value || '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength);
  return slug || 'clip';
}

function sanitizeClipMetadata(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const reasons = Array.isArray(src.reasons)
    ? src.reasons.map((reason) => cleanText(reason, 40)).filter(Boolean).slice(0, 8)
    : [];
  if (!reasons.length) reasons.push('cheating');
  const num = (value, fallback, max) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : fallback;
  };
  return {
    player: cleanText(src.player, 80) || 'Unknown Player',
    reasons,
    detail: cleanText(src.detail, 300),
    team1: cleanText(src.team1, 80),
    team2: cleanText(src.team2, 80),
    roomCode: cleanText(src.roomCode, 40),
    recordedAt: cleanText(src.recordedAt, 40),
    durationSeconds: num(src.durationSeconds, 0, 120),
    fps: Math.round(num(src.fps, 0, 60)),
    width: Math.round(num(src.width, 0, 1920)),
    height: Math.round(num(src.height, 0, 1080)),
    frameFormat: cleanText(src.frameFormat, 20),
    encoder: cleanText(src.encoder, 20),
  };
}

function deriveClipFilename(metadata, ext) {
  const reason = clipSlug(metadata && metadata.reasons ? metadata.reasons[0] : 'cheating', 24);
  const player = clipSlug(metadata ? metadata.player : 'player', 24);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `cheat-${reason}-${player}-${stamp}.${ext}`;
}

function isSafeClipFilename(filename, ext) {
  const text = String(filename || '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(text)) return false;
  if (text.includes('..')) return false;
  return text.toLowerCase().endsWith(`.${ext}`);
}

function decodeClipBase64(value) {
  if (typeof value !== 'string' || !value.trim())
    throw clipError('Missing cheat clip data.');
  const text = value.trim();
  if (text.length > Math.ceil(CHEAT_CLIP_MAX_BYTES / 3) * 4 + 8)
    throw clipError('Cheat clip is too large.', 413);
  if ((text.length % 4) !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text))
    throw clipError('Cheat clip is not valid base64.');
  const buffer = Buffer.from(text, 'base64');
  if (!buffer.length)
    throw clipError('Cheat clip is empty.');
  if (buffer.length > CHEAT_CLIP_MAX_BYTES)
    throw clipError('Cheat clip is too large.', 413);
  return buffer;
}

/** Validates an agent cheat-clip upload and returns the decoded binary + safe metadata. */
function prepareCheatClipPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw clipError('Send a cheat clip object.');
  const contentType = cleanText(body.contentType, 40).toLowerCase();
  const ext = CHEAT_CONTENT_TYPES[contentType];
  if (!ext)
    throw clipError('Unsupported cheat clip type. Use video/mp4.');
  const clipBuffer = decodeClipBase64(body.clipBase64);
  const metadata = sanitizeClipMetadata(body.metadata);
  const requested = String(body.filename || '').trim();
  const filename = isSafeClipFilename(requested, ext)
    ? requested
    : deriveClipFilename(metadata, ext);
  return { clipBuffer, filename, contentType, metadata };
}

function buildCheatWebhookPayload({ filename }) {
  return {
    content: CHEAT_WEBHOOK_CONTENT,
    allowed_mentions: { parse: [] },
    attachments: [{ id: 0, filename }],
  };
}

/** Builds the multipart/form-data request Discord webhooks expect for one file + payload_json. */
function buildCheatWebhookMultipart({ filename, contentType, clipBuffer, boundary }) {
  const ext = CHEAT_CONTENT_TYPES[contentType];
  if (!ext) throw clipError('Unsupported cheating clip content type.');
  if (!isSafeClipFilename(filename, ext)) throw clipError('Invalid cheating clip filename.');
  if (!Buffer.isBuffer(clipBuffer) || !clipBuffer.length) throw clipError('Missing cheating clip data.');
  if (clipBuffer.length > CHEAT_CLIP_MAX_BYTES) throw clipError('Cheating clip is too large.', 413);

  const chosenBoundary = boundary || `----AutoRef${crypto.randomBytes(12).toString('hex')}`;
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(chosenBoundary))
    throw clipError('Invalid multipart boundary.');

  const payloadJson = JSON.stringify(buildCheatWebhookPayload({ filename }));
  const header = Buffer.from(
    `--${chosenBoundary}\r\n` +
    'Content-Disposition: form-data; name="payload_json"\r\n' +
    'Content-Type: application/json; charset=utf-8\r\n\r\n' +
    payloadJson + '\r\n' +
    `--${chosenBoundary}\r\n` +
    `Content-Disposition: form-data; name="files[0]"; filename="${filename}"\r\n` +
    `Content-Type: ${contentType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${chosenBoundary}--\r\n`, 'utf8');
  return {
    body: Buffer.concat([header, clipBuffer, tail]),
    contentType: `multipart/form-data; boundary=${chosenBoundary}`,
    boundary: chosenBoundary,
    payloadJson,
  };
}

async function postCheatWebhook(prepared, overrideUrl) {
  const url = String(overrideUrl || getCheatWebhookUrl() || '').trim();
  if (!url) {
    return { configured: false, posted: false, error: 'No cheating webhook is configured (set CHEAT_WEBHOOK_URL).' };
  }
  if (!isValidWebhookUrl(url)) {
    return { configured: true, posted: false, error: 'The configured cheating webhook URL is invalid.' };
  }

  let multipart;
  try {
    multipart = buildCheatWebhookMultipart(prepared);
  } catch (err) {
    return {
      configured: true,
      posted: false,
      error: (err && err.message) || 'Invalid cheating clip payload.',
      filename: prepared && prepared.filename,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': multipart.contentType },
      body: multipart.body,
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!response.ok) {
      const text = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`webhook HTTP ${response.status}${text ? `: ${text}` : ''}`);
    }
    console.log(`[cheat] Posted cheating clip ${prepared.filename} ` +
      `(${prepared.clipBuffer.length} bytes): ${CHEAT_WEBHOOK_CONTENT}`);
    return {
      configured: true,
      posted: true,
      filename: prepared.filename,
      bytes: prepared.clipBuffer.length,
      contentType: prepared.contentType,
      content: CHEAT_WEBHOOK_CONTENT,
    };
  } catch (err) {
    clearTimeout(timer);
    const message = err && err.name === 'AbortError'
      ? 'cheat webhook request timed out'
      : ((err && err.message) || String(err));
    console.warn('[cheat] Could not post cheating clip:', message);
    return {
      configured: true,
      posted: false,
      filename: prepared && prepared.filename,
      error: message,
    };
  }
}

module.exports = {
  BAN_REASONS,
  CHEAT_WEBHOOK_CONTENT,
  normalizeKey,
  keyForms,
  normalizeMatchType,
  memberAliases,
  memberKeys,
  findTeamRole,
  listTeamRoles,
  hasExactTeamRole,
  buildRulesDocument,
  getRulesDocument,
  fetchFreshGuildRoles,
  fetchGuildRolesCached,
  loadGuildSnapshot,
  findMemberCandidates,
  pickBestCandidate,
  findBanCandidates,
  addBan,
  removeBan,
  listBans,
  resolveRoomMember,
  buildRoomSwitchMessages,
  notifyRoomSwitch,
  isValidWebhookUrl,
  maskWebhookUrl,
  getWebhookUrl,
  setWebhookUrl,
  clearWebhookUrl,
  describeWebhook,
  hasMatchWebhook,
  formatMatchWebhook,
  buildWebhookPayload,
  postMatchWebhook,
  getBracketPointsChannelId,
  hasBracketPointsTarget,
  postBracketPointsText,
  getCheatWebhookUrl,
  describeCheatWebhook,
  hasCheatWebhook,
  sanitizeClipMetadata,
  prepareCheatClipPayload,
  buildCheatWebhookPayload,
  buildCheatWebhookMultipart,
  postCheatWebhook,
};
