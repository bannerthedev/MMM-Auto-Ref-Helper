// Keeps the public bracket link synced with the latest URL posted in the
// Discord #game-schedules channel. Pure parsing helpers live here so the bot
// and tests share one implementation. No Discord tokens are stored here.

const DEFAULT_CHANNEL_NAME = 'game-schedules';
const DEFAULT_CHANNEL_ID = '1537596487960231946';

const BRACKET_HOSTS = [
  'brackethq.com',
  'challonge.com',
  'start.gg',
  'smash.gg',
  'battlefy.com',
];

function scheduleChannelName() {
  const value = String(process.env.GAME_SCHEDULES_CHANNEL_NAME || DEFAULT_CHANNEL_NAME)
    .trim()
    .replace(/^#/, '')
    .toLowerCase();
  return value || DEFAULT_CHANNEL_NAME;
}

function configuredChannelId() {
  return String(process.env.GAME_SCHEDULES_CHANNEL_ID || '').trim();
}

function fallbackChannelId() {
  return configuredChannelId() || DEFAULT_CHANNEL_ID;
}

function normalizeChannelName(value) {
  return String(value || '').trim().replace(/^#/, '').toLowerCase();
}

function matchesScheduleChannelName(value) {
  return normalizeChannelName(value) === scheduleChannelName();
}

function cleanUrl(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  const wrapped = text.match(/^<(https?:\/\/[^>]+)>$/i);
  if (wrapped) text = wrapped[1];
  // Strip Discord/Markdown punctuation that commonly trails a pasted URL.
  text = text.replace(/[)\]}>.,;!?'"]+$/g, '');
  if (!/^https?:\/\//i.test(text)) return '';
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.toString();
  } catch (err) {
    return '';
  }
}

function extractUrlsFromText(text) {
  const source = String(text || '');
  const found = source.match(/https?:\/\/[^\s<>"']+/gi) || [];
  const urls = [];
  for (const item of found) {
    const url = cleanUrl(item);
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

function isBracketHost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return BRACKET_HOSTS.some((domain) => host === domain || host.endsWith('.' + domain));
  } catch (err) {
    return false;
  }
}

function isIgnoredUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'cdn.discordapp.com' || host === 'media.discordapp.net') return true;
    if (host === 'discord.com' || host.endsWith('.discord.com')) return true;
    return false;
  } catch (err) {
    return true;
  }
}

/**
 * Extract the best URL from one Discord message (content URL first, then embed
 * URLs). Attachment URLs are intentionally ignored: the schedule channel has
 * image-only posts that are not bracket links. Known bracket hosts win when a
 * message contains several links.
 */
function extractBracketUrl(message) {
  if (!message || typeof message !== 'object') return '';
  const urls = [];
  const add = (url) => {
    if (url && !isIgnoredUrl(url) && !urls.includes(url)) urls.push(url);
  };
  for (const url of extractUrlsFromText(message.content)) add(url);
  const embeds = Array.isArray(message.embeds) ? message.embeds : [];
  for (const embed of embeds) {
    if (!embed || typeof embed !== 'object') continue;
    add(cleanUrl(embed.url));
  }
  if (!urls.length) return '';
  const bracketUrls = urls.filter(isBracketHost);
  return (bracketUrls.length ? bracketUrls : urls)[0];
}

function snowflakeTime(id) {
  try {
    return Number((BigInt(String(id)) >> 22n) + 1420070400000n);
  } catch (err) {
    return 0;
  }
}

function messageTimestamp(message) {
  if (!message || typeof message !== 'object') return 0;
  const created = message.createdTimestamp != null ? Number(message.createdTimestamp) : 0;
  if (Number.isFinite(created) && created > 0) return created;
  const parsed = Date.parse(String(message.createdAt || message.timestamp || ''));
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return snowflakeTime(message.id);
}

function isoFromMessage(message) {
  const time = messageTimestamp(message);
  return time > 0 ? new Date(time).toISOString() : '';
}

