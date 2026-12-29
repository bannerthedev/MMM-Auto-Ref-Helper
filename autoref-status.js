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

function describeMatchState(raw) {
  const name = String(raw || '').toLowerCase();
  const map = {
    prematch: 'pre-match',
    waitingforready: 'waiting for ready',
    waitingforcolors: 'waiting for matching colors',
    roundstarting: 'round starting / countdown',
    verifyingtags: 'waiting for taggers on gazebo or table',
    roundlive: 'round live',
    roundover: 'round over',
    matchover: 'match over',
    deepcheckhold: 'deepcheck hold',
    idle: 'idle',
  };
  return map[name] || cleanText(raw, 40) || 'unknown';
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
    roundHalf: null,
    matchStage: '',
    matchHeartbeat: null,
    matchHeartbeatKey: '',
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

  let lastPublicKey = '';
  let lastPublicAt = 0;

  function addPublicEvent(category, message, atMs) {
    const text = cleanText(message, 140);
    if (!text) return;
    const atMsValue = atMs == null ? nowFn() : atMs;
    // Collapse repeated identical status lines (e.g. the plugin and agent both reporting the
    // same OBS/upload outcome) so the 12-item public feed keeps real progress visible.
    const key = category + '|' + text;
    if (key === lastPublicKey && Math.abs(atMsValue - lastPublicAt) < 20000) return;
    lastPublicKey = key;
    lastPublicAt = atMsValue;
    state.publicEvents.push({ at: iso(atMsValue), category, message: text });
    if (state.publicEvents.length > 40) state.publicEvents = state.publicEvents.slice(-40);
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
      state.roundHalf = null;
      state.matchStage = '';
      state.matchHeartbeat = null;
      state.matchHeartbeatKey = '';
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
      const recovered = /^error \(recovered\)\s*(.*)$/i.exec(message);
      if (recovered) {
        addPublicEvent('plugin', 'Recovered error: ' + cleanText(recovered[1], 110), nowMs);
        return;
      }
      const heartbeat = /^live heartbeat\s+(.*)$/i.exec(message);
      if (heartbeat) {
        addPublicEvent('plugin', 'Live: ' + cleanText(heartbeat[1], 120), nowMs);
        return;
      }
      const matchHeartbeat = /^match heartbeat\s+([A-Za-z]+)\s+round=(\d+)\s+half=(\d+)\s+players=(\d+)\/(\d+)(?:\s+timer=([\d.]+)s)?/i.exec(message);
      if (matchHeartbeat) {
        const phaseName = matchHeartbeat[1];
        const phaseKey = phaseName.toLowerCase();
        const round = Math.trunc(Number(matchHeartbeat[2]) || 0);
        const half = Math.trunc(Number(matchHeartbeat[3]) || 1);
        const players = Math.trunc(Number(matchHeartbeat[4]) || 0);
        const target = Math.trunc(Number(matchHeartbeat[5]) || 0) || state.targetPlayers || 0;
        const timerSeconds = matchHeartbeat[6] != null ? Number(matchHeartbeat[6]) : null;
        if (round) state.round = round;
        state.roundHalf = half;
        state.roomPlayers = players;
        if (target) state.targetPlayers = target;
        state.matchHeartbeat = {
          at: event.at,
          state: phaseName,
          round: round || null,
          half,
          players,
          targetPlayers: target,
          timerSeconds: Number.isFinite(timerSeconds) ? timerSeconds : null,
        };
        if (/^(matchover|deepcheckhold)$/.test(phaseKey)) {
          state.phase = 'complete';
        } else if (/^(prematch|waitingforready)$/.test(phaseKey)) {
          if (state.phase !== 'complete') state.phase = 'prematch';
        } else if (/^(waitingforcolors|roundstarting|verifyingtags|roundlive|roundover)$/.test(phaseKey)) {
          if (state.phase !== 'complete') state.phase = 'live';
        }
        // Keep the public feed for real state changes only; the latest heartbeat is always
        // available in snapshot().matchHeartbeat so a silent host is still obvious.
        const heartbeatKey = phaseKey + '|' + round + '|' + half;
        if (heartbeatKey !== state.matchHeartbeatKey) {
          state.matchHeartbeatKey = heartbeatKey;
          const where = round
            ? ` (round ${round}${half > 1 ? ` half ${half}` : ''})`
            : '';
          addPublicEvent('match',
            `State: ${describeMatchState(phaseName)}${where} — ${players}/${target} players`, nowMs);
        }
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
      const header = /^round\s+(\d+)(?:\s+half\s+(\d+))?\b\s*(.*)$/i.exec(message);
      if (!header) {
        if (/^Waiting on the gazebo roof or table for:\s*/i.test(message)) {
          const detail = message.replace(/^Waiting on the gazebo roof or table for:\s*/i, '');
          if (state.phase !== 'complete') state.phase = 'live';
          addPublicEvent('round', `Waiting for taggers: ${detail}`, nowMs);
        } else if (/^color wait:\s*/i.test(message)) {
          const detail = message.replace(/^color wait:\s*/i, '');
          addPublicEvent('round', `Color codes: ${detail}`, nowMs);
        } else if (/^tagger wait detail:/i.test(message)) {
          // Detailed per-tagger positions stay in the cloud log, not the short public feed.
        } else if (/^No\s+.+\s+players named with the team name/i.test(message)) {
          addPublicEvent('round', message, nowMs);
        } else if (message) {
          addPublicEvent('round', message, nowMs);
        }
        return;
      }

      const roundNo = Math.trunc(Number(header[1]) || 0);
      const halfNo = header[2] ? Math.trunc(Number(header[2]) || 1) : 1;
      const rest = cleanText(header[3], 140);
      state.round = roundNo;
      state.roundHalf = halfNo;
      if (state.phase !== 'complete') state.phase = 'live';
      const label = header[2] ? `Round ${roundNo} half ${halfNo}` : `Round ${roundNo}`;

      if (/^waiting for matching team color codes/i.test(rest)) {
        state.matchStage = 'colors';
        addPublicEvent('round', `${label}: waiting for matching color codes`, nowMs);
      } else if (/^team color codes matched/i.test(rest)) {
        state.matchStage = 'colors';
        addPublicEvent('round', `${label}: color codes matched`, nowMs);
      } else if (/^color check released/i.test(rest)) {
        addPublicEvent('round', `${label}: color check released (${rest.replace(/^color check released\s*/i, '') || 'unreadable colors'})`, nowMs);
      } else if (/^released (without a tagger position match|with the tag check unresolved)/i.test(rest)) {
        addPublicEvent('round', `${label}: ${rest}`, nowMs);
      } else if (/^ready; starting countdown/i.test(rest)) {
        state.matchStage = 'countdown';
        addPublicEvent('round', `${label}: taggers ready — starting countdown`, nowMs);
      } else if (/^released; runners run/i.test(rest)) {
        state.matchStage = 'live';
        addPublicEvent('round', `${label}: live — runners run / taggers tag`, nowMs);
      } else if (/^(ready; runners run|released;)/i.test(rest)) {
        state.matchStage = 'live';
        addPublicEvent('round', `${label}: live — runners run / taggers tag`, nowMs);
      } else if (/^complete:\s*/i.test(rest)) {
        state.matchStage = 'half-complete';
        addPublicEvent('round', `${label} complete: ${rest.replace(/^complete:\s*/i, '')}`, nowMs);
      } else if (/^tied; replaying/i.test(rest)) {
        state.matchStage = 'tied';
        addPublicEvent('round', `Round ${roundNo} tied; replaying`, nowMs);
      } else if (rest) {
        addPublicEvent('round', `${label}: ${rest}`, nowMs);
      } else {
        addPublicEvent('round', `${label} ready`, nowMs);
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
      const cheatMessage = cleanText(message, 160);
      const finding = /^(.+?)\s*\[([^\]]+)\]$/.exec(cheatMessage);
      if (finding && !/^(OBS|clip|capture|trying|recording|captured|cheat)\b/i.test(cheatMessage)) {
        addPublicEvent('cheat',
          `Suspicious activity detected: ${cleanText(finding[1], 40)} [${cleanText(finding[2], 60)}]`, nowMs);
        return;
      }
      if (/^trying OBS replay/i.test(cheatMessage)) {
        addPublicEvent('cheat', 'Cheat evidence: saving OBS Replay Buffer clip', nowMs);
      } else if (/^OBS replay clip saved/i.test(cheatMessage) ||
                 /^OBS replay saved/i.test(cheatMessage) ||
                 /^OBS clip uploaded/i.test(cheatMessage)) {
        addPublicEvent('cheat', 'Cheat evidence: OBS clip saved; uploading to admins', nowMs);
      } else if (/^OBS (replay (unavailable|timeout)|alert error)/i.test(cheatMessage)) {
        addPublicEvent('cheat', 'OBS replay unavailable; using in-game evidence clip', nowMs);
      } else if (/^recording\b/i.test(cheatMessage)) {
        // Intermediate capture start: keep the public feed readable.
      } else if (/^captured\b/i.test(cheatMessage)) {
        addPublicEvent('cheat', 'In-game evidence clip captured; uploading to admins', nowMs);
      } else if (/^clip uploaded/i.test(cheatMessage)) {
        addPublicEvent('cheat', 'Suspicious clip sent to admins for review', nowMs);
      } else if (/^(clip upload failed|clip upload dropped|capture failed|OBS clip upload failed|OBS clip failed)/i.test(cheatMessage)) {
        addPublicEvent('cheat', `Evidence clip failed: ${cheatMessage}`, nowMs);
      } else {
        addPublicEvent('cheat', `Cheat monitor: ${cheatMessage}`, nowMs);
      }
      return;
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
      roundHalf: state.roundHalf,
      stage: state.matchStage || null,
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
      matchHeartbeat: state.matchHeartbeat ? { ...state.matchHeartbeat } : null,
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
