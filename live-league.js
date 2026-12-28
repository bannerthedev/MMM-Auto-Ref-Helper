// Live league state shared by the website API, /autoref league and match reports.
//
// data/league.json is the Season X snapshot. On top of it this module merges:
//   - Discord team roles from the guild's Team Roles section,
//   - teams used in /autoref code (so newly created Discord teams appear live),
//   - records and results from completed AutoRef matches.
//
// Team stats are stored next to the player-stats file (data/team-stats.json by
// default, or TEAM_STATS_FILE) so a persistent volume covers both files.

const fs = require('fs');
const path = require('path');
const league = require('./league');
const autorefRules = require('./autoref-rules');
const announcementSync = require('./announcement-sync');
const bracketSync = require('./bracket-sync');

function statsFile() {
  if (process.env.TEAM_STATS_FILE && process.env.TEAM_STATS_FILE.trim()) {
    return process.env.TEAM_STATS_FILE.trim();
  }
  const playerStats = (process.env.PLAYER_STATS_FILE || path.join(__dirname, 'data', 'player-stats.json')).trim();
  return path.join(path.dirname(playerStats), 'team-stats.json');
}

function blankState() {
  return {
    updatedAt: '',
    teams: {},
    registeredTeams: [],
    appliedMatches: [],
    matchLog: [],
    season: null,
    applications: null,
    bracketLink: null,
    bracketData: null,
  };
}

function normalizeState(raw) {
  const state = blankState();
  if (!raw || typeof raw !== 'object') return state;
  if (raw.updatedAt) state.updatedAt = String(raw.updatedAt);
  if (raw.teams && typeof raw.teams === 'object' && !Array.isArray(raw.teams)) {
    for (const [key, value] of Object.entries(raw.teams)) {
      if (!value || typeof value !== 'object') continue;
      const delta = {
        name: String(value.name || key).trim(),
        wins: Math.max(0, Math.trunc(Number(value.wins) || 0)),
        losses: Math.max(0, Math.trunc(Number(value.losses) || 0)),
        diff: Math.trunc(Number(value.diff) || 0),
        roundsFor: Math.max(0, Math.trunc(Number(value.roundsFor) || 0)),
        roundsAgainst: Math.max(0, Math.trunc(Number(value.roundsAgainst) || 0)),
        matches: Math.max(0, Math.trunc(Number(value.matches) || 0)),
      };
      state.teams[String(key)] = delta;
    }
  }
  if (Array.isArray(raw.registeredTeams)) {
    for (const entry of raw.registeredTeams) {
      const name = String(entry && entry.name ? entry.name : entry || '').trim();
      if (!name) continue;
      state.registeredTeams.push({
        name,
        firstSeen: String((entry && entry.firstSeen) || ''),
        lastSeen: String((entry && entry.lastSeen) || ''),
      });
    }
  }
  if (Array.isArray(raw.appliedMatches)) {
    state.appliedMatches = raw.appliedMatches.map(String).filter(Boolean).slice(-300);
  }
  if (Array.isArray(raw.matchLog)) {
    state.matchLog = raw.matchLog.filter((entry) => entry && typeof entry === 'object').slice(-50);
  }
  const season = announcementSync.normalizeSeasonOverride(raw.season);
  if (season) state.season = season;
  const applications = announcementSync.normalizeApplications(raw.applications);
  if (applications) state.applications = applications;
  const bracketLink = bracketSync.normalizeBracketLink(raw.bracketLink);
  if (bracketLink) state.bracketLink = bracketLink;
  const bracketData = bracketSync.normalizeBracketData(raw.bracketData);
  if (bracketData) state.bracketData = bracketData;
  return state;
}

let state = blankState();
let loaded = false;

