// Tracks the live Auto Ref agent/plugin state for /health and /public/autoref.
//
// The cloud bot sees:
//   - the local agent polling /agent/command every second (game/mod flags),
//   - agent events forwarded from the plugin (/agent/event),
//   - commands queued from Discord (/autoref code, ready, deepcheck, ...).
//
// Everything exposed publicly is sanitized: room codes are never included and
// cheat/roster/speech events are reduced to safe summaries.

function cleanText(value, maxLength = 400) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function parseAgentEvent(raw, nowMs = Date.now()) {
  const text = cleanText(raw, 400);
  if (!text) return null;
  const match = /^([a-z][a-z0-9_-]{0,24}):\s*(.*)$/i.exec(text);
  const category = match ? match[1].toLowerCase() : 'event';
  const message = match ? match[2].trim() : text;
  return { at: iso(nowMs), category, message };
}

function parseCommandLine(command) {
  const raw = cleanText(command, 400);
  if (!raw) return null;
  const parts = raw.split('|');
  const id = parts.length > 1 ? parts.shift().trim() : '';
  const body = parts.join('|').trim();
  if (!body) return null;
  if (body.toUpperCase() === 'NONE') return { id, action: 'NONE' };
  if (body.startsWith('JOIN:')) {
    const fields = body.slice(5).split(':');
    return {
      id,
      action: 'JOIN',
      code: cleanText(fields[0], 24).toUpperCase(),
      targetPlayers: Math.max(0, Math.trunc(Number(fields[1]) || 0)),
      team1: cleanText(fields[2], 80),
      team2: cleanText(fields[3], 80),
      caster: fields[4] === '1' || /^(true|yes)$/i.test(String(fields[4] || '').trim()),
      matchType: cleanText(fields[5] || 'Seeding', 40) || 'Seeding',
    };
  }
  const colon = body.indexOf(':');
  if (colon === -1) return { id, action: body.toUpperCase(), detail: '' };
  return {
    id,
    action: body.slice(0, colon).trim().toUpperCase(),
    detail: cleanText(body.slice(colon + 1), 120),
  };
}

function parsePluginCommandEvent(message) {
  const m = /^JOIN\s+(\S+)\s*\|\s*(.+?)\s+vs\s+(.+?)\s*\|\s*target=(\d+)\s*\|\s*([^|]+?)(?:\s*\|\s*caster)?$/i.exec(message);
  if (!m) return null;
  return {
    code: cleanText(m[1], 24).toUpperCase(),
    team1: cleanText(m[2], 80),
    team2: cleanText(m[3], 80),
    targetPlayers: Math.max(0, Math.trunc(Number(m[4]) || 0)),
    matchType: cleanText(m[5], 40) || 'Seeding',
    caster: /\|\s*caster\s*$/i.test(message),
  };
}