function messageToLink(message, channelId) {
  if (!message || typeof message !== 'object') return null;
  const url = extractBracketUrl(message);
  if (!url) return null;
  const authorId = message.author && message.author.id ? String(message.author.id) : (message.authorId ? String(message.authorId) : '');
  const messageChannelId = String(channelId || message.channelId || (message.channel && message.channel.id) || '');
  return {
    url,
    messageId: String(message.id || ''),
    channelId: messageChannelId,
    authorId,
    postedAt: isoFromMessage(message),
    updatedAt: '',
  };
}

/** Pick the newest message (by timestamp, then snowflake ID) containing a URL. */
function findLatestBracketMessage(messages) {
  let list = [];
  if (Array.isArray(messages)) list = messages;
  else if (messages && typeof messages.values === 'function') list = Array.from(messages.values());
  let best = null;
  for (const message of list) {
    const link = messageToLink(message);
    if (!link) continue;
    const time = messageTimestamp(message);
    if (!best || time > best.time || (time === best.time && String(link.messageId) > String(best.link.messageId))) {
      best = { time, link };
    }
  }
  if (!best) return null;
  return { ...best.link, updatedAt: new Date().toISOString() };
}

function normalizeBracketLink(value) {
  if (!value || typeof value !== 'object') return null;
  const url = cleanUrl(value.url);
  if (!url) return null;
  return {
    url,
    messageId: value.messageId ? String(value.messageId) : '',
    channelId: value.channelId ? String(value.channelId) : '',
    authorId: value.authorId ? String(value.authorId) : '',
    postedAt: value.postedAt ? String(value.postedAt) : '',
    updatedAt: value.updatedAt ? String(value.updatedAt) : '',
  };
}

function scheduleChannelFromMessage(message) {
  if (!message) return null;
  const channelId = String(message.channelId || message.channel_id || (message.channel && message.channel.id) || '');
  const configured = configuredChannelId();
  if (configured && channelId === configured) return channelId;
  const channelName = message.channelName || (message.channel && message.channel.name) || '';
  if (matchesScheduleChannelName(channelName)) return channelId;
  if (!configured && channelId === DEFAULT_CHANNEL_ID) return channelId;
  return null;
}

function isBracketHqUrl(url) {
  try {
    const host = new URL(cleanUrl(url)).hostname.toLowerCase();
    return host === 'brackethq.com' || host.endsWith('.brackethq.com');
  } catch (err) {
    return false;
  }
}

function sameBracketUrl(a, b) {
  const ca = cleanUrl(a);
  const cb = cleanUrl(b);
  if (!ca || !cb) return false;
  try {
    const ua = new URL(ca);
    const ub = new URL(cb);
    const norm = (u) => `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`;
    return norm(ua) === norm(ub);
  } catch (err) {
    return ca === cb;
  }
}

/* ------------------------------------------------------------------ */
/* Bracket HQ HTML parser -> structured Winners/Losers/Finals bracket */
/* ------------------------------------------------------------------ */

