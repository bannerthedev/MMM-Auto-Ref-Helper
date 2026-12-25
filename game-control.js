// Steam launch + process detection for the Gorilla Tag Auto Ref helper.

const { execFile, spawn } = require('child_process');

const GORILLA_TAG_APP_ID = '1533390';
const GORILLA_TAG_IMAGE = 'Gorilla Tag.exe';
const STEAM_URI = `steam://rungameid/${GORILLA_TAG_APP_ID}`;

/** tasklist prints "INFO: No tasks..." when the process is absent. */
function isGorillaTagOutputRunning(stdout) {
  return typeof stdout === 'string' && stdout.toLowerCase().includes(GORILLA_TAG_IMAGE.toLowerCase());
}

/** Resolves true only when tasklist reports Gorilla Tag.exe running. */
function gorillaTagRunning() {
  return new Promise((resolve) => {
    execFile(
      'tasklist.exe',
      ['/FI', `IMAGENAME eq ${GORILLA_TAG_IMAGE}`, '/NH'],
      { windowsHide: true },
      (err, stdout) => {
        resolve(!err && isGorillaTagOutputRunning(stdout || ''));
      },
    );
  });
}

/**
 * Opens the Steam launch URI detached so the helper keeps serving /command while the
 * game boots. Steam handles the URI whether or not its client is already in the tray.
 */
function launchGorillaTag() {
  const child = spawn(
    'cmd.exe',
    ['/c', 'start', '', STEAM_URI],
    { detached: true, stdio: 'ignore', windowsHide: true },
  );
  child.on('error', (err) => {
    console.error('[launch] Failed to launch Gorilla Tag:', err.message);
  });
  child.unref();
  return STEAM_URI;
}

module.exports = {
  GORILLA_TAG_APP_ID,
  GORILLA_TAG_IMAGE,
  STEAM_URI,
  isGorillaTagOutputRunning,
  gorillaTagRunning,
  launchGorillaTag,
};
