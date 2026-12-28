// Gorilla Tag Auto Ref - Discord bot (cloud side, e.g. Railway)
// Receives admin-only /autoref slash commands and serves the active command to the local
// AutoRef agent on the gaming PC. The agent then serves the plugin on 127.0.0.1:38471
// and launches Gorilla Tag when a JOIN command needs the game opened.
//
// Command format:
//   <id>|JOIN:<CODE>:<TARGET_PLAYERS>:<TEAM1>:<TEAM2>:<CASTER_1_OR_0>:<TYPE>
//   e.g. 1733350000000|JOIN:ABCD:8:RED:BLUE:0:Seeding
//   <id>|READY                 admin override: both teams ready
//   <id>|DEEPCHECK:<PLAYER>    queue a post-match deepcheck
//   <id>|DEEPCHECKDONE         deepcheck finished; Auto Ref stays in the room
//   <id>|START                 force-start the pre-match sequence
//   <id>|NONE                  initial value; the mod ignores it

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { nextCommand } = require('./command-state');
const league = require('./league');
const autorefRules = require('./autoref-rules');
const liveLeague = require('./live-league');
const announcementSync = require('./announcement-sync');
const bracketSync = require('./bracket-sync');
const { createStatusTracker } = require('./autoref-status');
const { handleSiteApi } = require('./site-api');

// Always read the .env next to this file, and let it OVERRIDE any DISCORD_TOKEN already set in Windows.
const ENV_PATH = path.join(__dirname, '.env');
const tokenFromSystem = process.env.DISCORD_TOKEN;
require('dotenv').config({ path: ENV_PATH, override: true, quiet: true });

checkEnvFile();

