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

  const running = await gorillaTagRunning();
  assert.strictEqual(typeof running, 'boolean');

  console.log('PASS  helper game-control, command-state, rules, bans, clips and webhook checks');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
