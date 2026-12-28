// MMM league data for the Auto Ref Helper.
// Reads data/league.json (teams, current season, standings, bracket, champions)
// and builds the Discord embeds used by /autoref league.

const fs = require('fs');
const path = require('path');
const announcementSync = require('./announcement-sync');
const bracketSync = require('./bracket-sync');
const bracketPoints = require('./bracket-points');
const rankings = require('./rankings');

const LEAGUE_FILE = path.join(__dirname, 'data', 'league.json');
const MAX_TEAM_FIELD = 1024;
const MAX_STANDINGS_ROWS = 14;
const MAX_BRACKET_LINES = 12;

let cache = { mtimeMs: 0, data: null };

function load() {
  try {
    const stats = fs.statSync(LEAGUE_FILE);
    if (!cache.data || stats.mtimeMs !== cache.mtimeMs) {
      cache = { mtimeMs: stats.mtimeMs, data: JSON.parse(fs.readFileSync(LEAGUE_FILE, 'utf8')) };
    }
    return cache.data;
  } catch (err) {
    return null;
  }
}

function seasonSummary(source) {
  const league = source || load();
  if (!league) return null;
  const teams = Array.isArray(league.teams) ? league.teams : [];
  return {
    season: league.season,
    seasonNumber: league.seasonNumber,
    seasonRoman: league.seasonRoman,
    format: league.format,
    matchTarget: league.matchTarget,
    timeCapSeconds: league.timeCapSeconds,
    timeCap: league.timeCap,
    applications: announcementSync.normalizeApplications(league.applications)
      || { status: 'open', updatedAt: '', announcedBy: '', sourceMessageId: '' },
    bracketUrl: league.bracketUrl || (league.bracket && league.bracket.url) || '',
    bracketLink: league.bracketLink || null,
    bracketData: league.bracketData || null,
    teamCount: teams.length || league.teamCount,
    retiredTeamCount: league.retiredTeamCount,
    updatedAt: league.updatedAt,
  };
}

function teamNames(source) {
  const league = source || load();
  return league && Array.isArray(league.teams) ? league.teams.map((team) => team.name) : [];
}

function hasTeam(name, source) {
  const needle = String(name || '').trim().toUpperCase();
  return teamNames(source).some((team) => team.toUpperCase() === needle);
}