function decodeHtmlEntities(value) {
  return String(value == null ? '' : value)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function stripHtml(value) {
  return decodeHtmlEntities(String(value || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function parseAttributes(tag) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*"([^"]*)"/g;
  let match;
  while ((match = re.exec(String(tag || '')))) {
    attrs[match[1].toLowerCase()] = decodeHtmlEntities(match[2]);
  }
  return attrs;
}

function findInput(html, name) {
  const re = /<input\b[^>]*>/gi;
  let match;
  while ((match = re.exec(String(html || '')))) {
    const attrs = parseAttributes(match[0]);
    if ((attrs.name || '').toLowerCase() === String(name).toLowerCase()) {
      return { attrs, tag: match[0] };
    }
  }
  return null;
}

function parseSelectedOption(html, selectName) {
  const selectRe = new RegExp(`<select\\b[^>]*name="${selectName}"[^>]*>([\\s\\S]*?)<\\/select>`, 'i');
  const select = selectRe.exec(String(html || ''));
  if (!select) return '';
  const optionRe = /<option\b[^>]*>/gi;
  let match;
  let first = '';
  while ((match = optionRe.exec(select[1]))) {
    const attrs = parseAttributes(match[0]);
    const value = attrs.value || '';
    if (!first) first = value;
    if (/\bselected\b/i.test(match[0])) return value;
  }
  return first;
}

function parseParticipants(html) {
  const source = String(html || '');
  const marker = /<div class="participant" id="participant-(\d+)">/g;
  const starts = [];
  let match;
  while ((match = marker.exec(source))) {
    starts.push({ id: match[1], index: marker.lastIndex - match[0].length });
  }
  const participants = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i].index;
    const end = i + 1 < starts.length ? starts[i + 1].index : source.length;
    const block = source.slice(start, end);
    const seedMatch = /class="participant-seed"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
    const inputMatch = new RegExp(`<input\\b[^>]*name="participant-${starts[i].id}"[^>]*>`, 'i').exec(block);
    const inputAttrs = inputMatch ? parseAttributes(inputMatch[0]) : {};
    const seed = Number(stripHtml(seedMatch ? seedMatch[1] : '')) || participants.length + 1;
    const name = stripHtml(inputAttrs.value || '');
    participants.push({ seed, name });
  }
  return participants;
}

function formatGameScore(value) {
  if (Array.isArray(value)) {
    const parts = value.map((item) => String(item == null ? '' : item).trim()).filter((item) => item !== '');
    return parts.join(' / ');
  }
  return value == null ? '' : String(value).trim();
}

function readGameResult(gameData, key) {
  const entry = gameData && gameData[key];
  if (!Array.isArray(entry)) {
    return { found: false, completed: false, live: false, winner: '', topScore: '', bottomScore: '', status: 0 };
  }
  const status = Number(entry[0]) || 0;
  const scores = Array.isArray(entry[1]) ? entry[1] : [];
  const topScore = formatGameScore(scores[0]);
  const bottomScore = formatGameScore(scores[1]);
  let winner = '';
  if (status === 1) winner = 'top';
  else if (status === 2) winner = 'bottom';
  return {
    found: true,
    completed: status !== 0,
    live: status === 0,
    winner,
    topScore,
    bottomScore,
    status,
  };
}

function bitReverse(value, bits) {
  let out = 0;
  let n = value;
  for (let i = 0; i < bits; i += 1) {
    out = (out << 1) | (n & 1);
    n >>= 1;
  }
  return out;
}

function winnerRoundTitle(round, totalRounds, matchCount) {
  if (round === totalRounds) return 'Winners Final';
  if (matchCount === 2) return 'Semifinals';
  if (matchCount === 4) return 'Quarterfinals';
  return `Round ${round}`;
}

function versionToIso(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1577836800 || n > 4102444800) return '';
  return new Date(n * 1000).toISOString();
}

