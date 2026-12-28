// Deterministic rankings and ratings derived only from verified league data.
// No sample players, teams or statistics are ever created here.

const DEFAULT_TIME_CAP_SECONDS = 240;
const TAGS_PER_ROUND_SCALE = 1;
const CHAMPIONSHIP_PEDIGREE_CAP = 3;

const PLAYER_RATING_WEIGHTS = {
  winRate: 45,
  tagsPerRound: 25,
  averageRunSeconds: 20,
  timeCapRate: 10,
};

const TEAM_RATING_WEIGHTS = {
  winPct: 65,
  differential: 20,
  championships: 15,
};

const FORMULAS = {
  version: 1,
  playerRating: {
    label: 'Player Rating',
    scale: '0-1000',
    summary:
      'Weighted composite of verified win rate, tags per round, average run time and time-cap rate. ' +
      'Any component without verified data is skipped and the remaining weights are re-normalized.',
    components: [
      { key: 'winRate', label: 'Win rate', weight: PLAYER_RATING_WEIGHTS.winRate, score: 'win percentage (0-100%)' },
      { key: 'tagsPerRound', label: 'Tags per round', weight: PLAYER_RATING_WEIGHTS.tagsPerRound, score: 'tags per round capped at ' + TAGS_PER_ROUND_SCALE.toFixed(1) + ' for scoring' },
      { key: 'averageRunSeconds', label: 'Average run time', weight: PLAYER_RATING_WEIGHTS.averageRunSeconds, score: 'average run time divided by the 4:00 time cap' },
      { key: 'timeCapRate', label: 'Time-cap rate', weight: PLAYER_RATING_WEIGHTS.timeCapRate, score: 'time caps divided by runner rounds' },
    ],
  },
  teamRating: {
    label: 'Team Rating',
    scale: '0-1000',
    summary:
      '65% season win rate, 20% round-differential score and 15% championship pedigree. ' +
      'Differential score is 0.5 at zero and scales from 0 to 1 against the largest absolute differential in the active field. ' +
      'Championship pedigree is championships won divided by 3, capped at 1.',
    components: [
      { key: 'winPct', label: 'Season win rate', weight: TEAM_RATING_WEIGHTS.winPct },
      { key: 'differential', label: 'Round differential', weight: TEAM_RATING_WEIGHTS.differential },
      { key: 'championships', label: 'Championship pedigree', weight: TEAM_RATING_WEIGHTS.championships, cap: CHAMPIONSHIP_PEDIGREE_CAP },
    ],
  },
  ranks: {
    player: {
      globalRank: 'Rank by all-time Player Rating across every player with verified stats. Ties break by matches played, total tags, then name.',
      seasonRank: 'Rank by current-season Player Rating among players with verified current-season stats. Ties break by season matches played, season tags, then name.',
      groupRank: 'Rank by Player Rating inside the player\'s current team/group only. This is the team the player currently plays for, never a geographic region.',
      winRateRank: 'Rank by verified win percentage across every player with at least one completed match. Ties break by matches played, wins, then name.',
    },
    team: {
      globalRank: 'Ordinal rank across all active teams by Team Rating. Ties break by win rate, differential, championships, then name.',
      ratingRank: 'Competition rank by Team Rating; teams with the same rating share the same rating rank.',
      championships: 'Number of championship seasons won by the team identity, matched from the league championship history.',
      seasonRank: 'Current-season standings rank (round differential, then win rate).',
    },
  },
};

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function nonNegativeNumber(value) {
  const number = finiteNumber(value);
  return number == null ? 0 : Math.max(0, number);
}