function ensureLoaded() {
  if (loaded) return state;
  loaded = true;
  try {
    const file = statsFile();
    if (!fs.existsSync(file)) return state;
    state = normalizeState(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (err) {
    console.warn('[team-stats] Could not read team stats file:', err.message);
  }
  return state;
}

function saveTeamStats() {
  try {
    const file = statsFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    state.updatedAt = new Date().toISOString();
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    console.warn('[team-stats] Could not save team stats file:', err.message);
    return false;
  }
}

function cleanTeamName(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function teamKey(name) {
  return league.normalizeTeamKey(name);
}

function ensureDelta(store, key, name) {
  if (!store.teams[key] || typeof store.teams[key] !== 'object') {
    store.teams[key] = {
      name,
      wins: 0,
      losses: 0,
      diff: 0,
      roundsFor: 0,
      roundsAgainst: 0,
      matches: 0,
    };
  } else if (!store.teams[key].name) {
    store.teams[key].name = name;
  }
  return store.teams[key];
}

function scoreNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

/**
 * Pure state update for one completed match report. Returns a summary, or
 * { duplicate: true } if this matchId was already applied to team records.
 */
function applyMatchToState(store, report, matchId, now = new Date().toISOString()) {
  if (!store || !report || typeof report !== 'object') return null;
  const id = String(matchId || report.matchId || '').trim();
  if (!id) return null;
  if (Array.isArray(store.appliedMatches) && store.appliedMatches.includes(id)) {
    return { duplicate: true, matchId: id };
  }

  const name1 = cleanTeamName(report.team1);
  const name2 = cleanTeamName(report.team2);
  const key1 = teamKey(name1);
  const key2 = teamKey(name2);
  if (!name1 || !name2 || !key1 || !key2 || key1 === key2) {
    return { skipped: true, matchId: id, reason: 'missing or duplicate teams' };
  }

  const score1 = scoreNumber(report.team1Score);
  const score2 = scoreNumber(report.team2Score);
  const rawWinner = cleanTeamName(report.winnerTeam);
  const winnerKey = teamKey(rawWinner);
  let winnerKeyName = '';
  if (winnerKey && (winnerKey === key1 || winnerKey === key2)) {
    winnerKeyName = winnerKey;
  } else if (score1 != null && score2 != null && score1 !== score2) {
    winnerKeyName = score1 > score2 ? key1 : key2;
  }

  const t1 = ensureDelta(store, key1, name1);
  const t2 = ensureDelta(store, key2, name2);
  t1.matches += 1;
  t2.matches += 1;
  if (winnerKeyName === key1) {
    t1.wins += 1;
    t2.losses += 1;
  } else if (winnerKeyName === key2) {
    t2.wins += 1;
    t1.losses += 1;
  }
  if (score1 != null && score2 != null) {
    t1.diff += score1 - score2;
    t1.roundsFor += score1;
    t1.roundsAgainst += score2;
    t2.diff += score2 - score1;
    t2.roundsFor += score2;
    t2.roundsAgainst += score1;
  }

  const winnerTeam = winnerKeyName === key1 ? name1 : winnerKeyName === key2 ? name2 : rawWinner;
  const summary = {
    matchId: id,
    team1: name1,
    team2: name2,
    team1Score: score1 == null ? 0 : score1,
    team2Score: score2 == null ? 0 : score2,
    winnerTeam,
    matchType: autorefRules.normalizeMatchType(report.matchType),
    roundsPlayed: Math.max(0, Math.trunc(Number(report.roundsPlayed) || 0)),
    endedAt: report.endedAt ? String(report.endedAt) : '',
    receivedAt: now,
  };
  store.appliedMatches.push(id);
  if (store.appliedMatches.length > 300) store.appliedMatches = store.appliedMatches.slice(-300);
  store.matchLog.push(summary);
  if (store.matchLog.length > 50) store.matchLog = store.matchLog.slice(-50);
  store.updatedAt = now;
  return { applied: true, ...summary };
}

function recordMatchTeams(report, matchId, now) {
  ensureLoaded();
  const result = applyMatchToState(state, report, matchId, now);
  if (result && result.applied) {
    const saved = saveTeamStats();
    return { ...result, saved };
  }
  return result;
}

/** Pure state update for a Sova season announcement. */
function applySeasonUpdateToState(store, update, now = new Date().toISOString()) {
  if (!store || typeof store !== 'object') return { applied: false, reason: 'missing state' };
  const parsed = announcementSync.normalizeSeasonOverride(update);
  if (!parsed) return { applied: false, reason: 'invalid season update' };
  const sourceId = parsed.sourceMessageId;
  if (sourceId && store.season && store.season.sourceMessageId === sourceId) {
    return { applied: false, duplicate: true, season: store.season };
  }
  const current = store.season ? Number(store.season.seasonNumber) || 0 : 0;
  if (current && parsed.seasonNumber <= current) {
    return { applied: false, unchanged: true, season: store.season };
  }
  const next = { ...parsed, updatedAt: parsed.updatedAt || now };
  store.season = next;
  return { applied: true, season: next };
}

/** Pure state update for a Sova team-applications announcement. */
function applyApplicationUpdateToState(store, update, now = new Date().toISOString()) {
  if (!store || typeof store !== 'object') return { applied: false, reason: 'missing state' };
  const parsed = announcementSync.normalizeApplications(update);
  if (!parsed) return { applied: false, reason: 'invalid applications update' };
  const sourceId = parsed.sourceMessageId;
  if (sourceId && store.applications && store.applications.sourceMessageId === sourceId) {
    return { applied: false, duplicate: true, applications: store.applications };
  }
  const previous = store.applications ? store.applications.status : '';
  const next = { ...parsed, updatedAt: parsed.updatedAt || now };
  store.applications = next;
  return { applied: true, changed: previous !== next.status, applications: next };
}

function applySeasonUpdate(update, now) {
  ensureLoaded();
  const result = applySeasonUpdateToState(state, update, now);
  if (result.applied) {
    const saved = saveTeamStats();
    return { ...result, saved };
  }
  return result;
}

function applyApplicationUpdate(update, now) {
  ensureLoaded();
  const result = applyApplicationUpdateToState(state, update, now);
  if (result.applied) {
    const saved = saveTeamStats();
    return { ...result, saved };
  }
  return result;
}

/** Pure state update for the latest bracket URL from #game-schedules. */
function applyBracketLinkToState(store, update, now = new Date().toISOString()) {
  if (!store || typeof store !== 'object') return { applied: false, reason: 'missing state' };
  const parsed = bracketSync.normalizeBracketLink(update);
  if (!parsed) return { applied: false, reason: 'invalid bracket link' };
  const previous = bracketSync.normalizeBracketLink(store.bracketLink);
  if (previous && previous.url === parsed.url && parsed.messageId && previous.messageId === parsed.messageId) {
    return { applied: false, duplicate: true, bracketLink: previous };
  }
  const next = { ...parsed, updatedAt: parsed.updatedAt || now };
  const urlChanged = !previous || !bracketSync.sameBracketUrl(previous.url, next.url);
  store.bracketLink = next;
  if (urlChanged) store.bracketData = null;
  return {
    applied: true,
    changed: !previous || previous.url !== next.url,
    bracketLink: next,
  };
}

function applyBracketLink(update, now) {
  ensureLoaded();
  const result = applyBracketLinkToState(state, update, now);
  if (result.applied) {
    const saved = saveTeamStats();
    return { ...result, saved };
  }
  return result;
}

/** Pure state update for the parsed Bracket HQ page behind the linked URL. */
function applyBracketDataToState(store, url, data, now = new Date().toISOString()) {
  if (!store || typeof store !== 'object') return { applied: false, reason: 'missing state' };
  const targetUrl = bracketSync.cleanUrl(url) || (data && bracketSync.cleanUrl(data.url));
  const parsed = bracketSync.normalizeBracketData(data);
  if (!targetUrl || !parsed) return { applied: false, reason: 'invalid bracket data' };
  const next = { ...parsed, url: targetUrl, fetchedAt: parsed.fetchedAt || now, updatedAt: now };
  const previous = bracketSync.normalizeBracketData(store.bracketData);
  const comparable = (value) => JSON.stringify({ ...value, fetchedAt: '', updatedAt: '' });
  if (previous && bracketSync.sameBracketUrl(previous.url, next.url) && comparable(previous) === comparable(next)) {
    return { applied: false, duplicate: true, bracketData: previous };
  }
  store.bracketData = next;
  return {
    applied: true,
    changed: !previous || !bracketSync.sameBracketUrl(previous.url, next.url) || comparable(previous) !== comparable(next),
    bracketData: next,
  };
}

function applyBracketData(url, data, now) {
  ensureLoaded();
  const result = applyBracketDataToState(state, url, data, now);
  if (result.applied) {
    const saved = saveTeamStats();
    return { ...result, saved };
  }
  return result;
}

function registerTeam(rawName) {
  ensureLoaded();
  const name = cleanTeamName(rawName);
  if (!name) return false;
  const key = teamKey(name);
  if (!key) return false;
  const now = new Date().toISOString();
  const existing = state.registeredTeams.find((entry) => teamKey(entry.name) === key);
  if (existing) {
    existing.lastSeen = now;
    if (!existing.name) existing.name = name;
  } else {
    state.registeredTeams.push({ name, firstSeen: now, lastSeen: now });
    if (state.registeredTeams.length > 200) state.registeredTeams = state.registeredTeams.slice(-200);
    saveTeamStats();
  }
  return true;
}

async function getLiveLeague(forceRoles = false) {
  ensureLoaded();
  const raw = league.load();
  if (!raw) return null;
  let roles = [];
  try {
    roles = await autorefRules.fetchGuildRolesCached(forceRoles);
  } catch (err) {
    roles = [];
  }
  const roleTeams = autorefRules.listTeamRoles(roles, raw);
  return league.buildLive(raw, {
    roleTeams,
    teamStats: state,
    now: new Date().toISOString(),
  });
}

function getTeamStats() {
  ensureLoaded();
  return state;
}

function teamStatsFile() {
  return statsFile();
}

module.exports = {
  statsFile,
  teamStatsFile,
  normalizeState,
  applyMatchToState,
  applySeasonUpdateToState,
  applyApplicationUpdateToState,
  applyBracketLinkToState,
  applyBracketDataToState,
  applySeasonUpdate,
  applyApplicationUpdate,
  applyBracketLink,
  applyBracketData,
  recordMatchTeams,
  registerTeam,
  getLiveLeague,
  getTeamStats,
  saveTeamStats,
};