function parseBracketHqHtml(html, sourceUrl) {
  const source = String(html || '');
  if (!source) return null;
  const participants = parseParticipants(source);
  if (!participants.length) return null;
  const gameDataInput = findInput(source, 'game_data');
  let gameData = {};
  if (gameDataInput && gameDataInput.attrs.value) {
    try {
      gameData = JSON.parse(gameDataInput.attrs.value);
    } catch (err) {
      return null;
    }
  }
  if (!gameData || typeof gameData !== 'object' || Array.isArray(gameData)) return null;

  const previewMatch = /<div class="preview[^"]*"/i.exec(source);
  const previewClass = previewMatch ? previewMatch[0] : '';
  let size = 0;
  const bracketClass = /bracket-(\d+)/i.exec(previewClass);
  if (bracketClass) size = Number(bracketClass[1]) || 0;
  if (!size || (size & (size - 1)) !== 0) {
    size = 1;
    while (size < participants.length) size *= 2;
  }
  const typeValue = parseSelectedOption(source, 'type')
    || (/type-([a-z])/i.exec(previewClass) || [])[1]
    || 's';
  const grandFinals = String((findInput(source, 'grand_finals') || { attrs: {} }).attrs.value || '2');
  const nameInput = findInput(source, 'name');
  const titleMatch = /<h2 class="bracket-title"[^>]*>([\s\S]*?)<\/h2>/i.exec(source);
  const pageTitle = /<title>([\s\S]*?)<\/title>/i.exec(source);
  const rawTitle = (nameInput && nameInput.attrs.value) || (titleMatch && titleMatch[1]) || (pageTitle && pageTitle[1]) || '';
  const title = stripHtml(rawTitle).replace(/\s*\|\s*Bracket HQ$/i, '').trim();
  const sourceUpdatedAt = versionToIso((findInput(source, 'version') || { attrs: {} }).attrs.value);

  const participantBySeed = new Map();
  for (const participant of participants) participantBySeed.set(Number(participant.seed), participant);

  const makeGame = (key, dataKey, extras = {}) => ({
    key,
    dataKey,
    number: 0,
    title: '',
    roundTitle: '',
    topSource: null,
    bottomSource: null,
    result: readGameResult(gameData, dataKey),
    topSlot: null,
    bottomSlot: null,
    winnerSide: '',
    status: '',
    statusText: '',
    ...extras,
  });

  const winnersRounds = [];
  const wGames = new Map();
  const totalRounds = Math.max(1, Math.round(Math.log2(Math.max(2, size))));
  for (let round = 1; round <= totalRounds; round += 1) {
    const count = size >> round;
    if (count < 1) break;
    const start = count - 1;
    const games = [];
    for (let index = 0; index < count; index += 1) {
      const id = start + index;
      const game = makeGame(`w-${id}`, String(id), { numericId: id });
      if (round === 1) {
        const bits = Math.max(0, Math.log2(count));
        const topSeed = 1 + 2 * bitReverse(index, bits);
        const bottomSeed = size + 1 - topSeed;
        game.topSource = { type: 'seed', seed: topSeed };
        game.bottomSource = { type: 'seed', seed: bottomSeed };
      } else {
        game.topSource = { type: 'winner', game: wGames.get(2 * id + 1) };
        game.bottomSource = { type: 'winner', game: wGames.get(2 * id + 2) };
      }
      wGames.set(id, game);
      games.push(game);
    }
    winnersRounds.push({
      id: `winners-${round}`,
      title: winnerRoundTitle(round, totalRounds, count),
      games,
    });
  }

  const isDouble = String(typeValue).toLowerCase() === 'd';
  const losersRounds = [];
  let losersFinal = null;
  let grandFinalGame = null;
  let resetGame = null;

  if (isDouble && size >= 8) {
    const wR1 = winnersRounds[0].games;
    const lr1Games = [];
    for (let index = 0; index < size / 4; index += 1) {
      const a = wR1[2 * index];
      const b = wR1[2 * index + 1];
      const game = makeGame(`l-${b.numericId}-L`, `${b.numericId}-L`, { numericId: b.numericId });
      game.topSource = { type: 'loser', game: a };
      game.bottomSource = { type: 'loser', game: b };
      lr1Games.push(game);
    }
    losersRounds.push({ id: 'losers-1', title: 'Losers Round 1', games: lr1Games });

    const wR2 = winnersRounds[1].games;
    const lr2Games = [];
    for (let index = 0; index < wR2.length; index += 1) {
      const wGame = wR2[index];
      const mirroredW = wR2[wR2.length - 1 - index];
      const game = makeGame(`l-${wGame.numericId}-L`, `${wGame.numericId}-L`, { numericId: wGame.numericId });
      game.topSource = { type: 'loser', game: mirroredW };
      game.bottomSource = { type: 'winner', game: lr1Games[index] };
      lr2Games.push(game);
    }
    losersRounds.push({ id: 'losers-2', title: 'Losers Round 2', games: lr2Games });

    let previousGames = lr2Games;
    for (let round = 3; round <= totalRounds; round += 1) {
      const wRound = winnersRounds[round - 1];
      const count = wRound.games.length;
      const consolidation = [];
      for (let index = 0; index < count; index += 1) {
        const wGame = wRound.games[index];
        const game = makeGame(`l-${wGame.numericId}-A-L`, `${wGame.numericId}-A-L`, { numericId: wGame.numericId });
        game.topSource = { type: 'winner', game: previousGames[2 * index] };
        game.bottomSource = { type: 'winner', game: previousGames[2 * index + 1] };
        consolidation.push(game);
      }
      losersRounds.push({
        id: `losers-${losersRounds.length + 1}`,
        title: `Losers Round ${losersRounds.length + 1}`,
        games: consolidation,
      });

      const dropIn = [];
      for (let index = 0; index < count; index += 1) {
        const wGame = wRound.games[index];
        const game = makeGame(`l-${wGame.numericId}-L`, `${wGame.numericId}-L`, { numericId: wGame.numericId });
        game.topSource = { type: 'loser', game: wGame };
        game.bottomSource = { type: 'winner', game: consolidation[index] };
        dropIn.push(game);
      }
      const isLast = round === totalRounds;
      losersRounds.push({
        id: `losers-${losersRounds.length + 1}`,
        title: isLast ? 'Losers Final' : `Losers Round ${losersRounds.length + 1}`,
        games: dropIn,
      });
      previousGames = dropIn;
    }
    losersFinal = previousGames && previousGames.length ? previousGames[previousGames.length - 1] : null;

    if (grandFinals !== '0') {
      const wFinal = wGames.get(0);
      grandFinalGame = makeGame('gf-00', '00', { title: 'Grand Final', roundTitle: 'Championship' });
      grandFinalGame.topSource = { type: 'winner', game: wFinal };
      grandFinalGame.bottomSource = { type: 'winner', game: losersFinal };
      if (grandFinals === '2' || grandFinals === '' || gameData['000']) {
        resetGame = makeGame('gf-000', '000', { title: 'Bracket Reset', roundTitle: 'If necessary' });
        resetGame.topSource = { type: 'copy', game: grandFinalGame, slot: 'top' };
        resetGame.bottomSource = { type: 'copy', game: grandFinalGame, slot: 'bottom' };
      }
    }
  }

  // Match numbers mirror Bracket HQ's order: each winners round, then the
  // losers rounds that feed into it, with Grand Finals last.
  let nextNumber = 1;
  const assignRoundNumbers = (round) => {
    if (!round) return;
    for (const game of round.games) game.number = nextNumber++;
  };
  for (let round = 1; round <= winnersRounds.length; round += 1) {
    const wRound = winnersRounds[round - 1];
    assignRoundNumbers(wRound);
    wRound.games.forEach((game) => { game.roundTitle = wRound.title; });
    if (isDouble && size >= 8) {
      if (round === 1) assignRoundNumbers(losersRounds[0]);
      else if (round === 2) assignRoundNumbers(losersRounds[1]);
      else {
        const base = 2 + (round - 3) * 2;
        assignRoundNumbers(losersRounds[base]);
        assignRoundNumbers(losersRounds[base + 1]);
      }
    }
  }
  for (const round of losersRounds) {
    round.games.forEach((game) => { game.roundTitle = round.title; });
  }
  if (grandFinalGame) grandFinalGame.number = nextNumber++;
  if (resetGame) resetGame.number = nextNumber++;

  function resolveSlot(source) {
    if (!source) return { name: '', seed: '', placeholder: 'TBD', tbd: true };
    if (source.type === 'seed') {
      const participant = participantBySeed.get(Number(source.seed));
      if (participant && participant.name) return { name: participant.name, seed: participant.seed, tbd: false };
      return { name: '', seed: '', placeholder: 'TBD', tbd: true };
    }
    if (source.type === 'copy') {
      const from = source.game ? source.game[source.slot === 'bottom' ? 'bottomSlot' : 'topSlot'] : null;
      if (!from || from.tbd || !from.name) return { name: '', seed: '', placeholder: (from && from.placeholder) || 'TBD', tbd: true };
      return { name: from.name, seed: from.seed, tbd: false };
    }
    const origin = source.game;
    if (!origin) return { name: '', seed: '', placeholder: 'TBD', tbd: true };
    if (source.type === 'winner') {
      if (origin.result && origin.result.completed && origin.winnerSide) {
        const slot = origin.winnerSide === 'top' ? origin.topSlot : origin.bottomSlot;
        if (slot && !slot.tbd && slot.name) return { name: slot.name, seed: slot.seed, tbd: false };
      }
      return { name: '', seed: '', placeholder: `Winner of Match ${origin.number}`, tbd: true };
    }
    if (source.type === 'loser') {
      if (origin.result && origin.result.completed && origin.winnerSide) {
        const loserSide = origin.winnerSide === 'top' ? 'bottom' : 'top';
        const slot = loserSide === 'top' ? origin.topSlot : origin.bottomSlot;
        if (slot && !slot.tbd && slot.name) return { name: slot.name, seed: slot.seed, tbd: false };
      }
      return { name: '', seed: '', placeholder: `Loser of Match ${origin.number}`, tbd: true };
    }
    return { name: '', seed: '', placeholder: 'TBD', tbd: true };
  }

  function resolveGame(game) {
    if (!game || !game.topSource || !game.bottomSource) {
      if (game) {
        game.topSlot = resolveSlot(game.topSource);
        game.bottomSlot = resolveSlot(game.bottomSource);
      }
      return;
    }
    game.topSlot = resolveSlot(game.topSource);
    game.bottomSlot = resolveSlot(game.bottomSource);
    const result = game.result || { completed: false, winner: '' };
    game.winnerSide = result.completed && (result.winner === 'top' || result.winner === 'bottom') ? result.winner : '';
    if (result.completed) {
      const winnerSlot = game.winnerSide === 'top' ? game.topSlot : game.winnerSide === 'bottom' ? game.bottomSlot : null;
      if (result.status === 9) {
        game.status = 'final';
        game.statusText = 'Draw';
      } else if (result.status === 86) {
        game.status = 'final';
        game.statusText = 'Cancelled';
      } else if (winnerSlot && winnerSlot.name) {
        game.status = 'final';
        game.statusText = `${winnerSlot.name} wins`;
      } else {
        game.status = 'final';
        game.statusText = 'Final';
      }
    } else if (result.found) {
      game.status = 'live';
      game.statusText = 'In progress';
    } else {
      game.status = 'upcoming';
      const ready = game.topSlot && game.bottomSlot && !game.topSlot.tbd && !game.bottomSlot.tbd;
      game.statusText = ready ? 'Upcoming' : 'Awaiting result';
    }
  }

  for (const round of winnersRounds) {
    for (const game of round.games) {
      if (isDouble && size >= 8) {
        // Winners games resolve top-down; all sources are in earlier rounds.
      }
      resolveGame(game);
    }
  }
  for (const round of losersRounds) {
    for (const game of round.games) resolveGame(game);
  }
  if (grandFinalGame) resolveGame(grandFinalGame);
  if (resetGame) resolveGame(resetGame);

  if (resetGame) {
    if (!resetGame.result.found) {
      const mainResult = grandFinalGame ? grandFinalGame.result : null;
      if (mainResult && mainResult.completed && mainResult.winner === 'top') {
        resetGame.status = 'upcoming';
        resetGame.statusText = 'Not needed - winners finalist won the first series';
      } else if (mainResult && mainResult.completed && mainResult.winner === 'bottom') {
        resetGame.status = 'upcoming';
        resetGame.statusText = 'Required - winner takes the bracket';
      } else {
        resetGame.status = 'upcoming';
        resetGame.statusText = 'If necessary - played only if the winners finalist loses the first series';
      }
    }
  }

  function slotOutput(slot, score, isWinner) {
    if (!slot || slot.tbd || !slot.name) {
      return {
        name: '',
        placeholder: (slot && slot.placeholder) || 'TBD',
        seed: '',
        score: '',
        winner: false,
        tbd: true,
      };
    }
    return {
      name: slot.name,
      placeholder: '',
      seed: slot.seed != null && slot.seed !== '' ? slot.seed : '',
      score: score || '',
      winner: Boolean(isWinner),
      tbd: false,
    };
  }

  function matchOutput(game) {
    const result = game.result || {};
    const topWinner = Boolean(game.winnerSide === 'top' && game.topSlot && !game.topSlot.tbd && game.topSlot.name);
    const bottomWinner = Boolean(game.winnerSide === 'bottom' && game.bottomSlot && !game.bottomSlot.tbd && game.bottomSlot.name);
    return {
      id: game.key,
      gameId: game.dataKey,
      number: game.number,
      title: game.title || `Match ${game.number}`,
      roundTitle: game.roundTitle || '',
      status: game.status || 'upcoming',
      statusText: game.statusText || 'Awaiting result',
      top: slotOutput(game.topSlot, result.topScore, topWinner),
      bottom: slotOutput(game.bottomSlot, result.bottomScore, bottomWinner),
    };
  }

  const winners = winnersRounds.map((round) => ({
    id: round.id,
    title: round.title,
    matches: round.games.map(matchOutput),
  }));
  const losers = losersRounds.map((round) => ({
    id: round.id,
    title: round.title,
    matches: round.games.map(matchOutput),
  }));
  const finals = [];
  if (grandFinalGame) finals.push(matchOutput(grandFinalGame));
  if (resetGame) finals.push(matchOutput(resetGame));

  return {
    provider: 'brackethq',
    url: cleanUrl(sourceUrl) || '',
    title,
    type: isDouble ? 'double' : String(typeValue || 'single'),
    size,
    grandFinals,
    sourceUpdatedAt,
    fetchedAt: '',
    winners,
    losers,
    finals,
  };
}

