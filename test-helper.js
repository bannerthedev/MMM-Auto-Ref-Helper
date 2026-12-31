const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { nextCommand, restampForStartup, parseCommand, isFreshJoin } = require('./command-state');
const { STEAM_URI, isGorillaTagOutputRunning, gorillaTagRunning } = require('./game-control');
const rules = require('./autoref-rules');
const league = require('./league');
const liveLeague = require('./live-league');
const announcementSync = require('./announcement-sync');
const bracketSync = require('./bracket-sync');
const bracketPoints = require('./bracket-points');
const { createStatusTracker, parseAgentEvent, parseCommandLine } = require('./autoref-status');

// Keep site API tests isolated from the real data/ files (players, sessions, live league).
const siteTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmm-site-test-'));
process.env.PLAYER_STATS_FILE = path.join(siteTestDir, 'player-stats.json');
process.env.PLAYER_SESSIONS_FILE = path.join(siteTestDir, 'player-sessions.json');
process.env.TEAM_STATS_FILE = path.join(siteTestDir, 'team-stats.json');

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

  // Teams created as Discord roles are real teams even before league.json lists them.
  assert.strictEqual(rules.hasExactTeamRole(roles, 'pure'), true);
  assert.strictEqual(rules.hasExactTeamRole(roles, 'FATE'), true);
  assert.strictEqual(rules.hasExactTeamRole(roles, 'Party Hat Pirates'), true);
  assert.strictEqual(rules.hasExactTeamRole(roles, 'FAT'), false, 'no fuzzy match');
  assert.strictEqual(rules.hasExactTeamRole(roles, 'Team'), false);
  assert.strictEqual(rules.hasExactTeamRole([{ id: 'r7', name: 'Moderation Bot', managed: true }], 'Moderation Bot'), false);
  const newTeams = [
    { id: 't1', name: 'TEST' },
    { id: 't2', name: 'TEST1' },
  ];
  const newTeamMembers = [
    { id: '200001', username: 'alpha', globalName: '', nick: '', roles: ['t1'], bot: false },
    { id: '200002', username: 'beta', globalName: '', nick: '', roles: ['t2'], bot: false },
  ];
  assert.strictEqual(rules.hasExactTeamRole(newTeams, 'test1'), true);
  const newTeamDoc = rules.buildRulesDocument({
    team1: 'TEST', team2: 'TEST1', caster: false,
    roles: newTeams, members: newTeamMembers, bans: [], leagueData,
  });
  assert.strictEqual(newTeamDoc.role1Missing, false);
  assert.strictEqual(newTeamDoc.role2Missing, false);
  assert.ok(newTeamDoc.text.includes('ROSTER\t1\talpha'));
  assert.ok(newTeamDoc.text.includes('ROSTER\t2\tbeta'));

  // Discord display names that cannot be used in Gorilla Tag (e.g. "[クリスマス]バナー")
  // fall back to the Discord username's letters: "banner1234" matches in-game
  // "SOVRBANNER" (team tag + letters) and "SOVRBANNER1234" (letters + numbers).
  const bannerMember = {
    id: '300001', username: 'banner1234', globalName: '[クリスマス]バナー', nick: 'ソヴァ', roles: ['t1'], bot: false,
  };
  const displayNameRoles = [{ id: 't1', name: 'TEST' }, { id: 't2', name: 'TEST1' }];
  const displayNameMembers = [
    bannerMember,
    { id: '300002', username: 'stranger', globalName: 'Stranger', nick: '', roles: ['t2'], bot: false },
  ];
  assert.deepStrictEqual(rules.keyForms('banner1234'), ['banner1234', 'banner']);
  assert.deepStrictEqual(rules.keyForms('[クリスマス]バナー'), ['クリスマスバナー']);
  assert.ok(rules.memberKeys(bannerMember).includes('banner1234'));
  assert.ok(rules.memberKeys(bannerMember).includes('banner'));
  assert.ok(rules.memberKeys(bannerMember).includes('クリスマスバナー'));
  const displayDoc = rules.buildRulesDocument({
    team1: 'TEST', team2: 'TEST1', caster: false,
    roles: displayNameRoles, members: displayNameMembers, bans: [], leagueData,
  });
  assert.ok(displayDoc.text.includes('ROSTER\t1\tbanner1234'));
  assert.ok(displayDoc.text.includes('ROSTER\t1\tbanner'));
  assert.ok(displayDoc.text.includes('ROSTER\t1\tクリスマスバナー'));
  assert.strictEqual(rules.resolveRoomMember('SOVRBANNER', displayNameMembers, ['TEST', 'TEST1']).id, '300001');
  assert.strictEqual(rules.resolveRoomMember('SOVRBANNER1234', displayNameMembers, ['TEST', 'TEST1']).id, '300001');
  assert.strictEqual(rules.resolveRoomMember('BANNER', displayNameMembers, ['TEST', 'TEST1']).id, '300001');
  assert.strictEqual(rules.resolveRoomMember('TESTBANNER', displayNameMembers, ['TEST', 'TEST1']).id, '300001');
  assert.strictEqual(rules.resolveRoomMember('SomeoneElse', displayNameMembers, ['TEST', 'TEST1']), null);
  const displayBan = {
    id: '300001', username: 'banner1234', aliases: ['[クリスマス]バナー'], keys: ['banner1234'], reason: 'Cheating',
  };
  assert.strictEqual(rules.findBanCandidates('SOVRBANNER', [displayBan], displayNameMembers).length, 1);
  const displayBanDoc = rules.buildRulesDocument({
    team1: 'TEST', team2: 'TEST1', caster: false,
    roles: displayNameRoles, members: displayNameMembers, bans: [displayBan], leagueData,
  });
  assert.ok(displayBanDoc.text.includes('BANNED\tbanner'));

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

  const clipEncode = require('./clip-encode');

  // ---------------------------------------------------------------- cheating clip encoding
  {
    const w = 16, h = 16;
    const frameA = Buffer.alloc(w * h);
    const frameB = Buffer.alloc(w * h);
    for (let i = 0; i < w * h; i++) {
      frameA[i] = (i * 7 + 3) & 255;
      frameB[i] = (i * 13 + 91) & 255;
    }
    const gif = clipEncode.encodeGif([frameA, frameB], w, h, 5);
    assert.strictEqual(gif.slice(0, 6).toString('ascii'), 'GIF89a');
    assert.strictEqual(gif[gif.length - 1], 0x3b, 'GIF trailer');
    assert.ok(gif.includes(Buffer.from('NETSCAPE2.0', 'ascii')), 'looping extension');
    assert.strictEqual(clipEncode.RGB332_PALETTE.length, 768);
    // Full-size 640x360 RGB565 clip from the plugin is accepted by validation/encoding.
    const pluginW = 640, pluginH = 360;
    const pluginFrames = [];
    for (let f = 0; f < 2; f++) {
      const frame = Buffer.alloc(pluginW * pluginH * 2);
      for (let i = 0; i < pluginW * pluginH; i++) {
        const v = ((i + f * 37) * 131) & 0xffff;
        frame[i * 2] = v & 0xff;
        frame[i * 2 + 1] = v >> 8;
      }
      pluginFrames.push(frame);
    }
    clipEncode.validateFrames(pluginFrames, pluginW, pluginH, 'rgb565');
    assert.throws(() => clipEncode.validateFrames(pluginFrames, pluginW, pluginH), /wrong size/);
    // 640x360*80 RGB565 frames stay under the agent's 48 MiB raw-frame cap.
    assert.ok(640 * 360 * 2 * 80 <= 48 * 1024 * 1024);
    assert.ok(640 * 360 * 80 <= 24 * 1024 * 1024);
    const red565 = Buffer.alloc(w * h * 2);
    for (let i = 0; i < w * h; i++) { red565[i * 2] = 0x00; red565[i * 2 + 1] = 0xf8; }
    const redRgb = clipEncode.expandRgb565([red565], w, h);
    assert.strictEqual(redRgb.length, w * h * 3);
    assert.deepStrictEqual([redRgb[0], redRgb[1], redRgb[2]], [255, 0, 0]);
    const green565 = Buffer.alloc(w * h * 2);
    for (let i = 0; i < w * h; i++) { green565[i * 2] = 0xe0; green565[i * 2 + 1] = 0x07; }
    const greenRgb = clipEncode.expandRgb565([green565], w, h);
    assert.deepStrictEqual([greenRgb[0], greenRgb[1], greenRgb[2]], [0, 255, 0]);
    assert.throws(() => clipEncode.validateFrames(pluginFrames, pluginW, pluginH, 'rgb999'), /Unsupported/);
    // Legacy RGB332 frames still expand and encode to GIF for backwards compatibility.
    const pluginGif = clipEncode.encodeGif([frameA, frameB], w, h, 10);
    assert.ok(pluginGif.length > 200);
    assert.strictEqual(pluginGif[pluginGif.length - 1], 0x3b);
    assert.throws(() => clipEncode.encodeGif([Buffer.alloc(4)], w, h, 5), /wrong size/);
    assert.throws(() => clipEncode.validateFrames([frameA], 17, 16), /dimensions/);
    assert.strictEqual(clipEncode.expandRgb332([frameA], w, h).length, w * h * 3);
    // The agent must never fall back to GIF when FFmpeg is unavailable.
    await assert.rejects(
      () => clipEncode.encodeClip([frameA], w, h, 5, { forceGif: true }),
      /FFmpeg is required/,
    );
    await assert.rejects(
      () => clipEncode.encodeClip([red565], w, h, 5, { forceGif: true, allowGif: true, frameFormat: 'rgb565' }),
      /FFmpeg is required/,
    );
    const explicitGif = await clipEncode.encodeClip([frameA], w, h, 5, { forceGif: true, allowGif: true });
    assert.strictEqual(explicitGif.contentType, 'image/gif');
  }

  // ---------------------------------------------------------------- cheat webhook (agent auth)
  {
    const meta = rules.sanitizeClipMetadata({
      player: 'Cheater\nName', reasons: ['under_map', 'speed'], detail: 'y=-20m',
      team1: 'FATE', team2: 'Pure', roomCode: 'ABCD', recordedAt: '2026-12-25T00:00:00Z',
      durationSeconds: 8, fps: 5, width: 384, height: 216, encoder: 'ffmpeg',
    });
    assert.strictEqual(meta.player, 'Cheater Name');
    assert.deepStrictEqual(meta.reasons, ['under_map', 'speed']);

    const fakeMp4 = Buffer.from('\x00\x00\x00\x18ftypmp42-clip-bytes', 'binary');
    const prepared = rules.prepareCheatClipPayload({
      filename: '../evil.mp4', contentType: 'video/mp4',
      clipBase64: fakeMp4.toString('base64'), metadata: meta,
    });
    assert.strictEqual(prepared.filename.includes('..'), false, 'unsafe filename replaced');
    assert.ok(/^cheat-under-map-Cheater-Name-\d{8}T\d{6}Z\.mp4$/.test(prepared.filename), prepared.filename);
    assert.deepStrictEqual(prepared.clipBuffer, fakeMp4);
    assert.throws(() => rules.prepareCheatClipPayload({
      contentType: 'video/mp4', clipBase64: 'not base64!!',
    }), /not valid base64/);
    assert.throws(() => rules.prepareCheatClipPayload({
      contentType: 'image/gif', clipBase64: fakeMp4.toString('base64'),
    }), /Unsupported cheat clip type/);
    assert.throws(() => rules.prepareCheatClipPayload({
      contentType: 'application/octet-stream', clipBase64: fakeMp4.toString('base64'),
    }), /Unsupported cheat clip type/);

    const multipart = rules.buildCheatWebhookMultipart({
      ...prepared, boundary: '----AutoRefTestBoundary123',
    });
    assert.strictEqual(multipart.contentType, 'multipart/form-data; boundary=----AutoRefTestBoundary123');
    const payload = JSON.parse(multipart.payloadJson);
    assert.strictEqual(payload.content, '@admin Do you guys think this is cheating?');
    assert.deepStrictEqual(payload.allowed_mentions, { parse: [] });
    assert.strictEqual(payload.attachments[0].filename, prepared.filename);
    assert.ok(multipart.body.includes(Buffer.from('@admin Do you guys think this is cheating?')));
    assert.ok(multipart.body.includes(fakeMp4));
    assert.ok(multipart.body.includes(Buffer.from(`name="files[0]"; filename="${prepared.filename}"`)));
    const endMarker = Buffer.from('------AutoRefTestBoundary123--\r\n');
    assert.strictEqual(multipart.body.slice(-endMarker.length).toString(), endMarker.toString());

    // Missing/invalid env configuration is reported without exposing the URL.
    const savedCheatUrl = process.env.CHEAT_WEBHOOK_URL;
    delete process.env.CHEAT_WEBHOOK_URL;
    assert.strictEqual(rules.hasCheatWebhook(), false);
    assert.strictEqual(rules.describeCheatWebhook().configured, false);
    const missing = await rules.postCheatWebhook(prepared);
    assert.strictEqual(missing.configured, false);
    assert.strictEqual(missing.posted, false);

    process.env.CHEAT_WEBHOOK_URL = 'https://discord.com/api/webhooks/123456789012345678/SuperSecretTokenValue';
    assert.strictEqual(rules.hasCheatWebhook(), true);
    const cheatInfo = rules.describeCheatWebhook();
    assert.strictEqual(cheatInfo.configured, true);
    assert.strictEqual(cheatInfo.valid, true);
    assert.strictEqual(JSON.stringify(cheatInfo).includes('SuperSecretTokenValue'), false, 'token is masked');
    assert.strictEqual(cheatInfo.masked.includes('123456789012345678'), true);

    const originalFetch = global.fetch;
    let captured = null;
    global.fetch = async (url, options) => {
      captured = { url, options };
      return new Response(null, { status: 204 });
    };
    try {
      const posted = await rules.postCheatWebhook(prepared, process.env.CHEAT_WEBHOOK_URL);
      assert.strictEqual(posted.posted, true);
      assert.strictEqual(posted.content, '@admin Do you guys think this is cheating?');
      assert.strictEqual(posted.filename, prepared.filename);
      assert.strictEqual(captured.options.method, 'POST');
      assert.ok(captured.options.headers['Content-Type'].startsWith('multipart/form-data; boundary='));
      assert.ok(Buffer.isBuffer(captured.options.body));
      assert.ok(captured.options.body.includes(fakeMp4));
      assert.ok(captured.options.body.includes(Buffer.from('@admin Do you guys think this is cheating?')));
    } finally {
      global.fetch = originalFetch;
      if (savedCheatUrl === undefined) delete process.env.CHEAT_WEBHOOK_URL;
      else process.env.CHEAT_WEBHOOK_URL = savedCheatUrl;
    }
  }

  // ---------------------------------------------------------------- OBS replay integration
  {
    const obsReplay = require('./obs-replay');
    assert.strictEqual(obsReplay.getConfig({}).enabled, false);
    assert.strictEqual(obsReplay.getConfig({}).url, 'ws://127.0.0.1:4455');
    assert.strictEqual(obsReplay.getConfig({ OBS_WEBSOCKET_PASSWORD: 'pw' }).enabled, true);
    assert.strictEqual(obsReplay.getConfig({ OBS_WEBSOCKET_PASSWORD: 'pw', OBS_WEBSOCKET_URL: 'http://bad' }).enabled, false);
    const obsInfo = obsReplay.describeConfig(obsReplay.getConfig({
      OBS_WEBSOCKET_URL: 'ws://127.0.0.1:4455', OBS_WEBSOCKET_PASSWORD: 'SuperSecretObsPassword',
    }));
    assert.ok(obsInfo.includes('enabled'));
    assert.strictEqual(obsInfo.includes('SuperSecretObsPassword'), false, 'OBS password never shown');
    // Known OBS WebSocket v5 Identify auth vector.
    assert.strictEqual(
      obsReplay.computeIdentifyAuth('secret', 'salt123', 'challenge456'),
      'xgzgHJ5CaCNvrzkqxH6D2xMsV17ODXfIyB12Cj4aV1o=',
    );

    const obsConfig = { url: 'ws://127.0.0.1:4455', password: 'secret', validUrl: true, enabled: true };
    const fakeFs = {
      statSync(filePath) {
        if (filePath === 'old-replay.mp4') return { isFile: () => true, size: 100, mtimeMs: 1000 };
        if (filePath === 'new-replay.mp4') return { isFile: () => true, size: 1234, mtimeMs: 2000 };
        throw new Error('missing');
      },
    };
    function makeFakeObs(options = {}) {
      return class FakeObsSocket {
        constructor(url) {
          this.url = url;
          this.listeners = {};
          this.closed = false;
          this.currentPath = 'old-replay.mp4';
          setTimeout(() => this.emit('message', {
            data: JSON.stringify({
              op: 0,
              d: {
                obsWebSocketVersion: '5.5.0',
                rpcVersion: 1,
                authentication: { challenge: 'challenge456', salt: 'salt123' },
              },
            }),
          }), 0);
        }
        addEventListener(type, handler) {
          (this.listeners[type] = this.listeners[type] || []).push(handler);
        }
        emit(type, event) {
          for (const handler of (this.listeners[type] || [])) handler(event);
        }
        respond(requestId, result, comment = '', responseData = {}) {
          setTimeout(() => this.emit('message', {
            data: JSON.stringify({
              op: 7,
              d: { requestType: 'x', requestId, requestStatus: { result, code: result ? 100 : 604, comment }, responseData },
            }),
          }), 0);
        }
        send(raw) {
          const msg = JSON.parse(raw);
          if (msg.op === 1) {
            assert.strictEqual(msg.d.rpcVersion, 1);
            if (options.badAuth) {
              setTimeout(() => this.emit('close', { code: 4009 }), 0);
              return;
            }
            assert.strictEqual(
              msg.d.authentication,
              obsReplay.computeIdentifyAuth('secret', 'salt123', 'challenge456'),
            );
            setTimeout(() => this.emit('message', {
              data: JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }),
            }), 0);
            return;
          }
          if (msg.op === 6) {
            const id = msg.d.requestId;
            if (msg.d.requestType === 'GetLastReplayBufferReplay') {
              this.respond(id, true, '', { savedReplayPath: this.currentPath });
              return;
            }
            if (msg.d.requestType === 'SaveReplayBuffer') {
              if (options.saveFails) {
                this.respond(id, false, 'Replay buffer is not running');
                return;
              }
              this.respond(id, true);
              if (!options.neverEvents) {
                setTimeout(() => {
                  this.currentPath = 'new-replay.mp4';
                  this.emit('message', {
                    data: JSON.stringify({
                      op: 5,
                      d: {
                        eventType: 'ReplayBufferSaved',
                        eventData: { savedReplayPath: 'new-replay.mp4' },
                      },
                    }),
                  });
                }, 5);
              }
              return;
            }
          }
        }
        close() { this.closed = true; }
      };
    }

    const saved = await obsReplay.saveReplayBuffer({
      config: obsConfig,
      WebSocketImpl: makeFakeObs(),
      fsImpl: fakeFs,
      timeoutMs: 1500,
      pollMs: 20,
    });
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(saved.path, 'new-replay.mp4');
    assert.strictEqual(saved.bytes, 1234);

    const missingPassword = await obsReplay.saveReplayBuffer({
      config: { ...obsConfig, password: '' },
      WebSocketImpl: makeFakeObs(),
      fsImpl: fakeFs,
      timeoutMs: 1000,
    });
    assert.strictEqual(missingPassword.ok, false);
    assert.ok(/password/i.test(missingPassword.reason));

    const rejectedAuth = await obsReplay.saveReplayBuffer({
      config: obsConfig,
      WebSocketImpl: makeFakeObs({ badAuth: true }),
      fsImpl: fakeFs,
      timeoutMs: 1000,
    });
    assert.strictEqual(rejectedAuth.ok, false);
    assert.ok(/rejected the password/i.test(rejectedAuth.reason));

    const inactive = await obsReplay.saveReplayBuffer({
      config: obsConfig,
      WebSocketImpl: makeFakeObs({ saveFails: true }),
      fsImpl: fakeFs,
      timeoutMs: 1000,
      pollMs: 20,
    });
    assert.strictEqual(inactive.ok, false);
    assert.ok(/could not save/i.test(inactive.reason));
    assert.ok(inactive.reason.includes('not running'));

    const noEvent = await obsReplay.saveReplayBuffer({
      config: obsConfig,
      WebSocketImpl: makeFakeObs({ neverEvents: true }),
      fsImpl: {
        statSync: () => ({ isFile: () => true, size: 100, mtimeMs: 1000 }),
      },
      timeoutMs: 250,
      pollMs: 20,
    });
    assert.strictEqual(noEvent.ok, false, 'stale replay path is never accepted as a new save');

    // FFmpeg transcode path (skipped if FFmpeg is not installed on the test machine).
    if (clipEncode.findFfmpeg()) {
      const { spawnSync } = require('child_process');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoref-obs-test-'));
      const inputPath = path.join(tmpDir, 'source.mp4');
      try {
        const made = spawnSync(clipEncode.findFfmpeg(), [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15:duration=1',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '3000k', '-pix_fmt', 'yuv420p',
          inputPath,
        ], { windowsHide: true, timeout: 30000 });
        assert.strictEqual(made.status, 0, 'test source video created');
        const transcoded = await clipEncode.encodeVideoFile(inputPath, {
          maxBytes: 120 * 1024,
          attempts: [
            { crf: 20, width: 320, height: 180 },
            { crf: 42, width: 160, height: 90 },
          ],
        });
        assert.strictEqual(transcoded.ext, 'mp4');
        assert.strictEqual(transcoded.contentType, 'video/mp4');
        assert.strictEqual(transcoded.encoder, 'ffmpeg-obs');
        assert.ok(transcoded.buffer.length > 100);
        assert.ok(transcoded.buffer.length <= 120 * 1024, 'OBS transcode respects the size cap');
        assert.ok(transcoded.buffer.includes(Buffer.from('ftyp')), 'valid MP4 container');
        await assert.rejects(
          () => clipEncode.encodeVideoFile(path.join(tmpDir, 'missing.mp4')),
          /missing or empty/,
        );
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
      }
    }
  }

  // ---------------------------------------------------------------- live team sync
  {
    const rawLeague = league.load();
    assert.ok(rawLeague && rawLeague.teams.length > 0);
    const teamRoles = [
      { id: 'marker-team', name: '——————-Team Roles——————-', position: 49 },
      { id: 'exec', name: 'Team-Executive', position: 48 },
      { id: 'cap', name: 'Captain', position: 47 },
      { id: 'co', name: 'Co Captain', position: 46 },
      { id: 'tp', name: 'Team Player', position: 45 },
      { id: 'g1', name: 'Pure', position: 44 },
      { id: 'g2', name: 'Fate', position: 32 },
      { id: 'misc', name: '——————- Misc Roles——————-', position: 31 },
      { id: 'staff', name: 'Staff', position: 76 },
      { id: 'test', name: 'TEST', position: 1 },
      { id: 'md', name: 'Moderation Bot', position: 50, managed: true },
    ];
    assert.deepStrictEqual(rules.listTeamRoles(teamRoles, rawLeague).map((r) => r.name), ['Pure', 'Fate']);
    const movedActive = [...teamRoles, { id: 'evny', name: 'EVNY', position: 3 }];
    assert.deepStrictEqual(rules.listTeamRoles(movedActive, rawLeague).map((r) => r.name), ['Pure', 'Fate', 'EVNY']);

    const fateKey = league.normalizeTeamKey('FATE');
    const testKey = league.normalizeTeamKey('TEST');
    const newKey = league.normalizeTeamKey('New Crew');
    const fateBase = rawLeague.teams.find((t) => league.normalizeTeamKey(t.name) === fateKey);
    const built = league.buildLive(rawLeague, {
      roleTeams: [{ id: 'r1', name: 'TEST' }, { id: 'r2', name: 'FATE' }],
      teamStats: {
        updatedAt: '2026-12-28T00:00:00.000Z',
        teams: {
          [fateKey]: { name: 'FATE', wins: 1, losses: 0, diff: 5, matches: 1 },
          [testKey]: { name: 'TEST', wins: 0, losses: 1, diff: -5, matches: 1 },
          [newKey]: { name: 'New Crew', wins: 2, losses: 0, diff: 3, matches: 2 },
        },
        registeredTeams: [{ name: 'TEST' }],
        matchLog: [{ matchId: 'm1', team1: 'FATE', team2: 'TEST', team1Score: 5, team2Score: 0 }],
      },
    });
    assert.strictEqual(built.teamCount, rawLeague.teams.length + 2, 'TEST and New Crew are added live');
    assert.strictEqual(built.standings.length, built.teamCount);
    const fate = built.teams.find((t) => league.normalizeTeamKey(t.name) === fateKey);
    assert.strictEqual(fate.record, `${fateBase.wins + 1}-${fateBase.losses}`);
    assert.strictEqual(fate.diff, fateBase.diff + 5);
    const testTeam = built.teams.find((t) => league.normalizeTeamKey(t.name) === testKey);
    assert.strictEqual(testTeam.record, '0-1');
    assert.strictEqual(testTeam.source, 'discord');
    const newCrew = built.teams.find((t) => league.normalizeTeamKey(t.name) === newKey);
    assert.strictEqual(newCrew.record, '2-0');
    assert.strictEqual(newCrew.source, 'match');
    assert.strictEqual(built.live.discordTeams.length, 2);
    assert.strictEqual(built.live.matchCount, 4);
    assert.strictEqual(built.live.recentMatches.length, 1);
    assert.strictEqual(built.updatedAt, '2026-12-28T00:00:00.000Z');
    assert.strictEqual(built.standings[0].rank, 1);

    const state = liveLeague.normalizeState({});
    const applied = liveLeague.applyMatchToState(state, {
      team1: 'FATE', team2: 'Pure', team1Score: 5, team2Score: 3,
      winnerTeam: 'FATE', matchType: 'Bracket', roundsPlayed: 8,
      endedAt: '2026-12-28T01:00:00.000Z',
    }, 'match-1', '2026-12-28T01:00:01.000Z');
    assert.strictEqual(applied.applied, true);
    assert.strictEqual(applied.team1Score, 5);
    assert.strictEqual(applied.team2Score, 3);
    assert.strictEqual(applied.winnerTeam, 'FATE');
    assert.strictEqual(state.teams[league.normalizeTeamKey('FATE')].wins, 1);
    assert.strictEqual(state.teams[league.normalizeTeamKey('FATE')].diff, 2);
    assert.strictEqual(state.teams[league.normalizeTeamKey('Pure')].losses, 1);
    assert.strictEqual(state.teams[league.normalizeTeamKey('Pure')].diff, -2);
    assert.strictEqual(state.matchLog.length, 1);
    const duplicate = liveLeague.applyMatchToState(state, {
      team1: 'FATE', team2: 'Pure', team1Score: 5, team2Score: 3, winnerTeam: 'FATE',
    }, 'match-1', '2026-12-28T01:05:00.000Z');
    assert.strictEqual(duplicate.duplicate, true);
    assert.strictEqual(state.teams[league.normalizeTeamKey('FATE')].wins, 1, 'duplicate report is not double counted');
  }

  // ---------------------------------------------------------------- bracket points (group standings)
  {
    // WIN % examples from the reference images.
    assert.strictEqual(bracketPoints.formatWinPct(0, 0), '0%*');
    assert.strictEqual(bracketPoints.formatWinPct(0, 5), '0%');
    assert.strictEqual(bracketPoints.formatWinPct(1, 1), '100%');
    assert.strictEqual(bracketPoints.formatWinPct(3, 4), '75%');
    assert.strictEqual(bracketPoints.formatWinPct(4, 6), '66.7%');
    assert.strictEqual(bracketPoints.formatWinPct(2, 5), '40%');
    assert.strictEqual(bracketPoints.formatWinPct(7, 7), '100%');
    assert.strictEqual(bracketPoints.formatWinPct(1, 3), '33.3%');
    assert.strictEqual(bracketPoints.signedDiff(9), '+9');
    assert.strictEqual(bracketPoints.signedDiff(0), '0');
    assert.strictEqual(bracketPoints.signedDiff(-5), '-5');

    // Empty groups keep the current site/bot layout unchanged.
    assert.deepStrictEqual(bracketPoints.normalizeGroups(undefined), []);
    assert.deepStrictEqual(bracketPoints.normalizeGroups([]), []);
    assert.deepStrictEqual(bracketPoints.normalizeGroups([{ name: 'Group A', teams: [] }]), []);
    assert.deepStrictEqual(bracketPoints.normalizeGroups({ 'Group A': [] }), []);

    // Array and object config forms; empty groups and duplicate teams are dropped.
    const config = [
      { name: 'A', teams: ['FATE', 'Pure', 'FATE'] },
      { name: 'Group B', teams: [] },
      { name: 'C', teams: ['AVL', 'BTD'] },
    ];
    assert.deepStrictEqual(bracketPoints.normalizeGroups(config), [
      { name: 'Group A', teams: ['FATE', 'Pure'] },
      { name: 'Group C', teams: ['AVL', 'BTD'] },
    ]);
    assert.deepStrictEqual(bracketPoints.normalizeGroups({ 'Group A': ['FATE'], 'Group B': ['AVL'] }), [
      { name: 'Group A', teams: ['FATE'] },
      { name: 'Group B', teams: ['AVL'] },
    ]);

    const teams = [
      { name: 'FATE', wins: 4, losses: 2, diff: 9 },
      { name: 'Pure', wins: 2, losses: 3, diff: -4 },
      { name: 'AVL', wins: 0, losses: 5, diff: -12 },
      { name: 'BTD', wins: 0, losses: 0, diff: 0 },
    ];
    const built = bracketPoints.buildGroups([
      { name: 'Group A', teams: ['Pure', 'FATE', 'Unknown Team'] },
      { name: 'Group B', teams: ['AVL', 'BTD'] },
    ], teams);
    assert.strictEqual(built.length, 2);
    assert.strictEqual(built[0].name, 'Group A');
    assert.strictEqual(built[0].rows[0].name, 'FATE');
    assert.strictEqual(built[0].rows[0].rank, 1);
    assert.strictEqual(built[0].rows[0].played, 6);
    assert.strictEqual(built[0].rows[0].winPctLabel, '66.7%');
    assert.strictEqual(built[0].rows[1].name, 'Unknown Team');
    const unknown = built[0].rows[1];
    assert.deepStrictEqual(
      { wins: unknown.wins, losses: unknown.losses, played: unknown.played, diff: unknown.diff, label: unknown.winPctLabel },
      { wins: 0, losses: 0, played: 0, diff: 0, label: '0%*' },
    );
    assert.strictEqual(built[0].rows[2].name, 'Pure');
    assert.strictEqual(built[0].rows[2].winPctLabel, '40%');
    assert.deepStrictEqual(built[1].rows.map((row) => row.name), ['BTD', 'AVL']);

    const text = bracketPoints.formatBracketPoints(built);
    assert.strictEqual(
      text,
      [
        'Group A',
        'FATE 4 W - 2 L - 6 MP - **+9 DIFF** - 66.7% WIN',
        'Unknown Team 0 W - 0 L - 0 MP - **0 DIFF** - 0%* WIN',
        'Pure 2 W - 3 L - 5 MP - **-4 DIFF** - 40% WIN',
        '',
        'Group B',
        'BTD 0 W - 0 L - 0 MP - **0 DIFF** - 0%* WIN',
        'AVL 0 W - 5 L - 5 MP - **-12 DIFF** - 0% WIN',
      ].join('\n'),
    );
    assert.strictEqual(bracketPoints.formatBracketPoints([]), '');
    assert.ok(bracketPoints.formatGroupBlock(built[0]).includes('FATE 4 W - 2 L - 6 MP - **+9 DIFF** - 66.7% WIN'));

    // Discord message splitting keeps groups intact when they fit within one message.
    const chunks = bracketPoints.splitDiscordContent(text, 120);
    assert.ok(chunks.length >= 2);
    assert.ok(chunks.every((chunk) => chunk.length <= 120));
    assert.ok(chunks.join('\n').includes('FATE 4 W - 2 L - 6 MP - **+9 DIFF** - 66.7% WIN'));

    // Live league exposes built groups when configured and stays empty by default.
    const rawLeague = league.load();
    assert.deepStrictEqual(rawLeague.groups, []);
    assert.deepStrictEqual(league.buildLive(rawLeague, {}).groups, []);
    const groupedLeague = league.buildLive({ ...rawLeague, groups: [{ name: 'Group A', teams: ['FATE', 'Pure'] }] }, {
      teamStats: { teams: { [league.normalizeTeamKey('FATE')]: { name: 'FATE', wins: 1, losses: 0, diff: 5 } } },
    });
    assert.strictEqual(groupedLeague.groups.length, 1);
    assert.strictEqual(groupedLeague.groups[0].name, 'Group A');
    const fateRow = groupedLeague.groups[0].rows.find((row) => row.name === 'FATE');
    assert.ok(fateRow);
    assert.ok(fateRow.played >= 1 && fateRow.wins >= 1);
    const pointsEmbed = league.buildLeagueEmbed('bracketpoints', groupedLeague);
    assert.ok(pointsEmbed.title.includes('Bracket Points'));
    assert.ok(Array.isArray(pointsEmbed.fields) && pointsEmbed.fields.length === 1);
    assert.strictEqual(pointsEmbed.fields[0].name, 'Group A');
    assert.ok(pointsEmbed.fields[0].value.includes('FATE') && pointsEmbed.fields[0].value.includes('WIN'));
    const emptyEmbed = league.buildLeagueEmbed('bracketpoints', rawLeague);
    assert.ok(emptyEmbed.description.includes('No bracket groups'));

    // Auto-post uses the configured channel or the match webhook; never changes match webhook content.
    const originalFetch = global.fetch;
    const savedEnv = {
      webhook: process.env.MATCH_WEBHOOK_URL,
      channel: process.env.BRACKET_POINTS_CHANNEL_ID,
      token: process.env.DISCORD_TOKEN,
    };
    try {
      delete process.env.BRACKET_POINTS_CHANNEL_ID;
      delete process.env.DISCORD_TOKEN;
      let captured = null;
      global.fetch = async (url, options = {}) => {
        captured = { url: String(url), method: options.method, headers: options.headers, body: options.body };
        return { ok: true, status: 204, text: async () => '' };
      };

      // No target configured -> nothing posted, no network call.
      delete process.env.MATCH_WEBHOOK_URL;
      captured = null;
      const noTarget = await rules.postBracketPointsText(text);
      assert.strictEqual(noTarget.posted, false);
      assert.strictEqual(captured, null);

      // Falls back to the match webhook channel when BRACKET_POINTS_CHANNEL_ID is unset.
      process.env.MATCH_WEBHOOK_URL = 'https://discord.com/api/webhooks/123456789012345678/token123';
      const viaWebhook = await rules.postBracketPointsText(text);
      assert.strictEqual(viaWebhook.posted, true);
      assert.strictEqual(viaWebhook.target, 'webhook');
      assert.ok(captured && captured.url.endsWith('/token123'));
      const webhookBody = JSON.parse(captured.body);
      assert.ok(webhookBody.content.startsWith('Group A\nFATE 4 W - 2 L - 6 MP'));
      assert.deepStrictEqual(webhookBody.allowed_mentions, { parse: [] });

      // Uses the dedicated channel through the bot when configured.
      process.env.BRACKET_POINTS_CHANNEL_ID = '1535885558113501194';
      process.env.DISCORD_TOKEN = 'Bot test-token';
      captured = null;
      const viaChannel = await rules.postBracketPointsText('Group A\nFATE 1 W - 0 L - 1 MP - **+5 DIFF** - 100% WIN');
      assert.strictEqual(viaChannel.posted, true);
      assert.strictEqual(viaChannel.target, 'channel');
      assert.ok(captured && captured.url.endsWith('/channels/1535885558113501194/messages'));
      assert.strictEqual(captured.headers.Authorization, 'Bot test-token');
      assert.strictEqual(rules.getBracketPointsChannelId(), '1535885558113501194');
      assert.strictEqual(rules.hasBracketPointsTarget(), true);
    } finally {
      global.fetch = originalFetch;
      if (savedEnv.webhook === undefined) delete process.env.MATCH_WEBHOOK_URL;
      else process.env.MATCH_WEBHOOK_URL = savedEnv.webhook;
      if (savedEnv.channel === undefined) delete process.env.BRACKET_POINTS_CHANNEL_ID;
      else process.env.BRACKET_POINTS_CHANNEL_ID = savedEnv.channel;
      if (savedEnv.token === undefined) delete process.env.DISCORD_TOKEN;
      else process.env.DISCORD_TOKEN = savedEnv.token;
    }
  }

  // ---------------------------------------------------------------- Sova announcement season/apps sync
  {
    const SOVA = announcementSync.SOVA_USER_ID;
    assert.strictEqual(announcementSync.toRoman(11), 'XI');
    assert.strictEqual(announcementSync.fromRoman('XI'), 11);
    assert.strictEqual(announcementSync.fromRoman('IIII'), null);
    assert.deepStrictEqual(announcementSync.parseSeasonMention('SZN 11 starts now'), {
      seasonNumber: 11, seasonRoman: 'XI', season: 'Season 11',
    });
    assert.deepStrictEqual(announcementSync.parseSeasonMention('Season XI is here'), {
      seasonNumber: 11, seasonRoman: 'XI', season: 'Season 11',
    });
    assert.strictEqual(announcementSync.parseSeasonMention('No season mentioned here'), null);

    const base = {
      authorId: SOVA,
      channelId: '1338475858532237312', // #announcements
      currentSeasonNumber: 10,
      sourceMessageId: 'msg-new-1',
      minTimestamp: 1000000,
      messageTimestamp: 2000000,
    };
    // Historical Sova message mentioning planning Season 11 must not switch.
    const old = announcementSync.analyzeSovaMessage({
      ...base,
      content: 'Because me and the staff have already planned how MMM season 11 is going to happen and go',
      messageTimestamp: 999000,
    });
    assert.strictEqual(old.season, null);
    // Wrong author and non-announcement channels never switch the season.
    assert.strictEqual(announcementSync.analyzeSovaMessage({
      ...base, authorId: '123456789012345678', content: 'SZN 11 starts now',
    }).season, null);
    assert.strictEqual(announcementSync.analyzeSovaMessage({
      ...base, channelId: '999999999999999999', channelName: 'general', content: 'SZN 11 starts now',
    }).season, null);
    // Equal or older seasons do not move the season backwards.
    assert.strictEqual(announcementSync.analyzeSovaMessage({
      ...base, content: 'Season 10 concludes today', currentSeasonNumber: 10,
    }).season, null);
    const season11 = announcementSync.analyzeSovaMessage({
      ...base, content: 'SZN 11 is officially live!',
    });
    assert.ok(season11.season);
    assert.strictEqual(season11.season.season, 'Season 11');
    assert.strictEqual(season11.season.seasonNumber, 11);
    assert.strictEqual(season11.season.seasonRoman, 'XI');
    assert.strictEqual(season11.season.sourceMessageId, 'msg-new-1');
    assert.strictEqual(season11.season.announcedBy, SOVA);

    const appBase = {
      authorId: SOVA,
      channelId: '1361085463317971094', // #applications
      currentSeasonNumber: 10,
      minTimestamp: 1000000,
      messageTimestamp: 2000000,
      sourceMessageId: 'app-1',
    };
    // Caster/staff apps are not team applications.
    assert.strictEqual(announcementSync.analyzeSovaMessage({
      ...appBase, content: '@here New caster apps are finally here',
    }).applications, null);
    assert.strictEqual(announcementSync.analyzeSovaMessage({
      ...appBase, content: 'Staff applications are now open!',
    }).applications, null);
    assert.strictEqual(announcementSync.analyzeSovaMessage({
      ...appBase, content: 'TEAM APPLICATIONS ARE NOW OPEN!',
    }).applications.status, 'open');
    assert.strictEqual(announcementSync.analyzeSovaMessage({
      ...appBase, content: 'Team applications are closed.',
    }).applications.status, 'closed');
    assert.strictEqual(announcementSync.analyzeSovaMessage({
      ...appBase, content: 'Team applications for Season 11 are now closed.',
    }).applications.status, 'closed');
    assert.strictEqual(announcementSync.analyzeSovaMessage({
      ...appBase, content: 'Team applications are not open right now.',
    }).applications.status, 'closed');
    assert.strictEqual(announcementSync.analyzeSovaMessage({
      ...appBase, content: 'Team applications reopen Monday!',
    }).applications.status, 'open');
    assert.strictEqual(announcementSync.analyzeSovaMessage({
      ...appBase,
      content: 'Team applications are open. Caster applications are closed.',
    }).applications.status, 'open');
    assert.strictEqual(announcementSync.analyzeSovaMessage({
      ...appBase, content: 'Applications for teams are now open for Season 11.',
    }).applications.status, 'open');

    const rawLeague = league.load();
    const state = liveLeague.normalizeState({});
    assert.strictEqual(state.season, null);
    assert.strictEqual(state.applications, null);
    const seasonUpdate = liveLeague.applySeasonUpdateToState(state, season11.season, '2026-12-28T03:00:00.000Z');
    assert.strictEqual(seasonUpdate.applied, true);
    assert.strictEqual(state.season.seasonNumber, 11);
    const duplicateSeason = liveLeague.applySeasonUpdateToState(state, season11.season, '2026-12-28T03:01:00.000Z');
    assert.strictEqual(duplicateSeason.duplicate, true);
    const olderSeason = liveLeague.applySeasonUpdateToState(state, {
      seasonNumber: 9, season: 'Season 9', seasonRoman: 'IX', sourceMessageId: 'old',
    });
    assert.strictEqual(olderSeason.unchanged, true);
    const closedUpdate = liveLeague.applyApplicationUpdateToState(state, {
      status: 'closed',
      updatedAt: '2026-12-28T03:02:00.000Z',
      announcedBy: SOVA,
      sourceMessageId: 'app-closed-1',
    });
    assert.strictEqual(closedUpdate.applied, true);
    assert.strictEqual(closedUpdate.changed, true);
    assert.strictEqual(state.applications.status, 'closed');

    const persisted = liveLeague.normalizeState(JSON.parse(JSON.stringify(state)));
    assert.strictEqual(persisted.season.seasonNumber, 11);
    assert.strictEqual(persisted.applications.status, 'closed');
    const built = league.buildLive(rawLeague, { teamStats: persisted });
    assert.strictEqual(built.season, 'Season 11');
    assert.strictEqual(built.seasonNumber, 11);
    assert.strictEqual(built.seasonRoman, 'XI');
    assert.strictEqual(built.applications.status, 'closed');
    assert.strictEqual(league.seasonSummary(built).season, 'Season 11');
    assert.strictEqual(league.seasonSummary(built).seasonRoman, 'XI');
    assert.strictEqual(league.seasonSummary(built).applications.status, 'closed');
    const defaultBuilt = league.buildLive(rawLeague, { teamStats: {} });
    assert.strictEqual(defaultBuilt.season, 'Season X');
    assert.strictEqual(defaultBuilt.applications.status, 'open');
    assert.strictEqual(league.seasonSummary(defaultBuilt).applications.status, 'open');
  }

  // ---------------------------------------------------------------- game-schedules bracket URL sync
  {
    assert.strictEqual(bracketSync.cleanUrl('javascript:alert(1)'), '');
    assert.strictEqual(
      bracketSync.cleanUrl('https://brackethq.com/b/gshtd/)'),
      'https://brackethq.com/b/gshtd/',
    );
    assert.strictEqual(
      bracketSync.extractBracketUrl({
        content: '# [Season X Bracket Link](https://brackethq.com/b/gshtd/)',
        embeds: [],
      }),
      'https://brackethq.com/b/gshtd/',
    );
    assert.strictEqual(bracketSync.extractBracketUrl({ content: '', embeds: [] }), '');
    assert.strictEqual(bracketSync.extractBracketUrl({
      content: '',
      embeds: [],
      attachments: [{ url: 'https://cdn.discordapp.com/attachments/1/2/IMG_1.png' }],
    }), '');
    assert.strictEqual(bracketSync.extractBracketUrl({
      content: 'bracket: https://example.com/bracket',
      embeds: [{ url: 'https://brackethq.com/b/gshtd/' }],
    }), 'https://brackethq.com/b/gshtd/');

    const latest = bracketSync.findLatestBracketMessage([
      { id: '10', timestamp: '2026-10-01T00:00:00.000Z', content: 'old https://brackethq.com/b/old/', embeds: [], author: { id: 'a' } },
      { id: '20', timestamp: '2026-11-01T00:00:00.000Z', content: '', embeds: [], author: { id: 'a' } },
      { id: '30', timestamp: '2026-12-02T20:03:07.171Z', content: '# [Season X Bracket Link](https://brackethq.com/b/gshtd/)', embeds: [], author: { id: 'a' } },
    ]);
    assert.strictEqual(latest.url, 'https://brackethq.com/b/gshtd/');
    assert.strictEqual(latest.messageId, '30');
    assert.strictEqual(latest.authorId, 'a');
    assert.strictEqual(latest.postedAt, '2026-12-02T20:03:07.171Z');
    assert.strictEqual(bracketSync.findLatestBracketMessage([
      { id: '1', content: '', embeds: [] },
    ]), null);
    assert.strictEqual(bracketSync.scheduleChannelFromMessage({ channelId: '123', channelName: 'game-schedules' }), '123');
    assert.strictEqual(bracketSync.scheduleChannelFromMessage({ channelId: '123', channelName: 'general' }), null);
    assert.strictEqual(
      bracketSync.scheduleChannelFromMessage({ channelId: bracketSync.DEFAULT_CHANNEL_ID, channelName: 'renamed' }),
      bracketSync.DEFAULT_CHANNEL_ID,
    );

    const rawLeague = league.load();
    const state = liveLeague.normalizeState({});
    assert.strictEqual(state.bracketLink, null);
    const link = {
      url: 'https://brackethq.com/b/gshtd/',
      messageId: '30',
      channelId: '1537596487960231946',
      authorId: '1377076510896291941',
      postedAt: '2026-12-02T20:03:07.171Z',
    };
    const applied = liveLeague.applyBracketLinkToState(state, link, '2026-12-28T05:00:00.000Z');
    assert.strictEqual(applied.applied, true);
    assert.strictEqual(applied.changed, true);
    assert.strictEqual(state.bracketLink.url, link.url);
    assert.strictEqual(state.bracketLink.updatedAt, '2026-12-28T05:00:00.000Z');
    const duplicate = liveLeague.applyBracketLinkToState(state, link);
    assert.strictEqual(duplicate.duplicate, true);
    const reposted = liveLeague.applyBracketLinkToState(state, {
      ...link,
      messageId: '31',
      postedAt: '2026-12-29T00:00:00.000Z',
    }, '2026-12-29T00:00:01.000Z');
    assert.strictEqual(reposted.applied, true);
    assert.strictEqual(reposted.changed, false);
    assert.strictEqual(state.bracketLink.messageId, '31');
    const moved = liveLeague.applyBracketLinkToState(state, {
      ...link,
      url: 'https://brackethq.com/b/new/',
      messageId: '32',
    }, '2026-12-30T00:00:00.000Z');
    assert.strictEqual(moved.changed, true);
    assert.strictEqual(state.bracketLink.url, 'https://brackethq.com/b/new/');

    const persisted = liveLeague.normalizeState(JSON.parse(JSON.stringify(state)));
    assert.strictEqual(persisted.bracketLink.url, 'https://brackethq.com/b/new/');
    const built = league.buildLive(rawLeague, { teamStats: persisted });
    assert.strictEqual(built.bracketUrl, 'https://brackethq.com/b/new/');
    assert.strictEqual(built.bracketLink.url, 'https://brackethq.com/b/new/');
    assert.strictEqual(built.bracket.url, 'https://brackethq.com/b/new/');
    assert.strictEqual(league.seasonSummary(built).bracketUrl, 'https://brackethq.com/b/new/');
    const noLink = league.buildLive(rawLeague, { teamStats: {} });
    assert.strictEqual(noLink.bracketUrl, '');
    assert.strictEqual(noLink.bracketLink, null);
    assert.strictEqual(noLink.bracket.url, undefined);
  }

  // ---------------------------------------------------------------- Bracket HQ native bracket parser
  {
    const escapeAttr = (value) => String(value)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const teamsBySeed = [
      'FATE', 'Suppression', 'EVNY', 'Party Hat Pirates',
      'Cursed Kats', 'Gelato', 'FEAR', 'Alright',
      'Energy', 'Zodiac', 'PURE', 'Dare Devil',
      'Killer Dolphin', 'Faithful Monkeys', 'Electronic Tree Troopers', 'HOP',
    ];
    const participantHtml = teamsBySeed.map((name, index) => `<div class="participant" id="participant-${index + 1}"><div class="participant-seed">${index + 1}</div><input type="text" name="participant-${index + 1}" value="${escapeAttr(name)}" /></div>`).join('');
    const gameData = {
      7: [1, ['5', '2']],
      8: [2, ['1', '5']],
      9: [1, [['5', '3'], ['2', '4']]],
      10: [2, ['2', '5']],
      11: [2, ['4', '5']],
      12: [2, ['3', '5']],
      13: [1, ['5', '0']],
      14: [2, ['1', '5']],
      3: [1, ['5', '1']],
      4: [2, ['3', '5']],
      5: [2, ['0', '5']],
      6: [1, ['5', '2']],
      1: [1, ['5', '2']],
      2: [2, ['4', '5']],
      0: [1, ['5', '3']],
      '8-L': [2, ['1', '5']],
      '10-L': [1, ['5', '4']],
      '12-L': [2, ['2', '5']],
      '14-L': [1, ['5', '1']],
      '3-L': [1, ['5', '2']],
      '4-L': [2, ['3', '5']],
      '5-L': [1, ['5', '2']],
      '6-L': [2, ['2', '5']],
      '1-L': [0, ['1', '2']],
    };
    const fixture = `<!doctype html><html><head><title>Season X | Bracket HQ</title></head><body>
      <input type="hidden" name="name" value="Season X" />
      <input type="hidden" name="version" value="1798419819" />
      <select name="type"><option value="s">Single</option><option value="d" selected>Double</option></select>
      <input type="hidden" name="grand_finals" value="2" />
      <input type="hidden" name="game_data" value="${escapeAttr(JSON.stringify(gameData))}" />
      <div class="preview count-16 bracket-16 type-d">${participantHtml}</div>
    </body></html>`;

    const parsed = bracketSync.parseBracketHqHtml(fixture, 'https://brackethq.com/b/gshtd/');
    assert.ok(parsed);
    assert.strictEqual(parsed.provider, 'brackethq');
    assert.strictEqual(parsed.url, 'https://brackethq.com/b/gshtd/');
    assert.strictEqual(parsed.title, 'Season X');
    assert.strictEqual(parsed.type, 'double');
    assert.strictEqual(parsed.size, 16);
    assert.strictEqual(parsed.grandFinals, '2');
    assert.ok(parsed.sourceUpdatedAt);
    assert.strictEqual(parsed.winners.length, 4);
    assert.deepStrictEqual(parsed.winners.map((round) => round.title), ['Round 1', 'Quarterfinals', 'Semifinals', 'Winners Final']);
    assert.deepStrictEqual(parsed.winners.map((round) => round.matches.length), [8, 4, 2, 1]);
    assert.deepStrictEqual(parsed.losers.map((round) => round.matches.length), [4, 4, 2, 2, 1, 1]);
    assert.strictEqual(parsed.finals.length, 2);

    const firstRound = parsed.winners[0].matches[0];
    assert.strictEqual(firstRound.number, 1);
    assert.strictEqual(firstRound.title, 'Match 1');
    assert.strictEqual(firstRound.roundTitle, 'Round 1');
    assert.strictEqual(firstRound.status, 'final');
    assert.strictEqual(firstRound.statusText, 'FATE wins');
    assert.strictEqual(firstRound.top.name, 'FATE');
    assert.strictEqual(firstRound.top.seed, 1);
    assert.strictEqual(firstRound.top.score, '5');
    assert.strictEqual(firstRound.top.winner, true);
    assert.strictEqual(firstRound.bottom.name, 'HOP');
    assert.strictEqual(firstRound.bottom.score, '2');
    assert.strictEqual(firstRound.bottom.winner, false);

    const setScores = parsed.winners[0].matches[2];
    assert.strictEqual(setScores.title, 'Match 3');
    assert.strictEqual(setScores.top.name, 'Cursed Kats');
    assert.strictEqual(setScores.top.score, '5 / 3');
    assert.strictEqual(setScores.bottom.score, '2 / 4');
    assert.strictEqual(setScores.top.winner, true);

    const quarterfinal = parsed.winners[1].matches[0];
    assert.strictEqual(quarterfinal.number, 13);
    assert.strictEqual(quarterfinal.top.name, 'FATE');
    assert.strictEqual(quarterfinal.bottom.name, 'Alright');
    assert.strictEqual(quarterfinal.top.winner, true);

    const winnersFinal = parsed.winners[3].matches[0];
    assert.strictEqual(winnersFinal.number, 27);
    assert.strictEqual(winnersFinal.top.name, 'FATE');
    assert.strictEqual(winnersFinal.bottom.name, 'FEAR');
    assert.strictEqual(winnersFinal.statusText, 'FATE wins');

    const firstLosers = parsed.losers[0].matches[0];
    assert.strictEqual(firstLosers.number, 9);
    assert.strictEqual(firstLosers.top.name, 'HOP');
    assert.strictEqual(firstLosers.bottom.name, 'Energy');
    assert.strictEqual(firstLosers.top.winner, false);
    assert.strictEqual(firstLosers.bottom.winner, true);

    const losersRound3 = parsed.losers[2].matches[0];
    assert.strictEqual(losersRound3.number, 23);
    assert.strictEqual(losersRound3.top.name, 'Suppression');
    assert.strictEqual(losersRound3.bottom.name, 'Dare Devil');
    assert.strictEqual(losersRound3.bottom.tbd, false);

    const liveLosers = parsed.losers[3].matches[0];
    assert.strictEqual(liveLosers.number, 25);
    assert.strictEqual(liveLosers.status, 'live');
    assert.strictEqual(liveLosers.statusText, 'In progress');
    assert.strictEqual(liveLosers.top.name, 'Party Hat Pirates');
    assert.strictEqual(liveLosers.bottom.tbd, true);
    assert.strictEqual(liveLosers.bottom.placeholder, 'Winner of Match 23');
    assert.strictEqual(liveLosers.top.score, '1');
    assert.strictEqual(liveLosers.bottom.score, '');

    const losersFinal = parsed.losers[5].matches[0];
    assert.strictEqual(losersFinal.number, 29);
    assert.strictEqual(losersFinal.top.name, 'FEAR');
    assert.strictEqual(losersFinal.bottom.tbd, true);
    assert.strictEqual(losersFinal.bottom.placeholder, 'Winner of Match 28');

    const grandFinal = parsed.finals[0];
    assert.strictEqual(grandFinal.number, 30);
    assert.strictEqual(grandFinal.title, 'Grand Final');
    assert.strictEqual(grandFinal.top.name, 'FATE');
    assert.strictEqual(grandFinal.top.tbd, false);
    assert.strictEqual(grandFinal.bottom.tbd, true);
    assert.strictEqual(grandFinal.bottom.placeholder, 'Winner of Match 29');

    const reset = parsed.finals[1];
    assert.strictEqual(reset.number, 31);
    assert.strictEqual(reset.title, 'Bracket Reset');
    assert.strictEqual(reset.top.name, 'FATE');
    assert.strictEqual(reset.bottom.placeholder, 'Winner of Match 29');
    assert.ok(reset.statusText.includes('winners finalist loses the first series'));

    assert.strictEqual(bracketSync.parseBracketHqHtml('<html></html>', 'https://brackethq.com/b/x/'), null);
    assert.strictEqual(bracketSync.normalizeBracketData({ url: 'javascript:alert(1)', winners: [] }), null);
    assert.ok(bracketSync.normalizeBracketData(parsed).winners.length === 4);
    await assert.rejects(
      () => bracketSync.fetchBracketPage('https://example.com/bracket'),
      /Only Bracket HQ links/,
    );

    const rawLeague = league.load();
    const state = liveLeague.normalizeState({});
    const link = {
      url: 'https://brackethq.com/b/gshtd/',
      messageId: '40',
      channelId: '1537596487960231946',
      authorId: '1377076510896291941',
      postedAt: '2026-12-02T20:03:07.171Z',
    };
    liveLeague.applyBracketLinkToState(state, link, '2026-12-28T06:00:00.000Z');
    const appliedData = liveLeague.applyBracketDataToState(
      state,
      link.url,
      { ...parsed, fetchedAt: '2026-12-28T06:00:00.500Z' },
      '2026-12-28T06:00:01.000Z',
    );
    assert.strictEqual(appliedData.applied, true);
    assert.strictEqual(appliedData.changed, true);
    assert.strictEqual(state.bracketData.url, link.url);
    assert.strictEqual(state.bracketData.fetchedAt, '2026-12-28T06:00:00.500Z');
    const duplicateData = liveLeague.applyBracketDataToState(state, link.url, state.bracketData, '2026-12-28T06:05:00.000Z');
    assert.strictEqual(duplicateData.duplicate, true);

    const changedParsed = JSON.parse(JSON.stringify(parsed));
    changedParsed.finals[0].top.score = '3';
    const changedData = liveLeague.applyBracketDataToState(
      state,
      link.url,
      { ...changedParsed, fetchedAt: '2026-12-28T07:00:00.000Z' },
      '2026-12-28T07:00:01.000Z',
    );
    assert.strictEqual(changedData.applied, true);
    assert.strictEqual(changedData.changed, true);
    assert.strictEqual(state.bracketData.finals[0].top.score, '3');

    const persistedData = liveLeague.normalizeState(JSON.parse(JSON.stringify(state)));
    const builtWithData = league.buildLive(rawLeague, { teamStats: persistedData });
    assert.strictEqual(builtWithData.bracketData.url, link.url);
    assert.strictEqual(builtWithData.bracketData.finals[0].top.score, '3');
    assert.strictEqual(builtWithData.bracket.data.fetchedAt, '2026-12-28T07:00:00.000Z');
    assert.strictEqual(builtWithData.bracket.data.url, link.url);
    const summary = league.seasonSummary(builtWithData);
    assert.strictEqual(summary.bracketLink.url, link.url);
    assert.strictEqual(summary.bracketData.finals.length, 2);
    assert.strictEqual(summary.bracketData.winners[0].matches[0].top.name, 'FATE');

    const moved = liveLeague.applyBracketLinkToState(state, {
      ...link,
      url: 'https://brackethq.com/b/new/',
      messageId: '41',
    }, '2026-12-29T00:00:00.000Z');
    assert.strictEqual(moved.applied, true);
    assert.strictEqual(moved.changed, true);
    assert.strictEqual(state.bracketData, null);
    const builtMoved = league.buildLive(rawLeague, { teamStats: state });
    assert.strictEqual(builtMoved.bracketData, null);
    assert.strictEqual(builtMoved.bracket.url, 'https://brackethq.com/b/new/');
    assert.strictEqual(builtMoved.bracket.data, undefined);
  }

  // ---------------------------------------------------------------- live AutoRef status
  {
    const parseda = parseAgentEvent('round: round 2 ready; runners run / taggers tag', 1700000000000);
    assert.strictEqual(parseda.category, 'round');
    assert.strictEqual(parseda.message, 'round 2 ready; runners run / taggers tag');
    const parsedJoin = parseCommandLine('123|JOIN:ABCD:8:FATE:Pure:1:Bracket');
    assert.strictEqual(parsedJoin.action, 'JOIN');
    assert.strictEqual(parsedJoin.team1, 'FATE');
    assert.strictEqual(parsedJoin.team2, 'Pure');
    assert.strictEqual(parsedJoin.caster, true);
    assert.strictEqual(parsedJoin.targetPlayers, 8);
    assert.strictEqual(parseCommandLine('123|NONE').action, 'NONE');

    let clock = 1700000000000;
    const tracker = createStatusTracker({ onlineWindowMs: 5000, now: () => clock });
    assert.strictEqual(tracker.snapshot().status, 'offline');
    tracker.noteAgentPoll({ game: false, mod: false });
    assert.strictEqual(tracker.snapshot().status, 'waiting');
    tracker.noteAgentPoll({ game: true, mod: true });
    assert.strictEqual(tracker.snapshot().status, 'idle');
    tracker.setCommand('456|JOIN:ABCD:9:FATE:Pure:0:Bracket');
    let snap = tracker.snapshot();
    assert.strictEqual(snap.session.team1, 'FATE');
    assert.strictEqual(snap.session.team2, 'Pure');
    assert.strictEqual(snap.status, 'match');
    tracker.noteEvent('plugin: AutoRef 3.20.0 loaded');
    tracker.noteEvent('room: in room ABCD (4/9 players)');
    tracker.noteEvent('match: full lobby 9/9; starting pre-match instructions');
    snap = tracker.snapshot();
    assert.strictEqual(snap.pluginVersion, '3.20.0');
    assert.strictEqual(snap.session.playersJoined, 4);
    assert.strictEqual(snap.status, 'prematch');
    tracker.noteEvent('round: round 2 ready; runners run / taggers tag');
    snap = tracker.snapshot();
    assert.strictEqual(snap.status, 'live');
    assert.strictEqual(snap.session.round, 2);
    tracker.noteEvent('plugin: live heartbeat Round 2 half 1 20.0/240s ended=False');
    tracker.noteEvent('plugin: error (recovered) live tag check: collection was modified');
    snap = tracker.snapshot();
    assert.ok(snap.events.some((e) => e.category === 'plugin' && e.message.includes('Live: Round 2 half 1 20.0/240s')));
    assert.ok(snap.events.some((e) => e.category === 'plugin' && e.message.includes('Recovered error: live tag check')));
    tracker.noteEvent('plugin: match won 5-3; force-closing Gorilla Tag');
    snap = tracker.snapshot();
    assert.strictEqual(snap.status, 'complete');
    assert.strictEqual(snap.lastMatch.team1Score, 5);
    assert.strictEqual(snap.lastMatch.team2Score, 3);
    assert.strictEqual(JSON.stringify(snap).includes('ABCD'), false, 'public status never exposes the room code');
    assert.ok(snap.events.length >= 4);
    clock += 6000;
    assert.strictEqual(tracker.snapshot().status, 'offline');
  }

  // ---------------------------------------------------------------- speech diagnostics stay visible
  {
    let clock = 1700000000000;
    const tracker = createStatusTracker({ onlineWindowMs: 5000, now: () => clock });
    tracker.noteAgentPoll({ game: true, mod: true });
    tracker.noteEvent('speech: prewarm ready 6/6 lines cached');
    tracker.noteEvent('speech: say Everyone please have a matching color code and your team name in your name');
    tracker.noteEvent('speech: transmit "Everyone please..." 2.5s src=AudioClip clip=True tx=True rec=True init=True rst=True vc=FALSE->TRUE ptt=PUSH TO TALK->OPEN MIC paused=False voice=LocalVoiceFramed');
    tracker.noteEvent('speech: heartbeat "Everyone please..." t=0.35s src=AudioClip tx=True rec=True voice=LocalVoiceFramed lvTx=True lvOn=True frames=4 vc=TRUE ptt=OPEN MIC guard=1');
    tracker.noteEvent('speech: tts failed: powershell.exe timed out');
    for (let i = 0; i < 25; i++) tracker.noteEvent('cheat: Spammer [flight]');
    let snap = tracker.snapshot();
    assert.strictEqual(snap.speech.count, 5);
    assert.strictEqual(snap.speech.sayCount, 1);
    assert.strictEqual(snap.speech.transmitCount, 1);
    assert.strictEqual(snap.speech.heartbeatCount, 1);
    assert.strictEqual(snap.speech.errorCount, 1);
    assert.ok(snap.speech.lastPrewarm.includes('prewarm ready'));
    assert.ok(snap.speech.lastSay.includes('matching color code'));
    assert.ok(snap.speech.lastTransmit.includes('ptt=PUSH TO TALK->OPEN MIC'));
    assert.ok(snap.speech.lastError.includes('tts failed'));
    assert.strictEqual(snap.speechEvents.length, 5, 'cheat events never push speech events out');
    assert.ok(snap.speechEvents.some((e) => e.message.includes('transmit')));
    assert.ok(snap.events.length <= 12);
    assert.strictEqual(snap.events.some((e) => e.category === 'speech'), false);
    assert.strictEqual(JSON.stringify(snap.speech).includes('ABCD'), false, 'speech summary is sanitized');

    for (let i = 0; i < 50; i++) tracker.noteEvent('speech: heartbeat "line" t=0.35s frames=' + i);
    snap = tracker.snapshot();
    assert.strictEqual(snap.speechEvents.length, 40, 'speech ring is capped at 40');
    assert.ok(snap.speechEvents[0].message.endsWith('frames=49'), 'newest speech event is first');
    clock += 1000;
  }

  // ---------------------------------------------------------------- status round/cheat/heartbeat mapping
  {
    let clock = 1700000000000;
    const tracker = createStatusTracker({ onlineWindowMs: 5000, now: () => clock });
    tracker.noteAgentPoll({ game: true, mod: true });
    tracker.setCommand('999|JOIN:ABCD:5:TEST:TEST1:0:Seeding');
    tracker.noteEvent('command: JOIN ABCD | TEST vs TEST1 | target=5 | Seeding');
    tracker.noteEvent('plugin: AutoRef 3.30.0 loaded');
    tracker.noteEvent('plugin: match heartbeat WaitingForColors round=1 half=2 players=4/5');
    let snap = tracker.snapshot();
    assert.strictEqual(snap.session.round, 1);
    assert.strictEqual(snap.session.roundHalf, 2);
    assert.strictEqual(snap.matchHeartbeat.state, 'WaitingForColors');
    assert.strictEqual(snap.matchHeartbeat.players, 4);
    assert.strictEqual(snap.matchHeartbeat.targetPlayers, 5);
    assert.ok(snap.events.some((e) => e.category === 'match' && e.message.includes('waiting for matching colors')));
    assert.strictEqual(JSON.stringify(snap).includes('ABCD'), false);

    tracker.noteEvent('round: round 1 half 2 waiting for matching team color codes');
    tracker.noteEvent('round: color wait: TEST1 color codes do not match (expected 9,9,9): TEST1ZYRUS');
    tracker.noteEvent('round: round 1 half 2 team color codes matched');
    tracker.noteEvent('round: round 1 half 2 ready; starting countdown');
    tracker.noteEvent('round: round 1 half 2 released; runners run / taggers tag');
    snap = tracker.snapshot();
    assert.ok(snap.events.some((e) => e.message === 'Round 1 half 2: waiting for matching color codes'));
    assert.ok(snap.events.some((e) => e.message.includes('Color codes: TEST1 color codes do not match')));
    assert.ok(snap.events.some((e) => e.message === 'Round 1 half 2: color codes matched'));
    assert.ok(snap.events.some((e) => e.message === 'Round 1 half 2: taggers ready — starting countdown'));
    assert.ok(snap.events.some((e) => e.message === 'Round 1 half 2: live — runners run / taggers tag'));
    assert.strictEqual(snap.matchHeartbeat.state, 'WaitingForColors');

    tracker.noteEvent('plugin: match heartbeat RoundLive round=1 half=2 players=4/5 timer=20.5s');
    snap = tracker.snapshot();
    assert.strictEqual(snap.matchHeartbeat.state, 'RoundLive');
    assert.strictEqual(snap.matchHeartbeat.timerSeconds, 20.5);
    assert.ok(snap.events.some((e) => e.message.includes('round live (round 1 half 2)')));

    tracker.noteEvent('round: Waiting on the gazebo roof or table for: 1 player: TESTSOVA');
    tracker.noteEvent('round: tagger wait detail: roofY=8.3 tableMinY=2.9 | TESTSOVA=(0,0,0) in=no');
    snap = tracker.snapshot();
    const detailShown = snap.events.some((e) => e.message.includes('tagger wait detail'));
    assert.strictEqual(detailShown, false, 'per-tagger diagnostics stay out of the public feed');
    assert.ok(snap.events.some((e) => e.message === 'Waiting for taggers: 1 player: TESTSOVA'));

    tracker.noteEvent('round: round 1 half 2 complete: all runners tagged');
    snap = tracker.snapshot();
    assert.ok(snap.events.some((e) => e.message === 'Round 1 half 2 complete: all runners tagged'));

    tracker.noteEvent('cheat: TESTSOVA [flight]');
    tracker.noteEvent('cheat: trying OBS replay for TESTSOVA');
    tracker.noteEvent('cheat: OBS replay unavailable for TESTSOVA (HTTP 500); recording in-game clip');
    tracker.noteEvent('cheat: recording 640x360@10 for TESTSOVA');
    tracker.noteEvent('cheat: captured 80 frames 640x360@10 for TESTSOVA');
    tracker.noteEvent('cheat: clip uploaded: clip-1.json');
    tracker.noteEvent('cheat: OBS clip uploaded for TESTSOVA [flight]');
    snap = tracker.snapshot();
    assert.ok(snap.events.some((e) => e.message === 'Suspicious activity detected: TESTSOVA [flight]'));
    assert.ok(snap.events.some((e) => e.message.includes('saving OBS Replay Buffer clip')));
    assert.ok(snap.events.some((e) => e.message.includes('OBS replay unavailable; using in-game evidence clip')));
    assert.ok(snap.events.some((e) => e.message.includes('In-game evidence clip captured')));
    assert.ok(snap.events.some((e) => e.message === 'Suspicious clip sent to admins for review'));
    assert.ok(snap.events.some((e) => e.message.includes('OBS clip saved; uploading to admins')));
    // Repeating the same mapped line inside 20s does not flood the 12-item public feed.
    const before = tracker.snapshot().events.length;
    for (let i = 0; i < 5; i++) tracker.noteEvent('cheat: clip uploaded: clip-1.json');
    assert.strictEqual(tracker.snapshot().events.length, before);

    tracker.noteEvent('plugin: match heartbeat MatchOver round=1 half=2 players=5/5');
    snap = tracker.snapshot();
    assert.strictEqual(snap.status, 'complete');
    assert.strictEqual(snap.matchHeartbeat.state, 'MatchOver');
    clock += 1000;
  }

  // ---------------------------------------------------------------- public API live payloads
  {
    const { handleSiteApi } = require('./site-api');
    function callApi(urlPath, deps) {
      return new Promise((resolve, reject) => {
        const res = {
          status: 0,
          headers: {},
          writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers || {}); },
          end(body) { resolve({ status: this.status, headers: this.headers, body: body == null ? '' : String(body) }); },
        };
        handleSiteApi({ url: urlPath, method: 'GET', headers: {} }, res, deps || {})
          .then((handled) => { if (!handled) reject(new Error('not handled')); })
          .catch(reject);
      });
    }
    let clock = 1700000000000;
    const tracker = createStatusTracker({ onlineWindowMs: 5000, now: () => clock });
    tracker.noteAgentPoll({ game: true, mod: true });
    tracker.setCommand('789|JOIN:WXYZ:8:FATE:Pure:0:Seeding');
    tracker.noteEvent('plugin: AutoRef 3.20.0 loaded');
    tracker.noteEvent('round: round 1 ready; runners run / taggers tag');
    tracker.noteEvent('plugin: match heartbeat RoundLive round=1 half=1 players=5/5 timer=12.0s');
    tracker.noteEvent('speech: prewarm ready 6/6 lines cached');
    tracker.noteEvent('speech: say Test line');
    tracker.noteEvent('speech: heartbeat "Test line" t=0.35s frames=5');
    const deps = {
      getClient: () => ({ isReady: () => true, user: { tag: 'MMM#0001' } }),
      getStatus: () => ({ agentOnline: true, gameRunning: true, modOnline: true }),
      getAutorefStatus: () => tracker.snapshot(),
    };
    const autorefRes = await callApi('/public/autoref', deps);
    assert.strictEqual(autorefRes.status, 200);
    const autorefBody = JSON.parse(autorefRes.body);
    assert.strictEqual(autorefBody.status, 'live');
    assert.strictEqual(autorefBody.session.team1, 'FATE');
    assert.strictEqual(autorefBody.session.roundHalf, 1);
    assert.strictEqual(autorefBody.matchHeartbeat.state, 'RoundLive');
    assert.strictEqual(autorefBody.matchHeartbeat.timerSeconds, 12);
    assert.strictEqual(autorefBody.botOnline, true);
    assert.strictEqual(JSON.stringify(autorefBody).includes('WXYZ'), false);
    assert.strictEqual(autorefBody.speech.lastSay, 'say Test line');
    assert.strictEqual(autorefBody.speech.heartbeatCount, 1);
    assert.ok(Array.isArray(autorefBody.speechEvents) && autorefBody.speechEvents.length === 3);
    assert.ok(autorefBody.speechEvents[0].message.includes('heartbeat'));
    const teamsRes = await callApi('/public/teams', deps);
    assert.strictEqual(teamsRes.status, 200);
    const teamsBody = JSON.parse(teamsRes.body);
    assert.ok(Array.isArray(teamsBody.teams) && teamsBody.teams.length >= 28);
    assert.ok(teamsBody.live && Array.isArray(teamsBody.live.discordTeams));
    const leagueRes = await callApi('/public/league', deps);
    assert.strictEqual(leagueRes.status, 200);
    const leagueBody = JSON.parse(leagueRes.body);
    assert.strictEqual(leagueBody.teams.length, leagueBody.standings.length);
    assert.strictEqual(leagueBody.teamCount, leagueBody.teams.length);
    assert.ok('bracketUrl' in leagueBody);
    assert.ok('bracketData' in leagueBody);
    const bracketRes = await callApi('/public/bracket', deps);
    assert.strictEqual(bracketRes.status, 200);
    const bracketBody = JSON.parse(bracketRes.body);
    assert.ok('url' in bracketBody && 'link' in bracketBody && 'data' in bracketBody && 'bracket' in bracketBody);
    const seasonRes = await callApi('/public/season', deps);
    assert.strictEqual(seasonRes.status, 200);
    const seasonBody = JSON.parse(seasonRes.body);
    assert.ok('bracketUrl' in seasonBody && 'bracketLink' in seasonBody && 'bracketData' in seasonBody);
    const healthRes = await callApi('/health', deps);
    const healthBody = JSON.parse(healthRes.body);
    assert.strictEqual(healthBody.autorefStatus, 'live');
    assert.strictEqual(healthBody.currentMatch.team1, 'FATE');
    assert.strictEqual(healthBody.pluginVersion, '3.20.0');
    assert.strictEqual(healthBody.currentMatch.roundHalf, 1);
    assert.strictEqual(healthBody.matchHeartbeat.state, 'RoundLive');
    assert.strictEqual(healthBody.speech.lastSay, 'say Test line');
    assert.ok(Array.isArray(healthBody.speechEvents) && healthBody.speechEvents.length === 3);
    assert.ok(healthBody.league && healthBody.league.teams >= 28);
    assert.ok(healthBody.league.syncedAt);
    assert.ok('bracketResolved' in healthBody.league);
    assert.ok('bracketData' in healthBody.league);
  }

  // ---------------------------------------------------------------- player portal role sync + match stats
  {
    const siteApi = require('./site-api');
    const { _test } = siteApi;
    const leagueData = league.load();
    const mockRoles = [
      { id: '1', name: '@everyone', position: 0 },
      { id: '2', name: '——————-Team Roles——————-', position: 49 },
      { id: '3', name: '——————- Misc Roles——————-', position: 31 },
      { id: '4', name: 'FATE', position: 40 },
      { id: '5', name: 'TEST', position: 1 },
      { id: '6', name: 'Captain', position: 47 },
      { id: '7', name: 'Head Caster', position: 64 },
      { id: '8', name: 'Season 1 Champion', position: 22 },
      { id: '9', name: 'Youtube Access', position: 71 },
    ];
    const names = (list) => list.map((role) => role.name);
    assert.deepStrictEqual(names(_test.teamRolesForMember({ roles: ['4', '6'] }, mockRoles, leagueData, [])), ['FATE']);
    assert.deepStrictEqual(names(_test.teamRolesForMember({ roles: ['5', '6', '7', '8', '9'] }, mockRoles, leagueData, [])), ['TEST']);
    assert.deepStrictEqual(names(_test.teamRolesForMember({ roles: ['6', '7', '8', '9'] }, mockRoles, leagueData, [])), []);

    const candidates = _test.buildMatchCandidates([
      { id: '1101643714033623120', username: 'banner1234', globalName: '', nick: '', avatar: '', roles: ['5', '6'] },
    ], mockRoles, leagueData);
    const inGame = _test.resolveMatchPlayer({ gameName: 'TESTBANNER', team: 'TEST' }, candidates);
    assert.ok(inGame && inGame.discordId === '1101643714033623120');
    assert.strictEqual(inGame.teamMatch, true);
    assert.ok(_test.resolveMatchPlayer({ gameName: 'BANNER1234', team: 'TEST' }, candidates));
    assert.strictEqual(_test.resolveMatchPlayer({ gameName: 'RANDOMGUY', team: 'TEST' }, candidates), null);

    const record = _test.blankPlayer('1101643714033623120');
    record.username = 'banner1234';
    _test.mergeLeagueHistory(record);
    assert.ok(record.teamHistory.some((t) => t.name === 'Freaks' && t.retired && t.captain));
    _test.applyMatchPlayer(record, {
      team: 'TEST', tags: 3, longestRunSeconds: 142.5, runSeconds: 310, runRounds: 4, timeCaps: 1, wins: 1, losses: 0,
    }, { winnerTeam: 'TEST', team1: 'TEST', team2: 'FATE' });
    assert.strictEqual(record.team, 'TEST');
    assert.strictEqual(record.totalTags, 3);
    assert.strictEqual(record.longestRunSeconds, 142.5);
    assert.strictEqual(record.timeCaps, 1);
    assert.strictEqual(record.wins, 1);
    assert.strictEqual(record.losses, 0);
    assert.strictEqual(record.averageRunSeconds, 77.5);
  }

  // ---------------------------------------------------------------- rankings + rating metrics
  {
    const rank = require('./rankings');
    const stats = rank.aggregate({
      wins: 8,
      losses: 2,
      totalTags: 40,
      roundsPlayed: 20,
      runRounds: 10,
      averageRunSeconds: 120,
      timeCaps: 5,
    });
    assert.strictEqual(stats.matchesPlayed, 10);
    assert.strictEqual(stats.winRate, 0.8);
    assert.strictEqual(stats.tagsPerRound, 2);
    assert.strictEqual(stats.timeCapRate, 0.5);
    assert.strictEqual(rank.aggregate({}).matchesPlayed, null);
    assert.strictEqual(rank.aggregate({ totalTags: 10 }).tagsPerRound, null);

    // Weighted rating re-normalizes over the verified components only.
    assert.strictEqual(rank.playerRating({ winRate: 1 }), 1000);
    assert.strictEqual(rank.playerRating({ averageRunSeconds: 120 }, 240), 500);
    assert.strictEqual(rank.playerRating({ averageRunSeconds: 240 }, 240), 1000);
    assert.strictEqual(rank.playerRating({ tagsPerRound: 1 }), 1000);
    assert.strictEqual(rank.playerRating({}), null);

    const records = [
      {
        id: '1', name: 'Alpha', team: 'FATE', season: 'Season X',
        wins: 8, losses: 2, totalTags: 40, roundsPlayed: 20, runRounds: 10,
        averageRunSeconds: 120, timeCaps: 5, longestRunSeconds: 200,
        seasonStats: {
          'Season X': {
            wins: 5, losses: 1, totalTags: 25, roundsPlayed: 12, runRounds: 6,
            averageRunSeconds: 130, timeCaps: 3, longestRunSeconds: 200,
          },
        },
      },
      {
        id: '2', name: 'Bravo', team: 'FATE', season: 'Season X',
        wins: 6, losses: 4, totalTags: 30, roundsPlayed: 15, runRounds: 10,
        averageRunSeconds: 96, timeCaps: 2, longestRunSeconds: 180,
        seasonStats: {
          'Season X': {
            wins: 2, losses: 3, totalTags: 10, roundsPlayed: 7, runRounds: 4,
            averageRunSeconds: 80, timeCaps: 1, longestRunSeconds: 120,
          },
        },
      },
      {
        id: '3', name: 'Charlie', team: 'Pure', season: 'Season IX',
        wins: 4, losses: 6, totalTags: 12, roundsPlayed: 12, runRounds: 8,
        averageRunSeconds: 60, timeCaps: 1, longestRunSeconds: 90,
      },
      { id: '4', name: 'NoStats', team: '', season: 'Season X' },
    ];
    const ranked = rank.rankPlayers(records, { currentSeason: 'Season X', timeCapSeconds: 240 });
    const a = ranked.byId.get('1');
    const b = ranked.byId.get('2');
    const c = ranked.byId.get('3');
    const none = ranked.byId.get('4');
    assert.ok(a && b && c && none);
    assert.ok(a.rating > b.rating && b.rating > c.rating);
    assert.strictEqual(a.globalRank, 1);
    assert.strictEqual(b.globalRank, 2);
    assert.strictEqual(c.globalRank, 3);
    assert.strictEqual(none.rating, null);
    assert.strictEqual(none.globalRank, null);
    assert.strictEqual(a.groupRank, 1);
    assert.strictEqual(b.groupRank, 2);
    assert.strictEqual(c.groupRank, 1);
    assert.strictEqual(none.groupRank, null);
    assert.strictEqual(a.seasonRank, 1);
    assert.strictEqual(b.seasonRank, 2);
    // Charlie has no season bucket, so is not given a current-season rank.
    assert.strictEqual(c.seasonRank, null);
    assert.strictEqual(c.winRateRank, 3);
    assert.ok(a.season.tagsPerRound > 0 && a.season.rating != null);

    // Deterministic ordinal global rank + shared competition rating rank for teams.
    const teamRanking = rank.rankTeams(
      [
        { name: 'Alpha', wins: 4, losses: 0, played: 4, winPct: 1, diff: 8 },
        { name: 'Bravo', wins: 4, losses: 0, played: 4, winPct: 1, diff: 8 },
        { name: 'Avalanche', wins: 2, losses: 2, played: 4, winPct: 0.5, diff: 0 },
      ],
      [
        { rank: 1, name: 'Alpha' },
        { rank: 1, name: 'Bravo' },
        { rank: 3, name: 'Avalanche' },
      ],
      [{ season: 1, team: 'AVL', teamName: 'Avalanche' }, { season: 2, team: 'AVL', teamName: 'Avalanche' }],
      [{ name: 'Avalanche', tag: 'AVL' }],
    );
    assert.strictEqual(teamRanking.byKey.get('alpha').globalRank, 1);
    assert.strictEqual(teamRanking.byKey.get('bravo').globalRank, 2);
    assert.strictEqual(teamRanking.byKey.get('alpha').ratingRank, 1);
    assert.strictEqual(teamRanking.byKey.get('bravo').ratingRank, 1);
    assert.strictEqual(teamRanking.byKey.get('avalanche').championships, 2);
    assert.strictEqual(teamRanking.byKey.get('avalanche').seasonRank, 3);

    const siteApi = require('./site-api');
    const siteTest = siteApi._test;
    const live = require('./league').buildLive(league.load(), {});
    assert.ok(live.teamRankings.length >= 28);
    const topTeam = live.teams.find((team) => team.globalRank === 1);
    assert.ok(topTeam && Number.isFinite(topTeam.rating));
    assert.ok(live.teams.every((team) => team.rating != null && team.ratingRank != null && team.seasonRank != null));
    assert.ok(live.standings.every((row) => row.rating != null && row.globalRank != null));

    // Match reports accumulate both all-time and per-season buckets.
    const p = siteTest.blankPlayer('99');
    p.name = 'Accumulator';
    p.username = 'acc';
    p.team = 'FATE';
    siteTest.applyMatchPlayer(p, { team: 'FATE', tags: 3, runSeconds: 200, runRounds: 2, roundsPlayed: 4, timeCaps: 1, wins: 1, losses: 0 }, { winnerTeam: 'FATE', team1: 'FATE', team2: 'Pure' });
    siteTest.applyMatchPlayer(p, { team: 'FATE', tags: 5, runSeconds: 160, runRounds: 2, roundsPlayed: 6, timeCaps: 1, wins: 0, losses: 1 }, { winnerTeam: 'Pure', team1: 'FATE', team2: 'Pure' });
    assert.strictEqual(p.roundsPlayed, 10);
    assert.strictEqual(p.totalTags, 8);
    assert.strictEqual(p.wins, 1);
    assert.strictEqual(p.losses, 1);
    assert.strictEqual(p.averageRunSeconds, 90);
    const seasonKey = Object.keys(p.seasonStats)[0];
    assert.ok(seasonKey);
    assert.strictEqual(p.seasonStats[seasonKey].roundsPlayed, 10);
    assert.strictEqual(p.seasonStats[seasonKey].totalTags, 8);
    assert.strictEqual(p.seasonStats[seasonKey].wins, 1);

    const ctx = rank.rankPlayers([p], { currentSeason: p.season, timeCapSeconds: 240 });
    const pub = siteTest.publicPlayer(p, ctx);
    assert.strictEqual(pub.matchesPlayed, 2);
    assert.strictEqual(pub.games, 2);
    assert.strictEqual(pub.winRate, 0.5);
    assert.strictEqual(pub.roundsPlayed, 10);
    assert.strictEqual(pub.tagsPerRound, 0.8);
    assert.strictEqual(pub.averageRunSeconds, 90);
    assert.strictEqual(pub.globalRank, 1);
    assert.strictEqual(pub.seasonRank, 1);
    assert.strictEqual(pub.groupRank, 1);
    assert.strictEqual(pub.winRateRank, 1);
    assert.deepStrictEqual(pub.ranks, { global: 1, season: 1, group: 1, winRate: 1 });
    assert.strictEqual(pub.statsRecorded, true);

    // Public rankings endpoint exposes both verified team and player rankings.
    const { handleSiteApi } = siteApi;
    const apiGet = (urlPath) => new Promise((resolve, reject) => {
      const res = {
        status: 0,
        headers: {},
        writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers || {}); },
        end(body) { resolve({ status: this.status, headers: this.headers, body: body == null ? '' : String(body) }); },
      };
      handleSiteApi({ url: urlPath, method: 'GET', headers: {} }, res, {})
        .then((handled) => { if (!handled) reject(new Error('not handled')); })
        .catch(reject);
    });
    const rankRes = await apiGet('/public/rankings');
    assert.strictEqual(rankRes.status, 200);
    const rankBody = JSON.parse(rankRes.body);
    assert.ok(Array.isArray(rankBody.players));
    assert.strictEqual(rankBody.teamCount, rankBody.teams.length);
    assert.ok(rankBody.teams.length >= 28);
    assert.ok(rankBody.teams.every((team) => team.globalRank != null && team.ratingRank != null && team.seasonRank != null));
    assert.ok(rankBody.formulas && rankBody.formulas.playerRating && rankBody.formulas.teamRating);
    assert.ok(rankBody.timeCapSeconds > 0);
    const playerStatsRes = await apiGet('/public/player-stats');
    assert.strictEqual(playerStatsRes.status, 200);
    const playerStatsBody = JSON.parse(playerStatsRes.body);
    assert.ok(playerStatsBody.formulas && Array.isArray(playerStatsBody.players));
    assert.strictEqual(playerStatsBody.season, rankBody.season);
    assert.strictEqual(playerStatsBody.timeCapSeconds, rankBody.timeCapSeconds);
    assert.strictEqual(playerStatsBody.count, playerStatsBody.players.length);
    for (const urlPath of ['/public/league', '/public/standings']) {
      const res = await apiGet(urlPath);
      assert.strictEqual(res.status, 200);
      const body = JSON.parse(res.body);
      assert.ok(Array.isArray(body.teamRankings) && body.teamRankings.length >= 28);
      assert.ok(body.teamRankings.every((team) => team.rating != null && team.ratingRank != null && team.globalRank != null && team.seasonRank != null));
      assert.ok(body.teamRankingFormula && Array.isArray(body.teamRankingFormula.components));
      assert.ok(body.standings.every((row) => row.rating != null && row.ratingRank != null && row.globalRank != null && row.seasonRank === row.rank));
      if (urlPath === '/public/league') {
        assert.ok(body.teams.every((team) => team.rating != null && team.ratingRank != null && team.globalRank != null && team.seasonRank != null));
      }
    }

    // Legacy single-aggregate records are snapshotted into their labelled
    // season before new results are applied, so season stats stay separate.
    const legacy = siteTest.blankPlayer('101');
    legacy.name = 'Legacy';
    legacy.team = 'Pure';
    legacy.season = 'Season IX';
    legacy.wins = 3;
    legacy.losses = 1;
    legacy.totalTags = 12;
    legacy.roundsPlayed = 8;
    legacy.runRounds = 4;
    legacy.averageRunSeconds = 100;
    legacy.timeCaps = 2;
    siteTest.applyMatchPlayer(legacy, { team: 'Pure', tags: 4, runSeconds: 120, runRounds: 2, roundsPlayed: 4, timeCaps: 1, wins: 1, losses: 0 }, { winnerTeam: 'Pure', team1: 'Pure', team2: 'FATE' });
    assert.strictEqual(legacy.wins, 4);
    assert.strictEqual(legacy.losses, 1);
    assert.strictEqual(legacy.roundsPlayed, 12);
    assert.strictEqual(legacy.totalTags, 16);
    assert.strictEqual(legacy.seasonStats['Season IX'].wins, 3);
    assert.strictEqual(legacy.seasonStats['Season IX'].roundsPlayed, 8);
    assert.strictEqual(legacy.seasonStats['Season IX'].totalTags, 12);
    const currentBucket = Object.entries(legacy.seasonStats).find(([label]) => label !== 'Season IX');
    assert.ok(currentBucket, 'new result should open a current-season bucket');
    assert.strictEqual(currentBucket[1].wins, 1);
    assert.strictEqual(currentBucket[1].roundsPlayed, 4);
    // Season labels are matched case-insensitively and bucket totals are not
    // mixed with all-time totals when ranking by season.
    const legacyRanked = rank.rankPlayers([legacy], { currentSeason: 'season ix', timeCapSeconds: 240 });
    const legacyInfo = legacyRanked.byId.get('101');
    assert.ok(legacyInfo.total.rating != null);
    assert.ok(legacyInfo.season && legacyInfo.season.matchesPlayed === 4);
    assert.strictEqual(legacyInfo.season.matchesPlayed, 4);
    assert.strictEqual(legacyInfo.season.totalTags, 12);
  }

  // ---------------------------------------------------------------- persistent player sign-in
  {
    const siteApi = require('./site-api');
    const { handleSiteApi, _test } = siteApi;
    const sessions = _test.sessions;
    function callAuthApi(method, urlPath, headers) {
      return new Promise((resolve, reject) => {
        const res = {
          status: 0,
          headers: {},
          writeHead(status, responseHeaders) { this.status = status; Object.assign(this.headers, responseHeaders || {}); },
          end(body) { resolve({ status: this.status, headers: this.headers, body: body == null ? '' : String(body) }); },
        };
        handleSiteApi({ url: urlPath, method, headers: headers || {} }, res, {})
          .then((handled) => { if (!handled) reject(new Error('not handled')); })
          .catch(reject);
      });
    }

    sessions.clear();
    const userId = '1101643714033623120';
    const profile = {
      name: 'Banner Player',
      username: 'banner1234',
      avatar: 'https://cdn.discordapp.com/avatars/1101643714033623120/a.png',
      banner: '',
    };
    const token = sessions.createToken(userId, profile, new Date().toISOString());
    assert.ok(token.startsWith('s1.'));
    const verified = sessions.verifyToken(token);
    assert.ok(verified);
    assert.strictEqual(verified.userId, userId);
    assert.strictEqual(verified.expiresAt, 0);
    assert.strictEqual(verified.profile.name, 'Banner Player');
    // Tampered tokens are rejected.
    assert.strictEqual(sessions.verifyToken(token.slice(0, -2) + (token.endsWith('aa') ? 'bb' : 'aa')), null);
    assert.strictEqual(sessions.verifyToken('not-a-token'), null);

    // Saving a session writes a non-expiring record and survives a restart.
    assert.strictEqual(sessions.seed(token, userId, profile), true);
    assert.ok(fs.existsSync(sessions.filePath));
    const saved = JSON.parse(fs.readFileSync(sessions.filePath, 'utf8'));
    assert.strictEqual(saved.sessions.length, 1);
    assert.strictEqual(saved.sessions[0].token, token);
    assert.strictEqual(saved.sessions[0].expiresAt, 0);

    let me = await callAuthApi('GET', '/player/me', { authorization: 'Bearer ' + token });
    assert.strictEqual(me.status, 200);
    let meBody = JSON.parse(me.body);
    assert.strictEqual(meBody.id, userId);
    assert.strictEqual(meBody.name, 'Banner Player');

    // Simulated server restart / redeploy: in-memory sessions reload from disk.
    sessions.clear();
    sessions.reload();
    me = await callAuthApi('GET', '/player/me', { authorization: 'Bearer ' + token });
    assert.strictEqual(me.status, 200);

    // Even if the sessions file is lost, the signed token restores the session.
    sessions.clear();
    try { fs.rmSync(sessions.filePath, { force: true }); } catch { }
    me = await callAuthApi('GET', '/player/me', { authorization: 'Bearer ' + token });
    assert.strictEqual(me.status, 200);
    assert.ok(fs.existsSync(sessions.filePath), 'recovered session should be re-saved');

    // Explicit sign-out revokes the token permanently (even against self-heal).
    const out = await callAuthApi('POST', '/auth/logout', { authorization: 'Bearer ' + token });
    assert.strictEqual(out.status, 200);
    const afterLogout = JSON.parse(fs.readFileSync(sessions.filePath, 'utf8'));
    assert.strictEqual(afterLogout.sessions.length, 0);
    assert.strictEqual(afterLogout.revoked.length, 1);
    sessions.clear();
    sessions.reload();
    me = await callAuthApi('GET', '/player/me', { authorization: 'Bearer ' + token });
    assert.strictEqual(me.status, 401);
    assert.strictEqual((await callAuthApi('GET', '/player/me', { authorization: 'Bearer invalid' })).status, 401);
  }

  const running = await gorillaTagRunning();
  assert.strictEqual(typeof running, 'boolean');

  try { fs.rmSync(siteTestDir, { recursive: true, force: true }); } catch { }
  console.log('PASS  helper game-control, command-state, rules, bans, clips and webhook checks');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
