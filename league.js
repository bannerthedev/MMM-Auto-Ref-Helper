// MMM league data for the Auto Ref Helper.
// Reads data/league.json (teams, current season, standings, bracket, champions)
// and builds the Discord embeds used by /autoref league.

const fs = require('fs');
const path = require('path');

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

function seasonSummary() {
  const league = load();
  if (!league) return null;
  return {
    season: league.season,
    seasonNumber: league.seasonNumber,
    seasonRoman: league.seasonRoman,
    format: league.format,
    matchTarget: league.matchTarget,
    timeCapSeconds: league.timeCapSeconds,
    timeCap: league.timeCap,
    teamCount: league.teamCount,
    updatedAt: league.updatedAt,
  };
}

function teamNames() {
  const league = load();
  return league ? league.teams.map((team) => team.name) : [];
}

function hasTeam(name) {
  const needle = String(name || '').trim().toUpperCase();
  return teamNames().some((team) => team.toUpperCase() === needle);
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

function buildLeagueEmbed(view = 'overview') {
  const league = load();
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
  load,
  seasonSummary,
  teamNames,
  hasTeam,
  buildLeagueEmbed,
};