function normalizeBracketData(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const url = cleanUrl(value.url);
  if (!url || !Array.isArray(value.winners)) return null;
  return {
    provider: String(value.provider || 'brackethq'),
    url,
    title: String(value.title || ''),
    type: String(value.type || ''),
    size: Number(value.size) || 0,
    grandFinals: value.grandFinals != null ? String(value.grandFinals) : '',
    sourceUpdatedAt: String(value.sourceUpdatedAt || ''),
    fetchedAt: String(value.fetchedAt || ''),
    winners: Array.isArray(value.winners) ? value.winners : [],
    losers: Array.isArray(value.losers) ? value.losers : [],
    finals: Array.isArray(value.finals) ? value.finals : [],
  };
}

async function fetchBracketPage(url, options = {}) {
  const target = cleanUrl(url);
  if (!target) throw new Error('Invalid bracket URL.');
  if (!isBracketHqUrl(target)) throw new Error('Only Bracket HQ links can be rendered natively.');
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(target, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'MMM-League-BracketSync/1.0 (+https://mmmleague.org)',
      },
    });
    if (!response.ok) throw new Error(`Bracket HQ responded with HTTP ${response.status}.`);
    if (!isBracketHqUrl(response.url || target)) throw new Error('Bracket HQ redirected to an unexpected host.');
    const html = await response.text();
    if (!html) throw new Error('Bracket HQ returned an empty page.');
    if (html.length > 3000000) throw new Error('Bracket HQ page was too large to parse.');
    const parsed = parseBracketHqHtml(html, target);
    if (!parsed) throw new Error('Bracket HQ page did not contain bracket data.');
    return { ...parsed, url: target, fetchedAt: new Date().toISOString() };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  DEFAULT_CHANNEL_NAME,
  DEFAULT_CHANNEL_ID,
  BRACKET_HOSTS,
  scheduleChannelName,
  configuredChannelId,
  fallbackChannelId,
  normalizeChannelName,
  matchesScheduleChannelName,
  cleanUrl,
  extractUrlsFromText,
  isBracketHost,
  isBracketHqUrl,
  sameBracketUrl,
  isIgnoredUrl,
  extractBracketUrl,
  messageToLink,
  findLatestBracketMessage,
  normalizeBracketLink,
  scheduleChannelFromMessage,
  decodeHtmlEntities,
  parseBracketHqHtml,
  normalizeBracketData,
  fetchBracketPage,
};
