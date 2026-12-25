// Monotonic command ids and the startup re-stamp used after auto-launching Gorilla Tag.

function nextCommand(lastId, body, nowMs) {
  const id = Math.max(Number(lastId) + 1, Number(nowMs));
  return { id, command: `${id}|${body}` };
}

/**
 * Re-stamp the active command at the moment the freshly launched game first polls.
 * The body (for example JOIN:CODE:...) is preserved; only the timestamp id moves to now.
 */
function restampForStartup(command, nowMs) {
  const text = String(command || '');
  const bar = text.indexOf('|');
  const body = bar >= 0 ? text.slice(bar + 1) : 'NONE';
  const oldId = bar >= 0 ? Number(text.slice(0, bar)) : NaN;
  const now = Number(nowMs);
  const id = Number.isFinite(oldId) && oldId > 0 ? Math.max(oldId + 1, now) : now;
  return { id, command: `${id}|${body}` };
}

/**
 * Parse "<id>|<body>" into its id, body and upper-cased verb.
 * Returns null for an empty or malformed command.
 */
function parseCommand(command) {
  const text = String(command || '').trim();
  const bar = text.indexOf('|');
  if (bar <= 0) return null;

  const id = text.slice(0, bar).trim();
  const body = text.slice(bar + 1).trim();
  if (!id || !body) return null;

  const colon = body.indexOf(':');
  const verb = (colon >= 0 ? body.slice(0, colon) : body).trim().toUpperCase();
  if (!verb) return null;

  return { id, body, verb };
}

/** True when a JOIN id was issued recently enough to justify opening Gorilla Tag. */
function isFreshJoin(command, nowMs, windowMs = 60000) {
  const parsed = parseCommand(command);
  if (!parsed || parsed.verb !== 'JOIN') return false;

  const issued = Number(parsed.id);
  if (!Number.isFinite(issued) || windowMs <= 0) return false;

  const age = Number(nowMs) - issued;
  return age >= -5000 && age <= windowMs;
}

module.exports = { nextCommand, restampForStartup, parseCommand, isFreshJoin };