const http = require('http');
const {
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js');

// ---------------------------------------------------------------- config

// Tolerate common copy/paste mistakes: surrounding quotes, spaces, or a "Bot " prefix.
const TOKEN = (process.env.DISCORD_TOKEN || '')
  .trim()
  .replace(/^['"]|['"]$/g, '')
  .replace(/^Bot\s+/i, '')
  .trim();
const GUILD_ID = process.env.GUILD_ID || ''; // set for instant command registration in one server
const AGENT_TOKEN = (process.env.AGENT_TOKEN || '').trim();
const HOST = '0.0.0.0'; // Railway must bind all interfaces; the agent authenticates with AGENT_TOKEN
const PORT = Number(process.env.PORT) || 38471;
const MOD_ONLINE_WINDOW_MS = 5000; // agent polls every 1 s; no poll for 5 s = agent offline

const BASE_PLAYERS = { '1v1': 2, '2v2': 4, '3v3': 6, '4v4': 8 };
const MAX_NAME_LENGTH = 24;

const autorefTracker = createStatusTracker({ onlineWindowMs: MOD_ONLINE_WINDOW_MS });

describeToken(TOKEN);

if (!TOKEN) {
  console.error('Missing DISCORD_TOKEN. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

// ---------------------------------------------------------------- startup checks (never print the token)

function checkEnvFile() {
  if (process.env.RAILWAY_ENVIRONMENT) {
    console.log('[config] Running on Railway; using environment variables.');
    return;
  }

  if (!fs.existsSync(ENV_PATH)) {
    console.error(`[config] No .env file at ${ENV_PATH}`);
    for (const wrong of ['.env.txt', 'env', 'env.txt', '.env.example']) {
      if (fs.existsSync(path.join(__dirname, wrong))) {
        console.error(`[config] Found "${wrong}" instead. Rename it to exactly ".env" ` +
                      '(turn on File name extensions in Explorer to see the real name).');
      }
    }
  } else {
    console.log(`[config] Using ${ENV_PATH}`);
  }

  if (tokenFromSystem) {
    console.warn('[config] A DISCORD_TOKEN Windows environment variable is also set. The .env value is used instead.');
    console.warn('[config] To remove it: System Properties > Environment Variables, or in PowerShell: ' +
                 '[Environment]::SetEnvironmentVariable("DISCORD_TOKEN", $null, "User")');
  }
}

function describeToken(t) {
  if (!t) return;
  const parts = t.split('.');
  const shape = `${t.length} characters, ${parts.length} part(s) separated by dots`;

  if (/^\d+$/.test(t)) {
    console.error(`[config] DISCORD_TOKEN is only digits (${shape}). That is an ID, not the bot token.`);
  } else if (parts.length !== 3) {
    console.error(`[config] DISCORD_TOKEN has ${shape}. A bot token has exactly 3 parts (2 dots). ` +
                  'You probably copied the Client Secret or Public Key.');
  } else if (/[^A-Za-z0-9_.-]/.test(t)) {
    console.error(`[config] DISCORD_TOKEN contains spaces or unusual characters (${shape}). Re-copy it on one line.`);
  } else {
    console.log(`[config] DISCORD_TOKEN looks like a bot token (${shape}).`);
  }
}

// ---------------------------------------------------------------- command state

// Ids start from the current time so they never repeat across bot restarts.
let lastId = Date.now();
let currentCommand = `${lastId}|NONE`;

function setCommand(body) {
  const next = nextCommand(lastId, body, Date.now());
  lastId = next.id;
  currentCommand = next.command;
  autorefTracker.setCommand(currentCommand);
  console.log(`[command] ${currentCommand}`);
  return currentCommand;
}

function agentIsOnline() {
  return autorefTracker.agentOnline();
}

function modIsOnline() {
  return autorefTracker.modOnline();
}

function statusNote() {
  if (!AGENT_TOKEN) {
    return '\n⚠️ AGENT_TOKEN is not set on the bot; the local AutoRef agent cannot connect.';
  }
  if (!autorefTracker.agentOnline()) {
    return '\n⚠️ Local AutoRef agent has not checked in — is the host PC online and `node agent.js` running?';
  }
  if (!autorefTracker.modOnline()) {
    return autorefTracker.gameRunning()
      ? '\n⏳ Agent online; waiting for the AutoRef plugin to check in.'
      : '\n🚀 Agent online — Gorilla Tag will launch when the command is picked up.';
  }
  return '';
}

function bearerMatches(header) {
  if (!AGENT_TOKEN) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header || '');
  if (!m) return false;
  const provided = Buffer.from(m[1].trim());
  const expected = Buffer.from(AGENT_TOKEN);
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

/** Players in the match + caster (if any) + the Auto Ref bot itself. */
function targetPlayers(style, caster) {
  return BASE_PLAYERS[style] + (caster === 'Yes' ? 1 : 0) + 1;
}

// ---------------------------------------------------------------- HTTP server for the mod

function handleAgentHttp(req, res) {
  const url = new URL(req.url || '/', 'http://localhost');
  const path = url.pathname;

  if (req.method === 'GET' && (path === '/agent/command' || path === '/command')) {
    if (!AGENT_TOKEN) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('AGENT_TOKEN is not configured');
      return;
    }
    if (!bearerMatches(req.headers.authorization)) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Unauthorized');
      return;
    }

    autorefTracker.noteAgentPoll({
      game: url.searchParams.get('game') === '1',
      mod: url.searchParams.get('mod') === '1',
    });

    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(currentCommand);
    return;
  }

  if (req.method === 'POST' && path === '/agent/diagnostic') {
    if (!AGENT_TOKEN) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('AGENT_TOKEN is not configured');
      return;
    }
    if (!bearerMatches(req.headers.authorization)) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Unauthorized');
      return;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 160 * 1024) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Diagnostic report is too large.');
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').replace(/\r\n/g, '\n');
      for (const line of text.split('\n')) console.log('[diag] ' + line);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Diagnostic received.');
    });
    req.on('error', () => {
      try { res.destroy(); } catch { }
    });
    return;
  }

  if (req.method === 'POST' && path === '/agent/event') {
    if (!AGENT_TOKEN) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('AGENT_TOKEN is not configured');
      return;
    }
    if (!bearerMatches(req.headers.authorization)) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Unauthorized');
      return;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8 * 1024) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Event is too large.');
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .trim()
        .slice(0, 400);
      if (text) console.log('[event] ' + text);
      if (text) autorefTracker.noteEvent(text);
      res.writeHead(204);
      res.end();
    });
    req.on('error', () => {
      try { res.destroy(); } catch { }
    });
    return;
  }

  if (req.method === 'GET' && path === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(
      `AutoRef cloud bot running.\n` +
      `Agent online: ${agentIsOnline()}\n` +
      `Game running: ${autorefTracker.gameRunning()}\n` +
      `Mod online: ${modIsOnline()}\n`,
    );
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

const server = http.createServer((req, res) => {
  handleSiteApi(req, res, {
    getClient: () => client,
    getStatus: () => ({
      agentOnline: agentIsOnline(),
      gameRunning: autorefTracker.gameRunning(),
      modOnline: modIsOnline(),
      autoref: autorefTracker.snapshot(),
    }),
    getAutorefStatus: () => autorefTracker.snapshot(),
  })
    .then((handled) => {
      if (!handled) handleAgentHttp(req, res);
    })
    .catch((err) => {
      console.error('[http] Request failed:', err);
      if (res.headersSent) { res.end(); return; }
      res.writeHead(err && err.status ? err.status : 500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err && err.message ? err.message : 'Internal server error.' }));
    });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Close the other program (or another copy of this bot) and try again.`);
  } else {
    console.error('HTTP server error:', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  if (!AGENT_TOKEN) {
    console.warn('[agent] AGENT_TOKEN is not set; the local agent endpoint will return 503.');
  }
  console.log(`[http] Cloud bot listening on ${HOST}:${PORT}; agent endpoint /agent/command`);
});

// ---------------------------------------------------------------- Discord

const autorefCommand = new SlashCommandBuilder()
  .setName('autoref')
  .setDescription('Control the Gorilla Tag Auto Ref')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addSubcommand((sub) =>
    sub
      .setName('code')
      .setDescription('Send the Auto Ref to a private room; the match starts when the lobby is full')
      .addStringOption((opt) =>
        opt.setName('code').setDescription('Private room code').setRequired(true).setMinLength(1).setMaxLength(12),
      )
      .addStringOption((opt) =>
        opt
          .setName('style')
          .setDescription('Match format')
          .setRequired(true)
          .addChoices(
            { name: '1v1', value: '1v1' },
            { name: '2v2', value: '2v2' },
            { name: '3v3', value: '3v3' },
            { name: '4v4', value: '4v4' },
          ),
      )
      .addStringOption((opt) =>
        opt
          .setName('caster')
          .setDescription('Is a caster joining the lobby?')
          .setRequired(true)
          .addChoices({ name: 'Yes', value: 'Yes' }, { name: 'No', value: 'No' }),
      )
      .addStringOption((opt) =>
        opt
          .setName('team1')
          .setDescription('Team 1 name (players put it at the start of their in-game name)')
          .setRequired(true)
          .setMaxLength(MAX_NAME_LENGTH),
      )
      .addStringOption((opt) =>
        opt
          .setName('team2')
          .setDescription('Team 2 name (players put it at the start of their in-game name)')
          .setRequired(true)
          .setMaxLength(MAX_NAME_LENGTH),
      )
      .addStringOption((opt) =>
        opt
          .setName('type')
          .setDescription('Match type for the result webhook')
          .setRequired(false)
          .addChoices(
            { name: 'Seeding Match', value: 'Seeding' },
            { name: 'Bracket Match', value: 'Bracket' },
          ),
      ),
  )
  .addSubcommand((sub) =>
    sub.setName('ready').setDescription('Override: skip the gazebo wait and start the match immediately'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('deepcheck')
      .setDescription('Queue a post-match deepcheck for a player')
      .addStringOption((opt) =>
        opt.setName('player').setDescription('Player to deepcheck').setRequired(true).setMaxLength(MAX_NAME_LENGTH),
      ),
  )
  .addSubcommand((sub) =>
    sub.setName('deepcheckdone').setDescription('Deepcheck finished: the Auto Ref stays in the room'),
  )
  .addSubcommand((sub) =>
    sub.setName('start').setDescription('Force-start the pre-match sequence now'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('ban')
      .setDescription('Ban a player from Auto Ref matches (banned players are removed from rooms)')
      .addStringOption((opt) =>
        opt
          .setName('player')
          .setDescription('Discord username, display name, nickname or user ID')
          .setRequired(true)
          .setMaxLength(100),
      )
      .addStringOption((opt) =>
        opt
          .setName('reason')
          .setDescription('Why the player is banned')
          .setRequired(true)
          .addChoices(...autorefRules.BAN_REASONS.map((reason) => ({ name: reason, value: reason }))),
      )
      .addStringOption((opt) =>
        opt
          .setName('note')
          .setDescription('Optional staff note')
          .setRequired(false)
          .setMaxLength(200),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('unban')
      .setDescription('Remove a player from the Auto Ref ban list')
      .addStringOption((opt) =>
        opt
          .setName('player')
          .setDescription('Discord username or user ID')
          .setRequired(true)
          .setMaxLength(100),
      ),
  )
  .addSubcommand((sub) =>
    sub.setName('bans').setDescription('Show the Auto Ref ban list'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('webhook')
      .setDescription('Set or show the match result webhook (Discord webhook URL)')
      .addStringOption((opt) =>
        opt
          .setName('url')
          .setDescription('Discord webhook URL; leave empty to show status, or "clear" to remove')
          .setRequired(false)
          .setMaxLength(300),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('league')
      .setDescription('Show MMM league data: season, teams, standings, bracket')
      .addStringOption((opt) =>
        opt
          .setName('view')
          .setDescription('Which league view to show')
          .setRequired(false)
          .addChoices(
            { name: 'Overview', value: 'overview' },
            { name: 'Teams', value: 'teams' },
            { name: 'Standings', value: 'standings' },
            { name: 'Bracket', value: 'bracket' },
            { name: 'Bracket points', value: 'bracketpoints' },
          ),
      ),
  );

const commands = [autorefCommand.toJSON()];

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

// Never let replayed or historical messages (for example an old Sova post that
// only mentions planning a future season) switch the live season/app status.
const BOT_STARTED_AT = Date.now();
const ANNOUNCEMENT_GRACE_MS = 10 * 60 * 1000;

let scheduleChannelId = '';
let bracketRefreshTimer = null;
let bracketFetchInFlight = null;

function bracketRefreshIntervalMs() {
  const configured = Number(process.env.BRACKET_REFRESH_MS);
  if (Number.isFinite(configured) && configured > 0) return Math.max(30000, configured);
  return 5 * 60 * 1000;
}

function bracketFetchTimeoutMs() {
  const configured = Number(process.env.BRACKET_FETCH_TIMEOUT_MS);
  if (Number.isFinite(configured) && configured > 0) return Math.min(60000, Math.max(2000, configured));
  return 15000;
}

async function refreshBracketData(url) {
  const target = bracketSync.cleanUrl(url) || '';
  if (!target || !bracketSync.isBracketHqUrl(target)) return null;
  if (bracketFetchInFlight && bracketFetchInFlight.url === target) {
    return bracketFetchInFlight.promise;
  }
  const promise = (async () => {
    try {
      const parsed = await bracketSync.fetchBracketPage(target, { timeoutMs: bracketFetchTimeoutMs() });
      const result = liveLeague.applyBracketData(target, parsed);
      if (result && result.applied) {
        console.log(`[bracket] Synced ${parsed.title || 'bracket'} from ${target}.`);
      }
      return result;
    } catch (err) {
      console.warn(`[bracket] Could not sync bracket page ${target}:`, err && err.message ? err.message : err);
      return null;
    }
  })();
  bracketFetchInFlight = { url: target, promise };
  try {
    return await promise;
  } finally {
    if (bracketFetchInFlight && bracketFetchInFlight.promise === promise) bracketFetchInFlight = null;
  }
}

async function findScheduleChannel(discordClient) {
  const configuredId = bracketSync.configuredChannelId();
  if (configuredId) {
    try {
      const channel = await discordClient.channels.fetch(configuredId);
      if (channel) return channel;
    } catch (err) {
      console.warn(`[bracket] Could not fetch configured game-schedules channel ${configuredId}:`, err.message);
    }
  }
  const guildId = GUILD_ID || (discordClient.guilds.cache.size ? discordClient.guilds.cache.firstKey() : '');
  const cached = discordClient.channels.cache.find((channel) => channel
    && bracketSync.matchesScheduleChannelName(channel.name)
    && (!guildId || channel.guildId === guildId));
  if (cached) return cached;

  if (guildId) {
    try {
      const guild = discordClient.guilds.cache.get(guildId) || await discordClient.guilds.fetch(guildId);
      const channels = await guild.channels.fetch();
      const byName = channels.find((channel) => channel && bracketSync.matchesScheduleChannelName(channel.name));
      if (byName) return byName;
      const fallbackId = bracketSync.fallbackChannelId();
      if (fallbackId) {
        const fallback = channels.get(fallbackId) || await discordClient.channels.fetch(fallbackId).catch(() => null);
        if (fallback) return fallback;
      }
    } catch (err) {
      console.warn('[bracket] Could not search guild channels for game-schedules:', err.message);
    }
  }
  const fallbackId = bracketSync.fallbackChannelId();
  if (fallbackId) {
    try {
      const fallback = await discordClient.channels.fetch(fallbackId);
      if (fallback) return fallback;
    } catch (err) {
      console.warn(`[bracket] Could not fetch fallback game-schedules channel ${fallbackId}:`, err.message);
    }
  }
  return null;
}

async function refreshBracketLink(discordClient) {
  let activeUrl = '';
  try {
    const channel = await findScheduleChannel(discordClient);
    if (!channel || !channel.messages || typeof channel.messages.fetch !== 'function') {
      console.warn('[bracket] game-schedules channel was not found; keeping the last saved bracket URL.');
    } else {
      scheduleChannelId = channel.id;
      const messages = await channel.messages.fetch({ limit: 50 });
      const latest = bracketSync.findLatestBracketMessage(messages);
      if (latest) {
        activeUrl = latest.url;
        const result = liveLeague.applyBracketLink(latest);
        if (result.applied) {
          console.log(`[bracket] Linked ${latest.url} from #${channel.name || 'game-schedules'} (message ${latest.messageId}).`);
        }
      }
    }
  } catch (err) {
    console.warn('[bracket] Could not refresh bracket URL from Discord:', err && err.message ? err.message : err);
  }
  if (!activeUrl) {
    const stats = liveLeague.getTeamStats();
    activeUrl = stats && stats.bracketLink ? stats.bracketLink.url : '';
  }
  if (activeUrl && bracketSync.isBracketHqUrl(activeUrl)) {
    await refreshBracketData(activeUrl);
  }
}

