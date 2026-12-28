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
  isIgnoredUrl,
  extractBracketUrl,
  messageToLink,
  findLatestBracketMessage,
  normalizeBracketLink,
  scheduleChannelFromMessage,
};