function normalizeTeamKey(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function monogramFor(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (words.length > 1) return words.slice(0, 3).map((word) => word[0]).join('').toUpperCase();
  return String(name || '').replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || 'MM';
}

function latestIso(values) {
  let best = '';
  let bestTime = -Infinity;
  for (const value of values) {
    if (!value) continue;
    const time = Date.parse(value);
    if (Number.isFinite(time) && time > bestTime) {
      bestTime = time;
      best = new Date(time).toISOString();
    }
  }
  return best;
}

function scoreRecord(team) {
  if (!team) return { wins: 0, losses: 0 };
  let wins = Number(team.wins);
  let losses = Number(team.losses);
  if (!Number.isFinite(wins) || !Number.isFinite(losses)) {
    const match = /^(\d+)\s*-\s*(\d+)$/.exec(String(team.record || '').trim());
    wins = match ? Number(match[1]) : 0;
    losses = match ? Number(match[2]) : 0;
  }
  return { wins: Math.max(0, Math.trunc(wins)), losses: Math.max(0, Math.trunc(losses)) };
}

/**
 * Merge the Season X snapshot in data/league.json with live data:
 *   - Discord team roles (the "Team Roles" role section plus active league names),
 *   - team names registered by /autoref code,
 *   - match results and records submitted by the Auto Ref,
 *   - match reports that mention a team that isn't in the snapshot yet.
 * Pure function: the caller supplies roleTeams and the persisted team-stats state.
 */
function buildLive(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const stats = options.teamStats && typeof options.teamStats === 'object' ? options.teamStats : {};
  const deltas = stats.teams && typeof stats.teams === 'object' ? stats.teams : {};
  const registered = Array.isArray(stats.registeredTeams) ? stats.registeredTeams : [];
  const roleTeams = Array.isArray(options.roleTeams) ? options.roleTeams : [];
  const retired = Array.isArray(raw.retired) ? raw.retired : [];
  const retiredKeys = new Set();
  for (const entry of retired) {
    const key = normalizeTeamKey(entry && entry.name);
    if (key) retiredKeys.add(key);
  }

  const byKey = new Map();
  const added = [];
  const teams = [];
  const usedDeltas = new Set();

  function pushTeam(entry, source) {
    const base = entry && typeof entry === 'object' ? entry : {};
    const name = String(base.name || '').trim();
    const key = normalizeTeamKey(name);
    if (!name || !key) return null;
    if (byKey.has(key)) {
      const existing = byKey.get(key);
      if (source === 'discord' && base.discordRoleId && !existing.discordRoleId) existing.discordRoleId = base.discordRoleId;
      if (source) existing.source = existing.source || source;
      return existing;
    }
    const delta = deltas[key] && typeof deltas[key] === 'object' ? deltas[key] : {};
    if (deltas[key]) usedDeltas.add(key);
    const baseScore = scoreRecord(base);
    const addWins = Math.max(0, Math.trunc(Number(delta.wins) || 0));
    const addLosses = Math.max(0, Math.trunc(Number(delta.losses) || 0));
    const wins = baseScore.wins + addWins;
    const losses = baseScore.losses + addLosses;
    const played = wins + losses;
    const winPct = played ? Math.round((wins / played) * 10000) / 10000 : 0;
    const diff = Math.round(Number(base.diff) || 0) + Math.round(Number(delta.diff) || 0);
    const status = wins > losses ? 'winning' : wins < losses ? 'losing' : 'even';
    const team = {
      ...base,
      name,
      record: `${wins}-${losses}`,
      wins,
      losses,
      played,
      winPct,
      diff,
      status,
      seed: teams.length,
      monogram: base.monogram || monogramFor(name),
    };
    if (source) team.source = source;
    if (delta.roundsFor != null || delta.roundsAgainst != null) {
      team.roundsFor = Math.max(0, Number(base.roundsFor) || 0) + Math.max(0, Number(delta.roundsFor) || 0);
      team.roundsAgainst = Math.max(0, Number(base.roundsAgainst) || 0) + Math.max(0, Number(delta.roundsAgainst) || 0);
    }
    if (delta.matches) team.liveMatches = Number(delta.matches) || 0;
    byKey.set(key, team);
    teams.push(team);
    if (source && (source === 'discord' || source === 'autoref' || source === 'match')) {
      added.push({ name, source });
    }
    return team;
  }

  for (const team of Array.isArray(raw.teams) ? raw.teams : []) pushTeam(team, '');
  for (const role of roleTeams) {
    const name = String(role && role.name || '').trim();
    const key = normalizeTeamKey(name);
    if (!key || retiredKeys.has(key)) continue;
    pushTeam({ name, discordRoleId: role.id ? String(role.id) : undefined }, 'discord');
  }
  for (const entry of registered) {
    const name = String(entry && entry.name ? entry.name : entry || '').trim();
    const key = normalizeTeamKey(name);
    if (!key || retiredKeys.has(key)) continue;
    pushTeam({ name }, 'autoref');
  }
  for (const [key, delta] of Object.entries(deltas)) {
    if (usedDeltas.has(key) || retiredKeys.has(key)) continue;
    pushTeam({ name: (delta && delta.name) || key }, 'match');
  }

  const standings = teams
    .slice()
    .sort((a, b) => b.diff - a.diff || b.winPct - a.winPct || a.name.localeCompare(b.name))
    .map((team, index) => ({
      rank: index + 1,
      name: team.name,
      record: team.record,
      wins: team.wins,
      losses: team.losses,
      played: team.played,
      winPct: team.winPct,
      diff: team.diff,
      status: team.status,
    }));

  // Team ratings and ranks are derived from the live records and championship
  // history above. Attach them to both team rows and standings rows so every
  // public league endpoint exposes the same transparent ranking fields.
  const teamRankings = rankings.rankTeams(teams, standings, raw.champions, retired);
  for (const team of teams) {
    const ranked = teamRankings.byKey.get(normalizeTeamKey(team.name));
    if (!ranked) continue;
    team.championships = ranked.championships;
    team.championshipSeasons = ranked.championshipSeasons;
    team.rating = ranked.rating;
    team.ratingRank = ranked.ratingRank;
    team.globalRank = ranked.globalRank;
    team.seasonRank = ranked.seasonRank;
  }
  for (const row of standings) {
    const ranked = teamRankings.byKey.get(normalizeTeamKey(row.name));
    if (!ranked) continue;
    row.championships = ranked.championships;
    row.rating = ranked.rating;
    row.ratingRank = ranked.ratingRank;
    row.globalRank = ranked.globalRank;
    row.seasonRank = row.rank;
  }

  const updatedAt = latestIso([raw.updatedAt, stats.updatedAt, options.updatedAt]);
  const seasonOverride = announcementSync.normalizeSeasonOverride(stats.season);
  const applications = announcementSync.normalizeApplications(stats.applications)
    || { status: 'open', updatedAt: '', announcedBy: '', sourceMessageId: '' };
  const bracketLink = bracketSync.normalizeBracketLink(stats.bracketLink);
  const rawBracketData = bracketSync.normalizeBracketData(stats.bracketData);
  const bracketData = rawBracketData && bracketLink && bracketSync.sameBracketUrl(rawBracketData.url, bracketLink.url)
    ? rawBracketData
    : null;
  const bracket = bracketLink && raw.bracket && typeof raw.bracket === 'object'
    ? { ...raw.bracket, url: bracketLink.url, link: bracketLink, ...(bracketData ? { data: bracketData } : {}) }
    : raw.bracket;
  const discordTeams = roleTeams
    .map((role) => ({ id: role && role.id ? String(role.id) : '', name: String(role && role.name || '').trim() }))
    .filter((role) => role.name);
  // Bracket points (group stage) stay empty until real teams are assigned in
  // data/league.json, so existing views are unchanged in the meantime.
  const groups = bracketPoints.buildGroups(raw.groups, teams);
  const live = {
    syncedAt: options.now || new Date().toISOString(),
    updatedAt,
    discordTeams,
    addedTeams: added,
    matchCount: Object.values(deltas).reduce((sum, delta) => sum + Math.max(0, Number(delta && delta.matches) || 0), 0),
    recentMatches: Array.isArray(stats.matchLog) ? stats.matchLog.slice(-12) : [],
  };

  return {
    ...raw,
    ...(seasonOverride ? {
      season: seasonOverride.season,
      seasonNumber: seasonOverride.seasonNumber,
      seasonRoman: seasonOverride.seasonRoman,
    } : {}),
    applications,
    bracketUrl: bracketLink ? bracketLink.url : '',
    bracketLink: bracketLink || null,
    bracketData,
    bracket,
    updatedAt: updatedAt || new Date().toISOString(),
    teams,
    standings,
    groups,
    bracketPointsFormula: 'WIN % = Wins / Matches Played x 100',
    teamRankings: teamRankings.list.map((row) => ({
      name: row.name,
      globalRank: row.globalRank,
      rating: row.rating,
      ratingRank: row.ratingRank,
      championships: row.championships,
      championshipSeasons: row.championshipSeasons,
      seasonRank: row.seasonRank,
    })),
    teamRankingFormula: rankings.FORMULAS.teamRating,
    teamCount: teams.length,
    retired,
    retiredTeamCount: retired.length || raw.retiredTeamCount,
    live,
  };
}

function trimToLimit(lines, limit, label) {
  const out = lines.join('\n');
  if (out.length <= limit) return out;
  const notice = `\n… +${label} truncated — see /public/league`;
  return out.slice(0, limit - notice.length) + notice;
}

function standingsLines(league) {
  return league.standings.map((row) => {
    const rank = String(row.rank).padStart(2, ' ');
    const diff = row.diff > 0 ? `+${row.diff}` : String(row.diff);
    const pct = `${Math.round(row.winPct * 100)}%`;
    return `\`${rank}\` **${row.name}** · ${row.record} · ${pct} · ${diff}`;
  });
}

function bracketLines(league) {
  const bracket = league.bracket;
  if (!bracket) return ['No bracket published yet.'];
  const lines = [];
  const rounds = bracket.rounds || {};
  for (const round of [...(rounds.winners || []), ...(rounds.losers || []), ...(rounds.finals || [])]) {
    lines.push(`**${round}**`);
  }
  const matches = bracket.matches || {};
  const all = [...(matches.winners || []), ...(matches.losers || []), ...(matches.finals || [])];
  for (const match of all) {
    const home = match.home || 'TBD';
    const away = match.away || 'TBD';
    const score = match.homeScore != null && match.awayScore != null
      ? `${match.homeScore}–${match.awayScore}`
      : (match.status || 'pending');
    lines.push(`• ${match.round}: ${home} vs ${away} — ${score}`);
  }
  return lines.length ? lines : ['Bracket is awaiting seeding.'];
}

function buildLeagueEmbed(view = 'overview', source) {
  const league = source || load();
  if (!league) {
    return {
      title: 'MMM League data unavailable',
      description: 'The bot host is missing data/league.json.',
      color: 0xef4444,
    };
  }

  const selected = String(view || 'overview').toLowerCase();
  const base = {
    color: 0x00b0fc,
    footer: { text: `MMM Auto Ref Helper · updated ${new Date(league.updatedAt).toLocaleDateString('en-US')}` },
  };

  if (selected === 'teams') {
    const lines = league.teams.map((team, index) => {
      const diff = team.diff > 0 ? `+${team.diff}` : String(team.diff);
      return `\`${String(index + 1).padStart(2, ' ')}\` **${team.name}** · ${team.record} · ${diff}`;
    });
    return {
      ...base,
      title: `${league.season} — Active Teams (${league.teams.length})`,
      description: trimToLimit(lines, MAX_TEAM_FIELD, 'team list'),
    };
  }

  if (selected === 'standings') {
    const lines = standingsLines(league);
    const shown = lines.slice(0, MAX_STANDINGS_ROWS);
    const extra = lines.length > MAX_STANDINGS_ROWS ? `\n… and ${lines.length - MAX_STANDINGS_ROWS} more teams` : '';
    return {
      ...base,
      title: `${league.season} — Standings`,
      description: trimToLimit(shown, MAX_TEAM_FIELD, 'standings') + extra,
    };
  }

  if (selected === 'bracketpoints' || selected === 'bracket-points' || selected === 'bracket points') {
    const groups = Array.isArray(league.groups) ? league.groups : [];
    if (!groups.length) {
      return {
        ...base,
        title: `${league.season} — Bracket Points`,
        description: 'No bracket groups have been assigned yet. Add team lists to data/league.json once the groups are set.',
      };
    }
    const fields = groups.map((group) => {
      const rows = bracketPoints.formatGroupBlock(group).split('\n').slice(1).join('\n');
      return {
        name: group.name || 'Group',
        value: rows.length > MAX_TEAM_FIELD ? `${rows.slice(0, MAX_TEAM_FIELD - 1)}…` : rows,
        inline: false,
      };
    });
    return {
      ...base,
      title: `${league.season} — Bracket Points`,
      description: 'WIN % = Wins / Matches Played x 100. A 0%* shows no matches played yet.',
      fields,
    };
  }

  if (selected === 'bracket') {
    const lines = bracketLines(league);
    return {
      ...base,
      title: `${league.season} — Bracket`,
      description: trimToLimit(lines.slice(0, MAX_BRACKET_LINES), MAX_TEAM_FIELD, 'bracket'),
      fields: [
        { name: 'Status', value: league.bracket.status || 'pending', inline: true },
        { name: 'Format', value: league.bracket.format || 'double-elimination', inline: true },
        { name: 'Seeding', value: league.bracket.seeding || '—', inline: true },
      ],
    };
  }

  const top = league.standings.slice(0, 5).map((row) => {
    const diff = row.diff > 0 ? `+${row.diff}` : String(row.diff);
    return `\`#${row.rank}\` **${row.name}** · ${row.record} · ${diff}`;
  });
  const latestChampion = league.champions && league.champions.length
    ? league.champions[league.champions.length - 1]
    : null;

  return {
    ...base,
    title: `${league.season} — MMM League Overview`,
    description:
      `**Format:** ${league.format} · first to ${league.matchTarget} · ${league.timeCap} round cap\n` +
      `**Active teams:** ${league.teams.length} · **Retired identities:** ${league.retiredTeamCount}\n\n` +
      `**Top standings**\n${top.join('\n')}`,
    fields: [
      { name: 'Bracket', value: `${league.bracket.format} · ${league.bracket.status}`, inline: false },
      {
        name: 'Last champion',
        value: latestChampion ? `${latestChampion.season} — **${latestChampion.teamName || latestChampion.team}**` : '—',
        inline: false,
      },
    ],
  };
}

module.exports = {
  LEAGUE_FILE,
  normalizeTeamKey,
  monogramFor,
  load,
  buildLive,
  seasonSummary,
  teamNames,
  hasTeam,
  buildLeagueEmbed,
};
