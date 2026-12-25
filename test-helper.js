const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { nextCommand, restampForStartup, parseCommand, isFreshJoin } = require('./command-state');
const { STEAM_URI, isGorillaTagOutputRunning, gorillaTagRunning } = require('./game-control');
const rules = require('./autoref-rules');

(async () => {
  assert.strictEqual(STEAM_URI, 'steam://rungameid/1533390');

  assert.strictEqual(
    isGorillaTagOutputRunning('Gorilla Tag.exe                1234 Console                    1    100,000 K'),
    true,
  );
  assert.strictEqual(
    isGorillaTagOutputRunning('INFO: No tasks are running which match the specified criteria.'),
    false,
  );

  const set = nextCommand(1000, 'JOIN:ABCD:8:RED:BLUE:0:Seeding', 1500);
  assert.strictEqual(set.id, 1500);
  assert.strictEqual(set.command, '1500|JOIN:ABCD:8:RED:BLUE:0:Seeding');

  const bumped = nextCommand(1500, 'READY', 1500);
  assert.strictEqual(bumped.id, 1501, 'ids stay monotonic when clock does not move');

  const restamped = restampForStartup('1000|JOIN:ABCD:8:RED:BLUE:0:Seeding', 9000);
  assert.strictEqual(restamped.id, 9000);
  assert.strictEqual(restamped.command, '9000|JOIN:ABCD:8:RED:BLUE:0:Seeding');

  const alreadyNewer = restampForStartup('9500|JOIN:ABCD:8:RED:BLUE', 9000);
  assert.strictEqual(alreadyNewer.id, 9501, 'restamp never moves the id backwards');

  const noBody = restampForStartup('', 9000);
  assert.strictEqual(noBody.command, '9000|NONE');

  assert.deepStrictEqual(parseCommand('1000|join:ABCD:8:RED:BLUE'), {
    id: '1000',
    body: 'join:ABCD:8:RED:BLUE',
    verb: 'JOIN',
  });
  assert.strictEqual(parseCommand('1000|READY').verb, 'READY');
  assert.strictEqual(parseCommand('bad'), null);

  const now = 100000;
  assert.strictEqual(isFreshJoin(`${now}|JOIN:ABCD:8:RED:BLUE`, now), true);
  assert.strictEqual(isFreshJoin(`${now - 60000}|JOIN:ABCD:8:RED:BLUE`, now), true);
  assert.strictEqual(isFreshJoin(`${now - 60001}|JOIN:ABCD:8:RED:BLUE`, now), false);
  assert.strictEqual(isFreshJoin('42|JOIN:ABCD:8:RED:BLUE', now), false);
  assert.strictEqual(isFreshJoin(`${now}|START`, now), false);

  // ---------------------------------------------------------------- autoref rules / bans / webhook
  assert.ok(rules.BAN_REASONS.includes('Cheating'));
  assert.ok(rules.BAN_REASONS.includes('PSAing'));

  const roles = [
    { id: 'r1', name: 'Pure' },
    { id: 'r2', name: 'Fate' },
    { id: 'r3', name: 'Caster' },
    { id: 'r4', name: 'Team-Executive' },
    { id: 'r5', name: 'Team Player' },
    { id: 'r6', name: 'Party Hat Pirates' },
    { id: 'r7', name: 'Moderation Bot', managed: true },
  ];
  const members = [
    { id: '100001', username: 'john', globalName: 'John Doe', nick: 'PURE Johnny', roles: ['r1'], bot: false },
    { id: '100002', username: 'bob', globalName: '', nick: 'FATE Bob', roles: ['r2'], bot: false },
    { id: '100003', username: 'cast', globalName: 'Head Caster', nick: '', roles: ['r3'], bot: false },
    { id: '100004', username: 'exec', globalName: '', nick: '', roles: ['r4'], bot: false },
    { id: '100005', username: 'otherteam', globalName: '', nick: '', roles: ['r5', 'r6'], bot: false },
  ];
  const leagueData = { teams: [{ name: 'Pure', tag: 'PU' }, { name: 'FATE', tag: 'FA' }] };
  const fakeBan = {
    id: '100002',
    username: 'bob',
    aliases: ['bob', 'FATE Bob'],
    keys: [],
    reason: 'Cheating',
  };

  const doc = rules.buildRulesDocument({
    team1: 'pure',
    team2: 'fate',
    caster: true,
    roles,
    members,
    bans: [fakeBan],
    leagueData,
  });
  const docLines = doc.text.trim().split('\n');
  assert.strictEqual(doc.team1, 'Pure');
  assert.strictEqual(doc.team2, 'FATE');
  assert.ok(docLines.includes('TEAM\t1\tPure'));
  assert.ok(docLines.includes('TEAM\t2\tFATE'));
  assert.ok(docLines.includes('ROSTER\t1\tjohn'));
  assert.ok(docLines.includes('ROSTER\t1\tjohndoe'));
  assert.ok(docLines.includes('ROSTER\t1\tpurejohnny'));
  assert.ok(docLines.includes('ROSTER\t2\tbob'));
  assert.ok(docLines.includes('ROSTER\t2\tfatebob'));
  assert.ok(docLines.includes('BANNED\tbob'));
  assert.ok(docLines.includes('BANNED\tfatebob'));
  assert.ok(docLines.includes('STAFF\tcast'));
  assert.ok(docLines.includes('STAFF\texec'));
  assert.ok(!docLines.some((line) => line.includes('otherteam')), 'Team Player is not a staff bypass');
  assert.strictEqual(docLines[docLines.length - 1], 'END');
  assert.strictEqual(doc.bannedCount > 0, true);

  const noCaster = rules.buildRulesDocument({
    team1: 'Pure', team2: 'FATE', caster: false, roles, members, bans: [], leagueData,
  });
  assert.ok(!noCaster.text.includes('STAFF\t'));

  const missingRole = rules.buildRulesDocument({
    team1: 'Ghost Team', team2: 'FATE', caster: false, roles, members, bans: [], leagueData,
  });
  assert.strictEqual(missingRole.role1Missing, true);
  assert.ok(!missingRole.text.includes('ROSTER\t1\t'));
  assert.ok(missingRole.text.includes('ROSTER\t2\tbob'));

  // Ban member matching.
  const exactCandidates = rules.findMemberCandidates('john', members);
  assert.strictEqual(rules.pickBestCandidate(exactCandidates).id, '100001');
  const idCandidate = rules.findMemberCandidates('100002', members);
  assert.strictEqual(idCandidate[0].member.id, '100002');
  const ambiguousMembers = [
    { id: '100010', username: 'alex', globalName: 'Alex', nick: '', roles: [], bot: false },
    { id: '100011', username: 'alex2', globalName: 'Alex', nick: '', roles: [], bot: false },
  ];
  const ambiguous = rules.findMemberCandidates('Alex', ambiguousMembers);
  assert.strictEqual(rules.pickBestCandidate(ambiguous), null, 'equal exact matches stay ambiguous');
  const banCandidates = rules.findBanCandidates('bob', [fakeBan], members);
  assert.strictEqual(banCandidates[0].ban.id, '100002');

  // Room switch DM resolution and message formatting.
  assert.strictEqual(rules.resolveRoomMember('PURE Johnny', members, ['Pure', 'FATE']).id, '100001');
  assert.strictEqual(rules.resolveRoomMember('Random Unknown', members, ['Pure', 'FATE']), null);
  assert.strictEqual(rules.normalizeMatchType('bracket'), 'Bracket');
  assert.strictEqual(rules.normalizeMatchType(''), 'Seeding');
  const switchMessages = rules.buildRoomSwitchMessages({
    oldCode: 'ABCD', newCode: 'MMM7K2Q', team1: 'FATE', team2: 'Pure',
    flagged: 'FATE Bob', reason: 'banned', matchType: 'Bracket',
  }, 'MMM7K2Q');
  assert.ok(switchMessages.dm.includes('MMM7K2Q'));
  assert.ok(switchMessages.dm.includes('FATE Bob'));
  assert.ok(switchMessages.channel.includes('Bracket Match'));
  assert.ok(switchMessages.channel.includes('Old code: `ABCD`'));

  // Webhook exact format.
  const webhook = rules.formatMatchWebhook({
    matchType: 'Bracket', team1: 'FATE', team2: 'Pure',
    team1Score: 5, team2Score: 0, winnerTeam: 'FATE',
  });
  assert.strictEqual(webhook, '**Bracket Match**\n**FATE vs Pure**\n5-0\n||FATE wins!||');
  const seeding = rules.formatMatchWebhook({
    team1: 'Pure', team2: 'FATE', team1Score: 2, team2Score: 5, winnerTeam: '',
  });
  assert.strictEqual(seeding, '**Seeding Match**\n**Pure vs FATE**\n2-5\n||FATE wins!||');
  const payload = rules.buildWebhookPayload({ matchType: 'Seeding', team1: 'A', team2: 'B', team1Score: 5, team2Score: 1, winnerTeam: 'A' });
  assert.deepStrictEqual(payload.allowed_mentions, { parse: [] });

  // Webhook URL validation & masking (never show the token).
  assert.strictEqual(rules.isValidWebhookUrl('https://discord.com/api/webhooks/123456789012345678/abc_DEF-123'), true);
  assert.strictEqual(rules.isValidWebhookUrl('https://discordapp.com/api/webhooks/123/abc'), true);
  assert.strictEqual(rules.isValidWebhookUrl('http://discord.com/api/webhooks/123/abc'), false);
  assert.strictEqual(rules.isValidWebhookUrl('https://example.com/webhook'), false);
  const masked = rules.maskWebhookUrl('https://discord.com/api/webhooks/123456789012345678/secretTokenValue');
  assert.strictEqual(masked.includes('secretTokenValue'), false);
  assert.ok(masked.includes('123456789012345678'));

  // Invalid switch payload is rejected before any Discord call.
  const invalidSwitch = await rules.notifyRoomSwitch({ newCode: 'ABCD' });
  assert.strictEqual(invalidSwitch.ok, false);

  // Ban + settings persistence using temporary files.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoref-rules-'));
  try {
    process.env.AUTOREF_BANS_FILE = path.join(tmpDir, 'bans.json');
    process.env.AUTOREF_SETTINGS_FILE = path.join(tmpDir, 'settings.json');

    const dmSentIds = [];
    let channelPost = null;
    const switchResult = await rules.notifyRoomSwitch({
      oldCode: 'ABCD', newCode: 'MMM7K2Q', team1: 'FATE', team2: 'Pure',
      flagged: 'FATE Bob', reason: 'banned', matchType: 'Bracket',
      players: ['PURE Johnny', 'FATE Bob', 'Unknown Player'],
    }, {
      snapshot: { ok: true, roles, members },
      sendDirectMessage: async (id, text) => {
        dmSentIds.push(id);
        assert.ok(text.includes('MMM7K2Q'));
      },
      channelId: 'scrim-channel',
      postChannel: async (id, text) => { channelPost = { id, text }; },
    });
    assert.strictEqual(switchResult.ok, true);
    assert.strictEqual(switchResult.channelPosted, true);
    assert.deepStrictEqual(dmSentIds, ['100001'], 'DM only the non-flagged matched player');
    assert.strictEqual(switchResult.dmSkipped, 1);
    assert.strictEqual(channelPost.id, 'scrim-channel');
    assert.ok(channelPost.text.includes('MMM7K2Q'));
    assert.ok(channelPost.text.includes('FATE Bob'));

    const added = rules.addBan({
      member: members[0], reason: 'PSAing', note: 'test note', bannedBy: 'tester',
    });
    assert.strictEqual(added.saved, true);
    assert.strictEqual(rules.listBans().length, 1);
    assert.strictEqual(rules.findBanCandidates('PURE Johnny', rules.listBans(), members).length >= 1, true);
    assert.strictEqual(rules.removeBan('100001'), true);
    assert.strictEqual(rules.listBans().length, 0);

    assert.strictEqual(rules.setWebhookUrl('https://discord.com/api/webhooks/123456789012345678/token123'), true);
    const info = rules.describeWebhook();
    assert.strictEqual(info.configured, true);
    assert.strictEqual(info.source, 'saved');
    assert.strictEqual(info.masked.includes('token123'), false);
    assert.strictEqual(rules.clearWebhookUrl(), true);
    assert.strictEqual(rules.describeWebhook().configured, false);
  } finally {
    delete process.env.AUTOREF_BANS_FILE;
    delete process.env.AUTOREF_SETTINGS_FILE;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
  }

  const running = await gorillaTagRunning();
  assert.strictEqual(typeof running, 'boolean');

  console.log('PASS  helper game-control, command-state, rules, bans and webhook checks');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
