// Bracket points (group stage standings) shared by /autoref league, match auto-posts
// and the website API.
//
// Groups are configured in data/league.json and stay hidden until real teams are
// assigned:
//   "groups": [
//     { "name": "Group A", "teams": ["Team One", "Team Two"] }
//   ]
// An object map such as { "Group A": ["Team One"] } is also accepted.
//
// Each group row follows the requested format:
//   TEAM <wins> W - <losses> L - <matchesPlayed> MP - **<+/-diff> DIFF** - <win%> WIN
// WIN % = Wins / Matches Played * 100 (one decimal place; 0%* when no matches).

function cleanText(value, maxLength) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function teamKey(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function groupName(value, index) {
  const raw = cleanText(value, 40);
  if (!raw) return `Group ${String.fromCharCode(65 + (index % 26))}`;
  if (/^[a-z]$/i.test(raw)) return `Group ${raw.toUpperCase()}`;
  return raw;
}

function normalizeTeamList(rawTeams) {
  let list = rawTeams;
  if (typeof list === 'string') list = list.split(/[,\n]/);
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => {
      if (typeof entry === 'string') return cleanText(entry, 80);
      if (!entry || typeof entry !== 'object') return '';
      return cleanText(entry.name || entry.team || '', 80);
    })
    .filter(Boolean);
}

/**
 * Normalize the groups config from data/league.json. Empty groups (no teams)
 * are dropped so the site/bot keep their current layout until teams are assigned.
 */
function normalizeGroups(raw) {
  const out = [];
  const seenTeams = new Set();
  const add = (rawName, rawTeams, index) => {
    const name = groupName(rawName, index);
    const teams = [];
    for (const teamName of normalizeTeamList(rawTeams)) {
      const key = teamKey(teamName);
      if (!key || seenTeams.has(key)) continue;
      seenTeams.add(key);
      teams.push(teamName);
    }
    if (!teams.length) return;
    out.push({ name, teams });
  };

  if (Array.isArray(raw)) {
    raw.forEach((entry, index) => {
      if (!entry || typeof entry !== 'object') return;
      add(entry.name || entry.title || entry.group || '', entry.teams || entry.rows || entry.members || [], index);
    });
  } else if (raw && typeof raw === 'object') {
    let index = 0;
    for (const [name, teams] of Object.entries(raw)) {
      add(name, teams, index);
      index += 1;
    }
  }
  return out;
}

function formatWinPct(wins, played) {
  const w = Math.max(0, Math.trunc(Number(wins) || 0));
  const p = Math.max(0, Math.trunc(Number(played) || 0));
  if (p <= 0) return '0%*';
  const rounded = Math.round((w / p) * 1000) / 10;
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return `${text}%`;
}

function signedDiff(value) {
  const diff = Math.trunc(Number(value) || 0);
  return diff > 0 ? `+${diff}` : String(diff);
}

function buildGroupRows(teamNames, teamsByName) {
  const rows = teamNames.map((teamName, index) => {
    const team = teamsByName.get(teamKey(teamName)) || null;
    const wins = team ? Math.max(0, Math.trunc(Number(team.wins) || 0)) : 0;
    const losses = team ? Math.max(0, Math.trunc(Number(team.losses) || 0)) : 0;
    const played = wins + losses;
    const diff = team ? Math.trunc(Number(team.diff) || 0) : 0;
    const winPct = played > 0 ? wins / played : 0;
    return {
      rank: index + 1,
      name: teamName,
      wins,
      losses,
      played,
      diff,
      winPct,
      winPctLabel: formatWinPct(wins, played),
      status: wins > losses ? 'winning' : wins < losses ? 'losing' : 'even',
    };
  });
  rows.sort((a, b) => (
    b.diff - a.diff
    || b.winPct - a.winPct
    || b.wins - a.wins
    || a.name.localeCompare(b.name)
  ));
  rows.forEach((row, index) => { row.rank = index + 1; });
  return rows;
}

/** Build sorted, display-ready group tables from the configured groups and live teams. */
function buildGroups(rawGroups, teams) {
  const groups = normalizeGroups(rawGroups);
  if (!groups.length) return [];
  const teamsByName = new Map();
  for (const team of Array.isArray(teams) ? teams : []) {
    const key = teamKey(team && team.name);
    if (key && !teamsByName.has(key)) teamsByName.set(key, team);
  }
  return groups.map((group) => ({
    name: group.name,
    teamCount: group.teams.length,
    rows: buildGroupRows(group.teams, teamsByName),
  }));
}

function formatGroupBlock(group) {
  const name = cleanText(group && group.name, 40) || 'Group';
  const rows = Array.isArray(group && group.rows) ? group.rows : [];
  const lines = rows.map((row) => (
    `${row.name} ${row.wins} W - ${row.losses} L - ${row.played} MP - **${signedDiff(row.diff)} DIFF** - ${formatWinPct(row.wins, row.played)} WIN`
  ));
  if (!lines.length) return '';
  return `${name}\n${lines.join('\n')}`;
}

/**
 * Discord-ready text for all configured groups. Accepts either built groups
 * (from buildGroups) or raw config groups plus a live team list.
 */
function formatBracketPoints(groups, teams) {
  const list = Array.isArray(groups) ? groups : [];
  if (!list.length) return '';
  const built = Array.isArray(list[0] && list[0].rows) ? list : buildGroups(list, teams || []);
  return built
    .map(formatGroupBlock)
    .filter(Boolean)
    .join('\n\n');
}

/** Split a block of text into Discord-safe message chunks (limit 2000 chars). */
function splitDiscordContent(text, limit = 1900) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const blocks = raw.split(/\n{2,}/);
  const chunks = [];
  let current = '';
  const pushBlock = (block) => {
    if (!current) { current = block; return; }
    if (current.length + 2 + block.length <= limit) { current += `\n\n${block}`; return; }
    chunks.push(current);
    current = block;
  };
  for (const block of blocks) {
    if (block.length <= limit) { pushBlock(block); continue; }
    if (current) { chunks.push(current); current = ''; }
    let rest = block;
    while (rest.length > limit) {
      let cut = rest.lastIndexOf('\n', limit);
      if (cut < 1) cut = limit;
      chunks.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) current = rest;
  }
  if (current) chunks.push(current);
  return chunks.filter(Boolean);
}

module.exports = {
  normalizeGroups,
  buildGroups,
  formatWinPct,
  signedDiff,
  formatGroupBlock,
  formatBracketPoints,
  splitDiscordContent,
};