// Latest URL posted in #game-schedules (or GAME_SCHEDULES_CHANNEL_ID) becomes
// the live bracket link on the website.
client.on(Events.MessageCreate, async (message) => {
  if (!message) return;
  try {
    const messageChannelId = String(message.channelId || (message.channel && message.channel.id) || '');
    const isScheduleChannel = Boolean(
      (scheduleChannelId && messageChannelId === scheduleChannelId)
      || bracketSync.scheduleChannelFromMessage({
        channelId: messageChannelId,
        channelName: message.channel && message.channel.name,
        channel: message.channel,
      }),
    );
    if (isScheduleChannel) {
      const link = bracketSync.messageToLink(message, messageChannelId);
      if (link) {
        scheduleChannelId = scheduleChannelId || messageChannelId;
        const result = liveLeague.applyBracketLink(link);
        if (result.applied) {
          console.log(`[bracket] Linked ${link.url} from #game-schedules (message ${link.messageId}).`);
        }
        if (bracketSync.isBracketHqUrl(link.url)) {
          refreshBracketData(link.url);
        }
      }
    }
  } catch (err) {
    console.warn('[bracket] Could not sync bracket message:', err && err.message ? err.message : err);
  }

  if (!message.author || message.author.bot) return;
  try {
    const state = liveLeague.getTeamStats();
    const rawLeague = league.load();
    const currentSeasonNumber = Number(
      (state && state.season && state.season.seasonNumber)
      || (rawLeague && rawLeague.seasonNumber)
      || 0,
    );
    const analysis = announcementSync.analyzeSovaMessage({
      authorId: message.author.id,
      channelId: message.channel && message.channel.id,
      channelName: message.channel && message.channel.name,
      content: message.content || '',
      embeds: message.embeds || [],
      currentSeasonNumber,
      sourceMessageId: message.id,
      updatedAt: new Date(message.createdTimestamp || Date.now()).toISOString(),
      messageTimestamp: Number(message.createdTimestamp) || 0,
      minTimestamp: BOT_STARTED_AT - ANNOUNCEMENT_GRACE_MS,
    });
    if (analysis.season) {
      const result = liveLeague.applySeasonUpdate(analysis.season);
      if (result.applied) {
        console.log(`[announcement] Season switched to ${result.season.season} (${result.season.seasonNumber}) from message ${message.id}.`);
      }
    }
    if (analysis.applications) {
      const result = liveLeague.applyApplicationUpdate(analysis.applications);
      if (result.applied) {
        console.log(`[announcement] Team applications marked ${result.applications.status} from message ${message.id}.`);
      }
    }
  } catch (err) {
    console.warn('[announcement] Could not sync Sova announcement:', err && err.message ? err.message : err);
  }
});

