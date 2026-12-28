// Syncs public league season and team-application status from Sova's Discord
// announcements. Only the configured owner user ID triggers changes, and season
// announcements are only accepted in the official announcement channels.
//
// Pure parsing/normalization helpers live here so the bot and tests share one
// implementation. No Discord tokens or channel secrets are stored in this file.

const SOVA_USER_ID = '1377076510896291941';

// Official MMM guild channels (overridable with env vars for another server).
const DEFAULT_ANNOUNCEMENT_CHANNEL_IDS = [
  '1338475858532237312', // #announcements (Importance)
  '1482873543942344714', // #team-announcements (Team Channels)
];

const DEFAULT_APPLICATION_CHANNEL_IDS = [
  '1361085463317971094', // #applications (Importance)
  '1338475858532237312', // #announcements
  '1482873543942344714', // #team-announcements
];

function parseChannelList(value, fallback) {
  const list = String(value || '')
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  return new Set(list.length ? list : fallback);
}

function seasonChannelIds() {
  return parseChannelList(process.env.SEASON_ANNOUNCEMENT_CHANNEL_IDS, DEFAULT_ANNOUNCEMENT_CHANNEL_IDS);
}

function applicationChannelIds() {
  return parseChannelList(process.env.APPLICATION_ANNOUNCEMENT_CHANNEL_IDS, DEFAULT_APPLICATION_CHANNEL_IDS);
}

function sovaUserId() {
  return String(process.env.SOVA_USER_ID || SOVA_USER_ID).trim() || SOVA_USER_ID;
}

// ---------------------------------------------------------------- roman numerals