function roundTo(value, places) {
  const factor = Math.pow(10, places == null ? 3 : places);
  return Math.round((Number(value) + Number.EPSILON) * factor) / factor;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function normalizeSeason(value) {
  return String(value == null ? '' : value).trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeKey(value) {
  return String(value == null ? '' : value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Normalize the verified numeric fields stored on a player record (or one
 * season bucket). Missing values stay null; no zeros are invented.
 */
function aggregate(raw) {
  const record = raw && typeof raw === 'object' ? raw : {};
  const wins = finiteNumber(record.wins);
  const losses = finiteNumber(record.losses);
  const hasMatches = wins != null || losses != null;
  const safeWins = wins == null ? 0 : Math.max(0, wins);
  const safeLosses = losses == null ? 0 : Math.max(0, losses);
  const matchesPlayed = hasMatches ? safeWins + safeLosses : null;
  const winRate = matchesPlayed != null && matchesPlayed > 0 ? safeWins / matchesPlayed : null;

  const totalTags = finiteNumber(record.totalTags);
  const roundsPlayed = finiteNumber(record.roundsPlayed);
  const runRounds = finiteNumber(record.runRounds);
  const averageRunSeconds = finiteNumber(record.averageRunSeconds);
  const longestRunSeconds = finiteNumber(record.longestRunSeconds);
  const timeCaps = finiteNumber(record.timeCaps);
  const tagsPerRound = totalTags != null && roundsPlayed != null && roundsPlayed > 0
    ? roundTo(totalTags / roundsPlayed, 3)
    : null;
  const timeCapRate = timeCaps != null && runRounds != null && runRounds > 0
    ? clamp(timeCaps / runRounds, 0, 1)
    : null;

  return {
    wins: hasMatches ? safeWins : null,
    losses: hasMatches ? safeLosses : null,
    matchesPlayed,
    winRate,
    totalTags,
    roundsPlayed,
    runRounds,
    tagsPerRound,
    averageRunSeconds,
    longestRunSeconds,
    timeCaps,
    timeCapRate,
  };
}

function playerRating(stats, timeCapSeconds) {
  if (!stats) return null;
  const cap = finiteNumber(timeCapSeconds) > 0 ? finiteNumber(timeCapSeconds) : DEFAULT_TIME_CAP_SECONDS;
  const parts = [];
  if (stats.winRate != null) {
    parts.push({ weight: PLAYER_RATING_WEIGHTS.winRate, score: clamp(stats.winRate, 0, 1) });
  }
  if (stats.tagsPerRound != null) {
    parts.push({ weight: PLAYER_RATING_WEIGHTS.tagsPerRound, score: clamp(stats.tagsPerRound / TAGS_PER_ROUND_SCALE, 0, 1) });
  }
  if (stats.averageRunSeconds != null) {
    parts.push({ weight: PLAYER_RATING_WEIGHTS.averageRunSeconds, score: clamp(stats.averageRunSeconds / cap, 0, 1) });
  }
  if (stats.timeCapRate != null) {
    parts.push({ weight: PLAYER_RATING_WEIGHTS.timeCapRate, score: clamp(stats.timeCapRate, 0, 1) });
  }
  const totalWeight = parts.reduce((sum, part) => sum + part.weight, 0);
  if (!totalWeight) return null;
  const weighted = parts.reduce((sum, part) => sum + part.weight * part.score, 0);
  return Math.round((1000 * weighted) / totalWeight);
}

/**
 * Pick the stats bucket for a season. Records ingested before season buckets
 * existed fall back to their totals when their labelled season matches.
 */
function seasonBucket(record, season) {
  if (!record || typeof record !== 'object') return null;
  const buckets = record.seasonStats;
  if (buckets && typeof buckets === 'object' && !Array.isArray(buckets)) {
    const keys = Object.keys(buckets);
    if (keys.length) {
      const target = normalizeSeason(season);
      const key = keys.find((label) => normalizeSeason(label) === target);
      if (!key) return null;
      const bucket = buckets[key];
      return bucket && typeof bucket === 'object' ? bucket : null;
    }
  }
  if (!record.season || normalizeSeason(record.season) === normalizeSeason(season)) return record;
  return null;
}

function comparePlayerNames(a, b) {
  return String(a.name || '').localeCompare(String(b.name || ''))
    || String(a.id || '').localeCompare(String(b.id || ''));
}

function compareTotalRating(a, b) {
  return (b.rating == null ? -1 : b.rating) - (a.rating == null ? -1 : a.rating)
    || (b.total.matchesPlayed == null ? -1 : b.total.matchesPlayed) - (a.total.matchesPlayed == null ? -1 : a.total.matchesPlayed)
    || (b.total.totalTags == null ? -1 : b.total.totalTags) - (a.total.totalTags == null ? -1 : a.total.totalTags)
    || comparePlayerNames(a, b);
}

function compareSeasonRating(a, b) {
  const seasonA = a.season || {};
  const seasonB = b.season || {};
  return (seasonB.rating == null ? -1 : seasonB.rating) - (seasonA.rating == null ? -1 : seasonA.rating)
    || (seasonB.matchesPlayed == null ? -1 : seasonB.matchesPlayed) - (seasonA.matchesPlayed == null ? -1 : seasonA.matchesPlayed)
    || (seasonB.totalTags == null ? -1 : seasonB.totalTags) - (seasonA.totalTags == null ? -1 : seasonA.totalTags)
    || comparePlayerNames(a, b);
}

function compareWinRate(a, b) {
  if (a.winRate == null && b.winRate == null) return comparePlayerNames(a, b);
  if (a.winRate == null) return 1;
  if (b.winRate == null) return -1;
  return b.winRate - a.winRate
    || (b.total.matchesPlayed == null ? -1 : b.total.matchesPlayed) - (a.total.matchesPlayed == null ? -1 : a.total.matchesPlayed)
    || (b.total.wins == null ? -1 : b.total.wins) - (a.total.wins == null ? -1 : a.total.wins)
    || comparePlayerNames(a, b);
}

/**
 * Rank verified player records. Returns a Map keyed by Discord/record id so
 * API serializers can attach the derived fields without changing storage.
 */
function rankPlayers(records, options = {}) {
  const season = String(options.currentSeason || '').trim();
  const timeCapSeconds = finiteNumber(options.timeCapSeconds) > 0
    ? finiteNumber(options.timeCapSeconds)
    : DEFAULT_TIME_CAP_SECONDS;
  const entries = (Array.isArray(records) ? records : [])
    .filter((record) => record && typeof record === 'object')
    .map((record) => {
      const id = String(record.id || record.discordId || '');
      const totalStats = aggregate(record);
      const bucket = seasonBucket(record, season);
      const seasonStats = bucket ? aggregate(bucket) : null;
      const total = { ...totalStats, rating: playerRating(totalStats, timeCapSeconds) };
      const seasonView = seasonStats
        ? { ...seasonStats, rating: playerRating(seasonStats, timeCapSeconds) }
        : null;
      const team = String(record.team || '').trim();
      return {
        id,
        name: String(record.name || record.username || ''),
        team,
        teamKey: normalizeKey(team),
        total,
        season: seasonView,
        rating: total.rating,
        seasonRating: seasonView ? seasonView.rating : null,
        winRate: total.winRate,
        globalRank: null,
        seasonRank: null,
        groupRank: null,
        winRateRank: null,
      };
    });

  const byRating = entries
    .filter((entry) => entry.rating != null)
    .slice()
    .sort(compareTotalRating);
  byRating.forEach((entry, index) => { entry.globalRank = index + 1; });

  const bySeason = entries
    .filter((entry) => entry.season && entry.season.rating != null)
    .slice()
    .sort(compareSeasonRating);
  bySeason.forEach((entry, index) => { entry.seasonRank = index + 1; });

  const byWinRate = entries
    .filter((entry) => entry.winRate != null)
    .slice()
    .sort(compareWinRate);
  byWinRate.forEach((entry, index) => { entry.winRateRank = index + 1; });

  const groups = new Map();
  for (const entry of entries) {
    if (!entry.teamKey || entry.rating == null) continue;
    if (!groups.has(entry.teamKey)) groups.set(entry.teamKey, []);
    groups.get(entry.teamKey).push(entry);
  }
  for (const group of groups.values()) {
    group.sort(compareTotalRating);
    group.forEach((entry, index) => { entry.groupRank = index + 1; });
  }

  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  return {
    season,
    timeCapSeconds,
    list: entries,
    byId,
    formulas: FORMULAS,
  };
}

function championshipIndex(champions) {
  const index = new Map();
  const add = (keyValue, seasonKey) => {
    const key = normalizeKey(keyValue);
    if (!key) return;
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(seasonKey);
  };
  (Array.isArray(champions) ? champions : []).forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const seasonKey = String(entry.season != null ? entry.season : (entry.seasonNumber != null ? entry.seasonNumber : idx + 1));
    add(entry.team || entry.champion, seasonKey);
    add(entry.teamName || entry.championName || entry.name, seasonKey);
  });
  return index;
}

function teamKeys(team, retired) {
  const keys = new Set();
  const add = (value) => {
    const key = normalizeKey(value);
    if (key) keys.add(key);
  };
  add(team && team.name);
  add(team && team.tag);
  const teamNameKey = normalizeKey(team && team.name);
  (Array.isArray(retired) ? retired : []).forEach((entry) => {
    if (!entry || typeof entry !== 'object') return;
    if (normalizeKey(entry.name) === teamNameKey) {
      add(entry.tag || entry.abbr);
      add(entry.name);
    }
  });
  return Array.from(keys);
}

/**
 * Attach transparent team ratings/ranks using the live teams, current-season
 * standings and championship history. Pure and deterministic.
 */
function rankTeams(teams, standings, champions, retired) {
  const list = (Array.isArray(teams) ? teams : []).filter((team) => team && typeof team === 'object');
  const titleIndex = championshipIndex(champions);
  const seasonRankByKey = new Map();
  (Array.isArray(standings) ? standings : []).forEach((row) => {
    if (!row || typeof row !== 'object') return;
    const key = normalizeKey(row.name);
    if (key && row.rank != null) seasonRankByKey.set(key, Number(row.rank));
  });

  const rows = list.map((team) => {
    const keys = teamKeys(team, retired);
    const titleSeasons = new Set();
    for (const key of keys) {
      const found = titleIndex.get(key);
      if (found) found.forEach((seasonKey) => titleSeasons.add(seasonKey));
    }
    const wins = Math.max(0, Number(team.wins) || 0);
    const losses = Math.max(0, Number(team.losses) || 0);
    const played = Number(team.played);
    const matches = Number.isFinite(played) && played >= 0 ? played : wins + losses;
    const rawWinPct = Number(team.winPct);
    const winPct = team.winPct != null && Number.isFinite(rawWinPct)
      ? clamp(rawWinPct, 0, 1)
      : (matches > 0 ? wins / matches : 0);
    const diff = Number.isFinite(Number(team.diff)) ? Math.round(Number(team.diff)) : 0;
    const key = normalizeKey(team.name);
    return {
      name: String(team.name || ''),
      key,
      winPct,
      diff,
      championships: titleSeasons.size,
      championshipSeasons: Array.from(titleSeasons).sort((a, b) => Number(a) - Number(b) || String(a).localeCompare(String(b))),
      seasonRank: seasonRankByKey.get(key) != null ? seasonRankByKey.get(key) : null,
    };
  });

  const maxAbsDiff = Math.max(1, ...rows.map((row) => Math.abs(row.diff)));
  for (const row of rows) {
    const diffScore = 0.5 + 0.5 * clamp(row.diff / maxAbsDiff, -1, 1);
    const titleScore = clamp(row.championships / CHAMPIONSHIP_PEDIGREE_CAP, 0, 1);
    row.rating = Math.round(1000 * (
      (TEAM_RATING_WEIGHTS.winPct / 100) * row.winPct
      + (TEAM_RATING_WEIGHTS.differential / 100) * diffScore
      + (TEAM_RATING_WEIGHTS.championships / 100) * titleScore
    ));
    row.ratingRank = null;
    row.globalRank = null;
  }

  const byGlobal = rows.slice().sort((a, b) => (
    b.rating - a.rating
    || b.winPct - a.winPct
    || b.diff - a.diff
    || b.championships - a.championships
    || a.name.localeCompare(b.name)
  ));
  byGlobal.forEach((row, index) => { row.globalRank = index + 1; });

  const byRating = rows.slice().sort((a, b) => b.rating - a.rating || a.name.localeCompare(b.name));
  let previousRating = null;
  let previousRank = 0;
  byRating.forEach((row, index) => {
    if (row.rating !== previousRating) {
      previousRank = index + 1;
      previousRating = row.rating;
    }
    row.ratingRank = previousRank;
  });

  const byKey = new Map(rows.map((row) => [row.key, row]));
  return {
    list: byGlobal,
    byKey,
    formulas: FORMULAS,
  };
}

module.exports = {
  DEFAULT_TIME_CAP_SECONDS,
  TAGS_PER_ROUND_SCALE,
  CHAMPIONSHIP_PEDIGREE_CAP,
  PLAYER_RATING_WEIGHTS,
  TEAM_RATING_WEIGHTS,
  FORMULAS,
  normalizeSeason,
  normalizeKey,
  aggregate,
  playerRating,
  seasonBucket,
  rankPlayers,
  rankTeams,
};