function createStatusTracker(options = {}) {
  const onlineWindowMs = Number(options.onlineWindowMs) > 0 ? Number(options.onlineWindowMs) : 5000;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();

  const state = {
    lastPollAt: 0,
    gameRunning: false,
    modOnline: false,
    pluginVersion: '',
    session: null,
    phase: 'idle',
    roomPlayers: null,
    targetPlayers: 0,
    round: null,
    matchResult: null,
    lastCheatAt: 0,
    publicEvents: [],
    // Speech diagnostics get their own ring so cheat/roster noise cannot push them out.
    speechEvents: [],
    speech: {
      count: 0,
      lastAt: 0,
      last: '',
      sayCount: 0,
      transmitCount: 0,
      guardCount: 0,
      heartbeatCount: 0,
      errorCount: 0,
      lastPrewarm: '',
      lastSay: '',
      lastTransmit: '',
      lastGuard: '',
      lastHeartbeat: '',
      lastError: '',
    },
    lastEventAt: 0,
    lastCommandAt: 0,
  };

  function addPublicEvent(category, message, atMs) {
    const text = cleanText(message, 140);
    if (!text) return;
    state.publicEvents.push({ at: iso(atMs == null ? nowFn() : atMs), category, message: text });
    if (state.publicEvents.length > 30) state.publicEvents = state.publicEvents.slice(-30);
  }

  function addSpeechEvent(message, atMs) {
    const text = cleanText(message, 240);
    if (!text) return;
    const at = iso(atMs == null ? nowFn() : atMs);
    state.speechEvents.push({ at, message: text });
    if (state.speechEvents.length > 40) state.speechEvents = state.speechEvents.slice(-40);
    const s = state.speech;
    s.count += 1;
    s.lastAt = atMs == null ? nowFn() : atMs;
    s.last = text;
    if (/^prewarm\b/i.test(text)) {
      s.lastPrewarm = text;
    } else if (/^say\b/i.test(text)) {
      s.sayCount += 1;
      s.lastSay = text;
    } else if (/^transmit\b/i.test(text)) {
      s.transmitCount += 1;
      s.lastTransmit = text;
    } else if (/^guard\b/i.test(text)) {
      s.guardCount += 1;
      s.lastGuard = text;
    } else if (/^(heartbeat|clip end|clip stopped)\b/i.test(text)) {
      s.heartbeatCount += 1;
      s.lastHeartbeat = text;
    } else {
      // Anything else in the speech category is a failure/diagnostic warning.
      s.errorCount += 1;
      s.lastError = text;
    }
  }

  function speechSummary() {
    const s = state.speech;
    return {
      lastAt: s.lastAt ? iso(s.lastAt) : null,
      count: s.count,
      sayCount: s.sayCount,
      transmitCount: s.transmitCount,
      guardCount: s.guardCount,
      heartbeatCount: s.heartbeatCount,
      errorCount: s.errorCount,
      last: s.last || null,
      lastPrewarm: s.lastPrewarm || null,
      lastSay: s.lastSay || null,
      lastTransmit: s.lastTransmit || null,
      lastGuard: s.lastGuard || null,
      lastHeartbeat: s.lastHeartbeat || null,
      lastError: s.lastError || null,
    };
  }

  function agentOnline(nowMs = nowFn()) {
    return state.lastPollAt > 0 && nowMs - state.lastPollAt < onlineWindowMs;
  }

  function ensureSession(fields) {
    const at = iso(nowFn());
    if (!state.session) {
      state.session = {
        action: 'JOIN',
        team1: fields.team1 || '',
        team2: fields.team2 || '',
        caster: Boolean(fields.caster),
        matchType: fields.matchType || 'Seeding',
        targetPlayers: Number(fields.targetPlayers) || 0,
        queuedAt: at,
      };
    } else {
      if (fields.team1) state.session.team1 = fields.team1;
      if (fields.team2) state.session.team2 = fields.team2;
      if (fields.matchType) state.session.matchType = fields.matchType;
      if (fields.targetPlayers) state.session.targetPlayers = Number(fields.targetPlayers) || 0;
      if (fields.caster != null) state.session.caster = Boolean(fields.caster);
    }
    return state.session;
  }

  function noteAgentPoll(flags = {}) {
    state.lastPollAt = nowFn();
    state.gameRunning = Boolean(flags.game);
    state.modOnline = Boolean(flags.mod);
  }

  function setCommand(command) {
    const parsed = parseCommandLine(command);
    state.lastCommandAt = nowFn();
    if (!parsed) return;
    if (parsed.action === 'JOIN') {
      state.session = {
        action: 'JOIN',
        team1: parsed.team1,
        team2: parsed.team2,
        caster: parsed.caster,
        matchType: parsed.matchType,
        targetPlayers: parsed.targetPlayers,
        queuedAt: iso(state.lastCommandAt),
      };
      state.phase = 'queued';
      state.roomPlayers = null;
      state.round = null;
      state.matchResult = null;
      state.targetPlayers = parsed.targetPlayers;
      addPublicEvent('match', `Match queued: ${parsed.team1} vs ${parsed.team2} (${parsed.matchType})`, state.lastCommandAt);
    }
  }

  function noteEvent(raw) {
    const nowMs = nowFn();
    const event = parseAgentEvent(raw, nowMs);
    if (!event) return;
    state.lastEventAt = nowMs;
    const { category, message } = event;

    if (category === 'command') {
      const joined = parsePluginCommandEvent(message);
      if (joined) {
        ensureSession(joined);
        if (state.phase === 'queued') state.phase = 'joining';
      }
      return;
    }

    if (category === 'plugin') {
      const loaded = /^AutoRef\s+([\w.-]+)\s+loaded/i.exec(message);
      if (loaded) {
        state.pluginVersion = loaded[1];
        addPublicEvent('plugin', `AutoRef ${loaded[1]} loaded`, nowMs);
        return;
      }
      const renamed = /^Auto-named AutoRef as\s+(.+)$/i.exec(message);
      if (renamed) {
        addPublicEvent('plugin', `Auto-named as ${cleanText(renamed[1], 40)}`, nowMs);
        return;
      }
      const won = /^match won\s+(\d+)\s*-\s*(\d+)/i.exec(message);
      if (won) {
        const a = Math.trunc(Number(won[1]) || 0);
        const b = Math.trunc(Number(won[2]) || 0);
        state.phase = 'complete';
        state.round = null;
        const session = state.session;
        state.matchResult = {
          team1: session ? session.team1 : '',
          team2: session ? session.team2 : '',
          team1Score: a,
          team2Score: b,
          winnerTeam: session ? (a >= b ? session.team1 : session.team2) : '',
          matchType: session ? session.matchType : 'Seeding',
          endedAt: event.at,
          source: 'plugin',
        };
        addPublicEvent('plugin', session
          ? `Match complete: ${session.team1} ${a}-${b} ${session.team2}`
          : `Match complete: ${a}-${b}`, nowMs);
        return;
      }
      if (/^force-closing/i.test(message)) {
        if (state.phase === 'complete') state.phase = 'closing';
        addPublicEvent('plugin', 'Force-closing Gorilla Tag after match', nowMs);
        return;
      }
      return;
    }

    if (category === 'match') {
      if (/^full lobby/i.test(message)) {
        state.phase = 'prematch';
        addPublicEvent('match', 'Full lobby confirmed; starting pre-match instructions', nowMs);
        return;
      }
      if (/^pre-match instructions complete/i.test(message)) {
        state.phase = 'prematch';
        addPublicEvent('match', 'Pre-match instructions complete', nowMs);
        return;
      }
      if (/^match won/i.test(message)) {
        addPublicEvent('match', message, nowMs);
      }
      return;
    }

    if (category === 'round') {
      const round = /^round\s+(\d+)/i.exec(message);
      if (round) {
        state.round = Math.trunc(Number(round[1]) || 0);
        state.phase = 'live';
        addPublicEvent('round', `Round ${state.round} ready`, nowMs);
      }
      return;
    }

    if (category === 'room') {
      const inRoom = /^in room\s+\S+\s+\((\d+)\s*\/\s*(\d+)/i.exec(message);
      if (inRoom) {
        state.roomPlayers = Math.trunc(Number(inRoom[1]) || 0);
        state.targetPlayers = Math.trunc(Number(inRoom[2]) || 0) || state.targetPlayers;
        if (state.session && (state.phase === 'queued' || state.phase === 'joining' || state.phase === 'idle')) {
          state.phase = 'waiting';
        }
        addPublicEvent('room', `In room (${state.roomPlayers}/${state.targetPlayers} players)`, nowMs);
        return;
      }
      const players = /^players\s+(\d+)\s*\/\s*(\d+)/i.exec(message);
      if (players) {
        state.roomPlayers = Math.trunc(Number(players[1]) || 0);
        state.targetPlayers = Math.trunc(Number(players[2]) || 0) || state.targetPlayers;
        addPublicEvent('room', `Players ${state.roomPlayers}/${state.targetPlayers}`, nowMs);
        return;
      }
      if (/^left room/i.test(message)) {
        if (state.phase === 'live' || state.phase === 'joining' || state.phase === 'waiting') state.phase = 'joining';
        state.roomPlayers = null;
        addPublicEvent('room', 'Left room; joining new room', nowMs);
        return;
      }
      if (/^AFK kick disabled/i.test(message)) {
        addPublicEvent('room', 'Staying in room (AFK kick disabled)', nowMs);
      }
      return;
    }

    if (category === 'speech') {
      addSpeechEvent(message, nowMs);
      return;
    }

    if (category === 'cheat') {
      state.lastCheatAt = nowMs;
      addPublicEvent('cheat', 'Suspicious clip sent to admins for review', nowMs);
    }
  }

  function snapshot() {
    const nowMs = nowFn();
    const online = agentOnline(nowMs);
    const gameRunning = online && state.gameRunning;
    const modOnline = online && state.modOnline;
    let status = 'offline';
    if (online) {
      if (!gameRunning && !modOnline) status = 'waiting';
      else if (!modOnline) status = 'starting';
      else if (state.phase === 'live') status = 'live';
      else if (state.phase === 'prematch') status = 'prematch';
      else if (state.phase === 'complete' || state.phase === 'closing') status = 'complete';
      else if (state.session && (state.phase === 'queued' || state.phase === 'joining' || state.phase === 'waiting')) status = 'match';
      else status = 'idle';
    }
    const session = state.session ? {
      action: state.session.action,
      team1: state.session.team1 || '',
      team2: state.session.team2 || '',
      caster: Boolean(state.session.caster),
      matchType: state.session.matchType || 'Seeding',
      targetPlayers: state.targetPlayers || state.session.targetPlayers || 0,
      playersJoined: state.roomPlayers,
      round: state.round,
      phase: state.phase,
      queuedAt: state.session.queuedAt,
    } : null;
    const result = state.matchResult ? { ...state.matchResult } : null;
    const lastActivity = Math.max(state.lastPollAt, state.lastEventAt, state.lastCommandAt);
    return {
      ok: true,
      time: iso(nowMs),
      updatedAt: lastActivity ? iso(lastActivity) : iso(nowMs),
      online,
      agentOnline: online,
      gameRunning,
      modOnline,
      pluginVersion: state.pluginVersion || null,
      status,
      phase: state.phase,
      session,
      lastMatch: result,
      events: state.publicEvents.slice(-12).reverse(),
      speech: speechSummary(),
      speechEvents: state.speechEvents.slice(-40).reverse().map((e) => ({ at: e.at, message: e.message })),
    };
  }

  return {
    noteAgentPoll,
    setCommand,
    noteEvent,
    snapshot,
    agentOnline,
    gameRunning: () => agentOnline() && state.gameRunning,
    modOnline: () => agentOnline() && state.modOnline,
    pluginVersion: () => state.pluginVersion || null,
    phase: () => state.phase,
  };
}

module.exports = {
  createStatusTracker,
  parseAgentEvent,
  parseCommandLine,
  parsePluginCommandEvent,
};