const ROMAN_TABLE = [
  [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'],
  [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'],
  [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
];

function toRoman(value) {
  let n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n < 1 || n > 3999) return '';
  let out = '';
  for (const [amount, numeral] of ROMAN_TABLE) {
    while (n >= amount) {
      out += numeral;
      n -= amount;
    }
  }
  return out;
}

function fromRoman(value) {
  const raw = String(value || '').toUpperCase().trim();
  if (!raw || !/^[IVXLCDM]+$/.test(raw)) return null;
  const map = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const current = map[raw[i]];
    const next = map[raw[i + 1]] || 0;
    total += current < next ? -current : current;
  }
  if (total < 1 || total > 3999) return null;
  // Reject malformed numerals such as IIII or VX.
  return toRoman(total) === raw ? total : null;
}

function normalizeSeasonOverride(value) {
  if (!value || typeof value !== 'object') return null;
  const seasonNumber = Math.trunc(Number(value.seasonNumber));
  if (!Number.isFinite(seasonNumber) || seasonNumber < 1 || seasonNumber > 99) return null;
  const roman = String(value.seasonRoman || '').trim() || toRoman(seasonNumber);
  const season = String(value.season || '').trim() || `Season ${seasonNumber}`;
  return {
    season,
    seasonNumber,
    seasonRoman: roman,
    updatedAt: value.updatedAt ? String(value.updatedAt) : '',
    announcedBy: value.announcedBy ? String(value.announcedBy) : '',
    sourceMessageId: value.sourceMessageId ? String(value.sourceMessageId) : '',
  };
}

function normalizeApplications(value) {
  if (!value || typeof value !== 'object') return null;
  const status = String(value.status || '').toLowerCase().trim();
  if (status !== 'open' && status !== 'closed') return null;
  return {
    status,
    updatedAt: value.updatedAt ? String(value.updatedAt) : '',
    announcedBy: value.announcedBy ? String(value.announcedBy) : '',
    sourceMessageId: value.sourceMessageId ? String(value.sourceMessageId) : '',
  };
}

// ---------------------------------------------------------------- message parsing

function messageText(content, embeds) {
  const parts = [String(content || '')];
  for (const embed of Array.isArray(embeds) ? embeds : []) {
    if (!embed || typeof embed !== 'object') continue;
    if (embed.title) parts.push(String(embed.title));
    if (embed.description) parts.push(String(embed.description));
    if (embed.author && embed.author.name) parts.push(String(embed.author.name));
    if (embed.footer && embed.footer.text) parts.push(String(embed.footer.text));
    for (const field of Array.isArray(embed.fields) ? embed.fields : []) {
      if (!field) continue;
      if (field.name) parts.push(String(field.name));
      if (field.value) parts.push(String(field.value));
    }
  }
  return parts.filter(Boolean).join('\n');
}

function parseSeasonMention(text) {
  const source = String(text || '').normalize('NFKC');
  const re = /\b(?:season|szn)\s*[#:]?\s*(\d{1,2}|[IVXLC]{1,6})(?:st|nd|rd|th)?\b/gi;
  let best = null;
  for (const match of source.matchAll(re)) {
    const token = String(match[1] || '').trim().toUpperCase();
    if (!token) continue;
    const number = /^\d+$/.test(token) ? parseInt(token, 10) : fromRoman(token);
    if (!Number.isFinite(number) || number < 1 || number > 99) continue;
    if (best === null || number > best) best = number;
  }
  if (best === null) return null;
  return {
    seasonNumber: best,
    seasonRoman: toRoman(best),
    season: `Season ${best}`,
  };
}

function mentionsTeamApplications(text) {
  const source = String(text || '');
  if (!source) return false;
  if (/\bteam[\s-]+(?:applications?|apps?)\b/i.test(source)) return true;
  if (/\b(?:applications?|apps?)\b[^.\n]{0,60}\b(?:team|teams|captain|captains|roster|rosters)\b/i.test(source)) return true;
  if (/\b(?:team|teams|captain|captains|roster|rosters)\b[^.\n]{0,60}\b(?:applications?|apps?)\b/i.test(source)) return true;
  return false;
}

// Closed wording is listed before open wording so phrases like "not open" and
// "no longer accepting" win over the bare "open"/"accepting" token.
const APPLICATION_CLOSED_PATTERN = /\b(?:not\s+(?:currently\s+|really\s+|actually\s+)?(?:open|accepting|taking|available|live)|no\s+longer\s+(?:open|accepting|taking|available|live)|(?:aren'?t|isn'?t|won'?t\s+be)\s+(?:open|accepting|taking|available|live)|(?:are|is|been|being)\s+(?:now\s+|officially\s+|currently\s+|fully\s+)?(?:closed?|shut(?:\s+down)?|ended?|over|done|paused?|full)|closed?|closing|shut(?:\s+down)?|shutting(?:\s+down)?|end(?:ed|ing)?|stop(?:ped|ping)?|halt(?:ed|ing)?|paus(?:ed|ing)|on\s+hold|full)\b/i;
const APPLICATION_OPEN_PATTERN = /\b(?:open(?:ed|ing)?|reopen(?:ed|ing)?|live|accepting|taking|available|apply\s+(?:now|today|here|below))\b/i;

function applicationSegments(text) {
  const normalized = String(text || '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[*_~`>#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return [];
  // For multi-line/embed content, keep sentences together so a caster-app line
  // cannot borrow "open"/"closed" wording from a different application type.
  const segments = normalized
    .split(/(?<=[.!?;])\s+/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (!segments.length) return [];
  const teamSegments = segments.filter((segment) => mentionsTeamApplications(segment));
  if (teamSegments.length) return teamSegments;
  return mentionsTeamApplications(normalized) ? [normalized] : [];
}

function detectApplicationStatus(text) {
  const segments = applicationSegments(text);
  if (!segments.length) return null;
  let status = null;
  for (const segment of segments) {
    const closed = APPLICATION_CLOSED_PATTERN.exec(segment);
    const open = APPLICATION_OPEN_PATTERN.exec(segment);
    if (!closed && !open) continue;
    if (closed && open) {
      // Whichever status phrase appears first in the sentence decides it.
      status = closed.index <= open.index ? 'closed' : 'open';
    } else {
      status = closed ? 'closed' : 'open';
    }
  }
  return status;
}

function isAnnouncementChannel(channelId, channelName, allowedIds) {
  const id = String(channelId || '');
  const name = String(channelName || '');
  if (allowedIds && allowedIds.has(id)) return true;
  return /^(?:team-)?announcements?$/i.test(name);
}

function isApplicationChannel(channelId, channelName, allowedIds) {
  const id = String(channelId || '');
  const name = String(channelName || '');
  if (allowedIds && allowedIds.has(id)) return true;
  if (isAnnouncementChannel(channelId, channelName, allowedIds)) return true;
  return /^applications?$/i.test(name);
}

/**
 * Analyze one Discord message from Sova. Returns any state changes to apply.
 * `currentSeasonNumber` prevents downgrading a newer season.
 */
function analyzeSovaMessage(input) {
  const data = input && typeof input === 'object' ? input : {};
  const authorId = String(data.authorId || '');
  const ownerId = String(data.sovaUserId || sovaUserId());
  const result = { season: null, applications: null, text: '' };
  if (!authorId || authorId !== ownerId) return result;
  const messageTimestamp = Number(data.messageTimestamp);
  const minTimestamp = Number(data.minTimestamp);
  if (Number.isFinite(messageTimestamp) && messageTimestamp > 0
    && Number.isFinite(minTimestamp) && minTimestamp > 0
    && messageTimestamp < minTimestamp) {
    return result;
  }

  const text = messageText(data.content, data.embeds);
  result.text = text;
  if (!text.trim()) return result;

  const channelId = String(data.channelId || '');
  const channelName = String(data.channelName || '');
  const announcementIds = data.seasonChannelIds instanceof Set
    ? data.seasonChannelIds
    : parseChannelList(data.seasonChannelIds, [...seasonChannelIds()]);
  const applicationIds = data.applicationChannelIds instanceof Set
    ? data.applicationChannelIds
    : parseChannelList(data.applicationChannelIds, [...applicationChannelIds()]);

  if (isAnnouncementChannel(channelId, channelName, announcementIds)) {
    const mentioned = parseSeasonMention(text);
    const current = Number(data.currentSeasonNumber);
    if (mentioned && (!Number.isFinite(current) || mentioned.seasonNumber > current)) {
      result.season = {
        ...mentioned,
        updatedAt: data.updatedAt || new Date().toISOString(),
        announcedBy: authorId,
        sourceMessageId: String(data.sourceMessageId || ''),
      };
    }
  }

  if (isApplicationChannel(channelId, channelName, applicationIds) && mentionsTeamApplications(text)) {
    const status = detectApplicationStatus(text);
    if (status) {
      result.applications = {
        status,
        updatedAt: data.updatedAt || new Date().toISOString(),
        announcedBy: authorId,
        sourceMessageId: String(data.sourceMessageId || ''),
      };
    }
  }

  return result;
}

module.exports = {
  SOVA_USER_ID,
  DEFAULT_ANNOUNCEMENT_CHANNEL_IDS,
  DEFAULT_APPLICATION_CHANNEL_IDS,
  toRoman,
  fromRoman,
  normalizeSeasonOverride,
  normalizeApplications,
  messageText,
  parseSeasonMention,
  mentionsTeamApplications,
  detectApplicationStatus,
  isAnnouncementChannel,
  isApplicationChannel,
  analyzeSovaMessage,
};
