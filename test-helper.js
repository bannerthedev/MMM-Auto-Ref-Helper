const assert = require('assert');
const { nextCommand, restampForStartup, parseCommand, isFreshJoin } = require('./command-state');
const { STEAM_URI, isGorillaTagOutputRunning, gorillaTagRunning } = require('./game-control');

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

  const set = nextCommand(1000, 'JOIN:ABCD:8:RED:BLUE', 1500);
  assert.strictEqual(set.id, 1500);
  assert.strictEqual(set.command, '1500|JOIN:ABCD:8:RED:BLUE');

  const bumped = nextCommand(1500, 'READY', 1500);
  assert.strictEqual(bumped.id, 1501, 'ids stay monotonic when clock does not move');

  const restamped = restampForStartup('1000|JOIN:ABCD:8:RED:BLUE', 9000);
  assert.strictEqual(restamped.id, 9000);
  assert.strictEqual(restamped.command, '9000|JOIN:ABCD:8:RED:BLUE');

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

  const running = await gorillaTagRunning();
  assert.strictEqual(typeof running, 'boolean');

  console.log('PASS  helper game-control, command-state and agent parsing checks');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