client.once(Events.ClientReady, async (c) => {
  console.log(`[discord] Logged in as ${c.user.tag}`);
  try {
    if (GUILD_ID) {
      const guild = await c.guilds.fetch(GUILD_ID);
      await guild.commands.set(commands);
      console.log(`[discord] Registered /autoref in server "${guild.name}".`);
    } else {
      await c.application.commands.set(commands);
      console.log('[discord] Registered /autoref globally (can take up to an hour to appear). ' +
                  'Set GUILD_ID in .env for instant registration.');
    }
  } catch (err) {
    console.error('[discord] Failed to register slash commands:', err);
  }
  await refreshBracketLink(c);
  if (bracketRefreshTimer) clearInterval(bracketRefreshTimer);
  bracketRefreshTimer = setInterval(() => { refreshBracketLink(c); }, bracketRefreshIntervalMs());
  if (typeof bracketRefreshTimer.unref === 'function') bracketRefreshTimer.unref();
});

/**
 * Names travel in a ':'- and '|'-separated command string and are spoken by text-to-speech,
 * so strip separators and control characters and collapse whitespace.
 */
function cleanName(value) {
  return String(value || '')
    .replace(/[:|\r\n\t]/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH);
}

async function replyError(interaction, content) {
  await interaction.reply({ content, flags: MessageFlags.Ephemeral });
}

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'autoref') return;

  try {
    // Server-side check too: default permissions can be overridden in Server Settings > Integrations.
    if (!interaction.memberPermissions || !interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) {
      await replyError(interaction, 'Only server admins can control the Auto Ref.');
      return;
    }

    const agentNote = statusNote();

    const sub = interaction.options.getSubcommand();

    switch (sub) {
      case 'code': {
        const code = interaction.options.getString('code', true).trim().toUpperCase();
        const style = interaction.options.getString('style', true);
        const caster = interaction.options.getString('caster', true);
        const team1 = cleanName(interaction.options.getString('team1', true));
        const team2 = cleanName(interaction.options.getString('team2', true));
        const matchType = autorefRules.normalizeMatchType(interaction.options.getString('type') || 'Seeding');

        if (!/^[A-Z0-9]{1,12}$/.test(code)) {
          await replyError(interaction, 'Room codes can only contain letters and numbers (max 12).');
          return;
        }
        if (!(style in BASE_PLAYERS) || (caster !== 'Yes' && caster !== 'No')) {
          await replyError(interaction, 'Invalid style or caster option.');
          return;
        }
        if (!team1 || !team2) {
          await replyError(interaction, 'Both team names are required.');
          return;
        }
        if (team1.toUpperCase() === team2.toUpperCase()) {
          await replyError(interaction, 'Team 1 and Team 2 need different names.');
          return;
        }

        const target = targetPlayers(style, caster);

        // Acknowledge the interaction immediately: checking Discord roles on a large
        // guild can take longer than Discord's 3-second reply window.
        await interaction.deferReply();

        let liveLeagueData = null;
        try { liveLeagueData = await liveLeague.getLiveLeague(); } catch (err) { liveLeagueData = null; }
        const seasonInfo = league.seasonSummary(liveLeagueData || undefined);
        const seasonLine = seasonInfo
          ? `\n${seasonInfo.season} · ${seasonInfo.format} · first to ${seasonInfo.matchTarget} · ${seasonInfo.timeCap} round cap`
          : '';
        const activeNames = league.teamNames(liveLeagueData || undefined);
        let unknown = activeNames.length
          ? [team1, team2].filter((name) => !league.hasTeam(name, liveLeagueData || undefined))
          : [];
        if (unknown.length) {
          // Newly created Discord team roles are real teams even before the role cache
          // refreshes. Only fetch the role list (fast) instead of loading every member.
          const roles = await autorefRules.fetchFreshGuildRoles();
          if (roles) {
            unknown = unknown.filter((name) => !autorefRules.hasExactTeamRole(roles, name));
          }
        }
        // A real Discord team outside the Team Roles section (accepted above) becomes
        // a live team on the website too. Unknown names still get the warning.
        if (!unknown.length && liveLeagueData) {
          for (const name of [team1, team2]) {
            if (!league.hasTeam(name, liveLeagueData)) liveLeague.registerTeam(name);
          }
        }
        const rosterNote = unknown.length
          ? `\n⚠️ Not on the active team list: **${unknown.join('**, **')}** — check \`/autoref league view:teams\`.`
          : '';

        setCommand(`JOIN:${code}:${target}:${team1}:${team2}:${caster === 'Yes' ? 1 : 0}:${matchType}`);

        await interaction.editReply(
          `🦍 **Auto Ref joining room \`${code}\`**\n` +
          `**${team1}** vs **${team2}** · ${style} · Caster: **${caster}**\n` +
          `**${matchType} Match** starts automatically at **${target} players** ` +
          `(${BASE_PLAYERS[style]} players${caster === 'Yes' ? ' + 1 caster' : ''} + 1 Auto Ref). First to ${seasonInfo ? seasonInfo.matchTarget : 5}.` +
          seasonLine + rosterNote + agentNote,
        );
        return;
      }

      case 'league': {
        const view = interaction.options.getString('view') || 'overview';
        let live = null;
        try { live = await liveLeague.getLiveLeague(); } catch (err) { live = null; }
        await interaction.reply({ embeds: [league.buildLeagueEmbed(view, live || undefined)] });
        return;
      }

      case 'ready':
        setCommand('READY');
        await interaction.reply(`✅ Ready override: both teams marked ready, the match will begin.${agentNote}`);
        return;

      case 'deepcheck': {
        const player = cleanName(interaction.options.getString('player', true));
        if (!player) {
          await replyError(interaction, 'Player name is required.');
          return;
        }
        setCommand(`DEEPCHECK:${player}`);
        await interaction.reply(
          `🔍 Deepcheck queued for **${player}**. The Auto Ref will ask them to stay after the match ` +
          `and wait for \`/autoref deepcheckdone\`.${agentNote}`,
        );
        return;
      }

      case 'deepcheckdone':
        setCommand('DEEPCHECKDONE');
        await interaction.reply(`👋 Deepcheck done. The Auto Ref will stay in the room.${agentNote}`);
        return;

      case 'ban': {
        const query = interaction.options.getString('player', true).trim();
        const reason = interaction.options.getString('reason', true);
        const note = interaction.options.getString('note', false) || '';
        const snapshot = await autorefRules.loadGuildSnapshot();
        if (!snapshot.ok) {
          await replyError(interaction, `Could not load Discord members: ${snapshot.error || 'unknown error'}`);
          return;
        }
        const candidates = autorefRules.findMemberCandidates(query, snapshot.members);
        const member = autorefRules.pickBestCandidate(candidates);
        if (!member) {
          if (!candidates.length) {
            await replyError(interaction, `No Discord member found for **${query}**. Try their exact username or user ID.`);
          } else {
            const list = candidates.slice(0, 5)
              .map((entry) => `- **${entry.member.username || entry.member.id}** (${entry.member.id})`)
              .join('\n');
            await replyError(interaction, `Multiple members match **${query}**. Use their user ID:\n${list}`);
          }
          return;
        }
        const result = autorefRules.addBan({ member, reason, note, bannedBy: interaction.user.tag });
        const username = member.username || member.id;
        await interaction.reply(
          `Banned **${username}** (${member.id}) from Auto Ref matches.\n` +
          `Reason: **${result.ban.reason}**${result.ban.note ? `\nNote: ${result.ban.note}` : ''}` +
          (result.saved ? '' : '\nWarning: ban list could not be saved to disk; it is active until restart.'),
        );
        return;
      }

      case 'unban': {
        const query = interaction.options.getString('player', true).trim();
        const snapshot = await autorefRules.loadGuildSnapshot();
        const candidates = autorefRules.findBanCandidates(query, autorefRules.listBans(), snapshot.members);
        const picked = candidates.length && (candidates.length === 1 ||
          (candidates[0].score >= 600 && candidates[0].score > candidates[1].score))
          ? candidates[0].ban : null;
        if (!picked) {
          if (!candidates.length) {
            await replyError(interaction, `No ban found for **${query}**.`);
          } else {
            const list = candidates.slice(0, 5)
              .map((entry) => `- **${entry.ban.username || entry.ban.id}** (${entry.ban.id})`)
              .join('\n');
            await replyError(interaction, `Multiple bans match **${query}**. Use their user ID:\n${list}`);
          }
          return;
        }
        autorefRules.removeBan(picked.id);
        await interaction.reply(`Unbanned **${picked.username || picked.id}** (${picked.id}) from Auto Ref matches.`);
        return;
      }

      case 'bans': {
        const list = autorefRules.listBans()
          .slice()
          .sort((a, b) => String(b.bannedAt || '').localeCompare(String(a.bannedAt || '')));
        if (!list.length) {
          await interaction.reply({ content: 'No players are on the Auto Ref ban list.', flags: MessageFlags.Ephemeral });
          return;
        }
        const lines = list.slice(0, 40).map((ban) => {
          const who = ban.username || ban.globalName || ban.id;
          const note = ban.note ? ` - ${ban.note}` : '';
          return `- **${who}** (${ban.id}) - ${ban.reason || 'Other'}${note}`;
        });
        if (list.length > 40) lines.push(`...and ${list.length - 40} more`);
        await interaction.reply({
          content: `**Auto Ref ban list (${list.length})**\n${lines.join('\n')}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      case 'webhook': {
        const rawUrl = interaction.options.getString('url');
        if (rawUrl === null || rawUrl === undefined) {
          const info = autorefRules.describeWebhook();
          const lines = [
            `Match result webhook: **${info.configured ? 'configured' : 'not configured'}**` +
              (info.configured ? ` (${info.source})` : ''),
          ];
          if (info.configured) lines.push(`Target: ${info.masked}${info.valid ? '' : ' (invalid URL)'}`);
          else lines.push('Set it with `/autoref webhook url:<discord webhook URL>` or `MATCH_WEBHOOK_URL` on the host.');
          await interaction.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral });
          return;
        }
        const value = rawUrl.trim();
        if (/^(clear|off|none|reset)$/i.test(value)) {
          autorefRules.clearWebhookUrl();
          await interaction.reply({ content: 'Match result webhook cleared.', flags: MessageFlags.Ephemeral });
          return;
        }
        if (!autorefRules.isValidWebhookUrl(value)) {
          await replyError(interaction, 'That is not a valid Discord webhook URL. It should start with https://discord.com/api/webhooks/');
          return;
        }
        const saved = autorefRules.setWebhookUrl(value);
        const info = autorefRules.describeWebhook();
        await interaction.reply({
          content: `Match result webhook saved: ${info.masked}` +
            (saved ? '' : '\nWarning: the setting could not be written to disk; it is active until restart.'),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      case 'start':
        setCommand('START');
        await interaction.reply(`📣 Force-starting the pre-match sequence.${agentNote}`);
        return;

      default:
        await replyError(interaction, 'Unknown subcommand.');
    }
  } catch (err) {
    console.error('[discord] Error handling interaction:', err);
    const payload = { content: 'Something went wrong handling that command.', flags: MessageFlags.Ephemeral };
    if (interaction.replied || interaction.deferred) await interaction.followUp(payload).catch(() => {});
    else await interaction.reply(payload).catch(() => {});
  }
});

// Close everything gracefully instead of process.exit(), which can trip a libuv assertion on Windows.
function shutdown(code) {
  process.exitCode = code;
  client.destroy().catch(() => {});
  server.close();
}

if (process.env.API_ONLY === '1') {
  // Local check of the HTTP API without opening a second Discord gateway session.
  console.log('[discord] API_ONLY=1 — skipping Discord login.');
} else {
  client.login(TOKEN).catch((err) => {
    console.error('[discord] Login failed:', err.message);
    console.error('[discord] DISCORD_TOKEN must be the BOT token: Developer Portal -> your app -> Bot -> Reset Token.');
    console.error('[discord] Not the Application ID, Public Key, or OAuth2 Client Secret.');
    shutdown(1);
  });
}

process.on('SIGINT', () => shutdown(0));