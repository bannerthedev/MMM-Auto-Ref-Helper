// Encodes AutoRef cheating clip frames without any npm dependencies.
//
// The plugin sends raw frames top row first: RGB565 (2 bytes/pixel little-endian) for
// full-colour MP4 clips, or legacy RGB332 palette indices (1 byte/pixel) which the
// built-in GIF encoder also understands. MP4 clips use FFmpeg; GIF is only kept for
// explicit test/legacy fallbacks. No secret or network access lives here.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const GIF_MIN_CODE_SIZE = 8;
const GIF_CLEAR_CODE = 1 << GIF_MIN_CODE_SIZE;
const GIF_EOI_CODE = GIF_CLEAR_CODE + 1;
const GIF_MAX_CODE = 4095;

let ffmpegCache = { checked: false, path: '' };

// 3 bits red, 3 bits green, 2 bits blue -> 256-colour palette (768 bytes).
const RGB332_PALETTE = Buffer.alloc(256 * 3);
for (let i = 0; i < 256; i++) {
  const r = (i >> 5) & 7;
  const g = (i >> 2) & 7;
  const b = i & 3;
  RGB332_PALETTE[i * 3] = Math.round((r * 255) / 7);
  RGB332_PALETTE[i * 3 + 1] = Math.round((g * 255) / 7);
  RGB332_PALETTE[i * 3 + 2] = Math.round((b * 255) / 3);
}

function bytesPerPixel(frameFormat) {
  const format = String(frameFormat || 'rgb332').toLowerCase();
  if (format === 'rgb332') return 1;
  if (format === 'rgb565') return 2;
  throw new Error('Unsupported clip frame format: ' + frameFormat);
}

function normalizeFrameFormat(frameFormat) {
  const format = String(frameFormat || 'rgb332').toLowerCase();
  bytesPerPixel(format);
  return format;
}

function validateFrames(frames, width, height, frameFormat = 'rgb332') {
  if (!Array.isArray(frames) || !frames.length) throw new Error('No clip frames.');
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 16 || height < 16 || width > 960 || height > 540 ||
      (width % 2) !== 0 || (height % 2) !== 0) {
    throw new Error('Invalid clip dimensions.');
  }
  const format = normalizeFrameFormat(frameFormat);
  const expected = width * height * bytesPerPixel(format);
  for (let i = 0; i < frames.length; i++) {
    if (!Buffer.isBuffer(frames[i]) || frames[i].length !== expected)
      throw new Error(`Frame ${i} has the wrong size.`);
  }
}

/** Expands RGB332 indexed frames into a contiguous top-down RGB24 buffer. */
function expandRgb332(frames, width, height) {
  validateFrames(frames, width, height);
  const frameBytes = width * height;
  const out = Buffer.allocUnsafe(frameBytes * 3 * frames.length);
  let offset = 0;
  for (let f = 0; f < frames.length; f++) {
    const frame = frames[f];
    for (let i = 0; i < frameBytes; i++) {
      const p = frame[i] * 3;
      out[offset++] = RGB332_PALETTE[p];
      out[offset++] = RGB332_PALETTE[p + 1];
      out[offset++] = RGB332_PALETTE[p + 2];
    }
  }
  return out;
}

/** Expands little-endian RGB565 frames into a contiguous top-down RGB24 buffer. */
function expandRgb565(frames, width, height) {
  validateFrames(frames, width, height, 'rgb565');
  const pixels = width * height;
  const out = Buffer.allocUnsafe(pixels * 3 * frames.length);
  let offset = 0;
  for (let f = 0; f < frames.length; f++) {
    const frame = frames[f];
    for (let i = 0; i < pixels; i++) {
      const v = frame[i * 2] | (frame[i * 2 + 1] << 8);
      const r5 = (v >> 11) & 0x1f;
      const g6 = (v >> 5) & 0x3f;
      const b5 = v & 0x1f;
      // Replicate the high bits into the low bits so full-scale maps to 255.
      out[offset++] = (r5 << 3) | (r5 >> 2);
      out[offset++] = (g6 << 2) | (g6 >> 4);
      out[offset++] = (b5 << 3) | (b5 >> 2);
    }
  }
  return out;
}

function expandFrames(frames, width, height, frameFormat = 'rgb332') {
  const format = normalizeFrameFormat(frameFormat);
  if (format === 'rgb565') return expandRgb565(frames, width, height);
  return expandRgb332(frames, width, height);
}

function lzwEncode(pixels) {
  const out = [];
  let bitBuffer = 0;
  let bitCount = 0;
  let codeSize = GIF_MIN_CODE_SIZE + 1;
  let nextCode = GIF_EOI_CODE + 1;
  let dict = new Map();

  function writeCode(code, size) {
    bitBuffer |= code << bitCount;
    bitCount += size;
    while (bitCount >= 8) {
      out.push(bitBuffer & 0xff);
      bitBuffer >>>= 8;
      bitCount -= 8;
    }
  }

  function resetDictionary() {
    dict = new Map();
    codeSize = GIF_MIN_CODE_SIZE + 1;
    nextCode = GIF_EOI_CODE + 1;
  }

  writeCode(GIF_CLEAR_CODE, codeSize);
  if (!pixels || !pixels.length) {
    writeCode(GIF_EOI_CODE, codeSize);
    if (bitCount > 0) out.push(bitBuffer & 0xff);
    return Buffer.from(out);
  }

  let prefix = pixels[0];
  for (let i = 1; i < pixels.length; i++) {
    const next = pixels[i];
    const key = (prefix << 8) | next;
    const existing = dict.get(key);
    if (existing !== undefined) {
      prefix = existing;
      continue;
    }

    writeCode(prefix, codeSize);
    if (nextCode <= GIF_MAX_CODE) {
      dict.set(key, nextCode);
      nextCode++;
      // GIF decoders build their table one code behind the encoder, so the
      // width grows only once the encoder has one more code than fits.
      if (nextCode > (1 << codeSize) && codeSize < 12)
        codeSize++;
    } else {
      writeCode(GIF_CLEAR_CODE, codeSize);
      resetDictionary();
    }
    prefix = next;
  }

  writeCode(prefix, codeSize);
  writeCode(GIF_EOI_CODE, codeSize);
  if (bitCount > 0) out.push(bitBuffer & 0xff);
  return Buffer.from(out);
}

function pushSubBlocks(target, bytes) {
  for (let offset = 0; offset < bytes.length; offset += 255) {
    const length = Math.min(255, bytes.length - offset);
    target.push(length);
    for (let i = 0; i < length; i++)
      target.push(bytes[offset + i]);
  }
  target.push(0x00);
}

function u16(value) {
  return [value & 0xff, (value >> 8) & 0xff];
}

/**
 * Builds an animated GIF89a (infinite loop, 256-colour RGB332 global palette).
 * All frames must be RGB332 palette indices with top-down row order.
 */
function encodeGif(frames, width, height, fps) {
  validateFrames(frames, width, height);
  const delay = Math.max(2, Math.round(100 / (Number(fps) > 0 ? Number(fps) : 5)));
  const chunks = [];

  chunks.push(Buffer.from('GIF89a', 'ascii'));
  chunks.push(Buffer.from([
    ...u16(width), ...u16(height),
    0xf7, // global colour table, 8-bit colour resolution, 256 entries
    0x00,
    0x00,
  ]));
  chunks.push(RGB332_PALETTE);

  // NETSCAPE2.0 application extension: loop forever.
  chunks.push(Buffer.from([
    0x21, 0xff, 0x0b,
    ...Buffer.from('NETSCAPE2.0', 'ascii'),
    0x03, 0x01, 0x00, 0x00, 0x00,
  ]));

  for (let f = 0; f < frames.length; f++) {
    // Graphic control extension: disposal = do not dispose, no transparency.
    chunks.push(Buffer.from([
      0x21, 0xf9, 0x04, 0x04,
      ...u16(delay),
      0x00, 0x00,
    ]));
    // Image descriptor with no local colour table.
    chunks.push(Buffer.from([
      0x2c,
      0x00, 0x00, 0x00, 0x00,
      ...u16(width), ...u16(height),
      0x00,
    ]));
    chunks.push(Buffer.from([GIF_MIN_CODE_SIZE]));
    const blocks = [];
    pushSubBlocks(blocks, lzwEncode(frames[f]));
    chunks.push(Buffer.from(blocks));
  }

  chunks.push(Buffer.from([0x3b]));
  return Buffer.concat(chunks);
}

function findFfmpeg() {
  if (ffmpegCache.checked) return ffmpegCache.path;
  ffmpegCache.checked = true;

  const fromEnv = String(process.env.FFMPEG_PATH || '').trim().replace(/^['"]|['"]$/g, '');
  if (fromEnv && fs.existsSync(fromEnv)) {
    ffmpegCache.path = fromEnv;
    return ffmpegCache.path;
  }

  // setup.ps1 installs a private copy next to agent.js; prefer it even if .env is missing.
  const local = path.join(__dirname, 'ffmpeg', 'bin', 'ffmpeg.exe');
  if (fs.existsSync(local)) {
    ffmpegCache.path = local;
    return ffmpegCache.path;
  }

  try {
    const probe = spawnSync('ffmpeg', ['-version'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 3000,
    });
    if (!probe.error && probe.status === 0) ffmpegCache.path = 'ffmpeg';
  } catch {
    ffmpegCache.path = '';
  }
  return ffmpegCache.path;
}

function resetFfmpegCache() {
  ffmpegCache = { checked: false, path: '' };
}

/** Runs FFmpeg to make a browser/Discord-friendly H.264 MP4; resolves null on failure. */
function encodeMp4(frames, width, height, fps, ffmpegPath, frameFormat = 'rgb332') {
  validateFrames(frames, width, height, frameFormat);
  const raw = expandFrames(frames, width, height, frameFormat);
  const ffmpeg = ffmpegPath || findFfmpeg();
  if (!ffmpeg) return Promise.resolve(null);

  return new Promise((resolve) => {
    let settled = false;
    const outputPath = path.join(os.tmpdir(),
      `autoref-clip-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.mp4`);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch { }
      resolve(value);
    };

    let child;
    try {
      child = spawn(ffmpeg, [
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-f', 'rawvideo',
        '-pix_fmt', 'rgb24',
        '-s', `${width}x${height}`,
        '-r', String(fps),
        '-i', 'pipe:0',
        '-an',
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
        '-c:v', 'libx264',
        '-preset', 'medium',
        '-crf', '18',
        '-profile:v', 'high',
        '-level', '4.0',
        '-movflags', '+faststart',
        outputPath,
      ], {
        stdio: ['pipe', 'ignore', 'pipe'],
        windowsHide: true,
      });
    } catch {
      finish(null);
      return;
    }

    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { }
      finish(null);
    }, 30000);

    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2000) stderr += chunk.toString('utf8');
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      if (settled) return;
      let output = null;
      try {
        if (code === 0 && fs.existsSync(outputPath))
          output = fs.readFileSync(outputPath);
      } catch { }
      if (output && output.length > 100) finish(output);
      else {
        if (stderr) console.warn('[clip] FFmpeg mp4 encoding failed:', stderr.slice(0, 300));
        finish(null);
      }
    });
    child.stdin.on('error', () => { });
    child.stdin.end(raw);
  });
}

// Progressive quality/size tries for OBS replay files. Discord and the cloud
// accept at most 8 MiB, so each attempt is measured and the next one is smaller
// if needed. Audio is dropped so unrelated desktop audio never reaches admins.
const OBS_VIDEO_ATTEMPTS = [
  { crf: 23, width: 1280, height: 720 },
  { crf: 27, width: 1280, height: 720 },
  { crf: 31, width: 960, height: 540 },
  { crf: 35, width: 854, height: 480 },
  { crf: 39, width: 640, height: 360 },
  { crf: 42, width: 426, height: 240 },
];

function runFfmpeg(args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(args[0], args.slice(1), {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ code: -1, stderr: (err && err.message) || String(err) });
      return;
    }
    let stderr = '';
    let settled = false;
    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stderr: error || stderr });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { }
      finish(-1, 'FFmpeg timed out');
    }, timeoutMs);
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2000) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(-1, (err && err.message) || String(err)));
    child.on('close', (code) => finish(code, ''));
  });
}

/**
 * Transcodes an OBS replay MP4 to a browser/Discord-friendly H.264 MP4 capped
 * at maxBytes (default 8 MiB). Tries progressively lower bitrate/resolution
 * until the output fits. Returns { buffer, ext, contentType, encoder, width,
 * height, crf }. Throws when FFmpeg is missing or cannot fit the clip.
 */
async function encodeVideoFile(inputPath, options = {}) {
  const ffmpeg = options.ffmpegPath || findFfmpeg();
  if (!ffmpeg) throw new Error('FFmpeg is required to encode OBS replay clips.');
  let inputStat;
  try { inputStat = fs.statSync(inputPath); } catch { }
  if (!inputStat || !inputStat.isFile() || inputStat.size <= 0)
    throw new Error('OBS replay file is missing or empty.');

  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 8 * 1024 * 1024;
  const attempts = Array.isArray(options.attempts) && options.attempts.length
    ? options.attempts
    : OBS_VIDEO_ATTEMPTS;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 120000;
  let lastSize = 0;
  let lastError = '';

  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    const outputPath = path.join(os.tmpdir(),
      `autoref-obs-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.mp4`);
    const scale = `scale=${attempt.width}:${attempt.height}:force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p`;
    const args = [
      ffmpeg,
      '-hide_banner',
      '-nostdin',
      '-loglevel', 'error',
      '-y',
      '-i', inputPath,
      '-an',
      '-vf', scale,
      '-c:v', 'libx264',
      '-preset', options.preset || 'fast',
      '-crf', String(attempt.crf),
      '-profile:v', 'high',
      '-level', '4.0',
      '-movflags', '+faststart',
      outputPath,
    ];
    const result = await runFfmpeg(args, timeoutMs);
    let output = null;
    try {
      if (result.code === 0 && fs.existsSync(outputPath)) {
        const stat = fs.statSync(outputPath);
        if (stat.size > 100 && stat.size <= maxBytes) output = fs.readFileSync(outputPath);
        else lastSize = stat.size;
      }
    } catch { }
    try { if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch { }
    if (result.code !== 0) lastError = result.stderr || ('FFmpeg exited with code ' + result.code);
    if (output) {
      return {
        buffer: output,
        ext: 'mp4',
        contentType: 'video/mp4',
        encoder: 'ffmpeg-obs',
        width: attempt.width,
        height: attempt.height,
        crf: attempt.crf,
      };
    }
  }
  if (lastSize > maxBytes) {
    throw new Error('OBS replay is too large to compress under ' + maxBytes + ' bytes (last ' + lastSize + ').');
  }
  throw new Error('FFmpeg could not transcode the OBS replay' + (lastError ? ': ' + lastError.slice(0, 200) : '.'));
}

/**
 * Encodes frames to H.264 MP4 with FFmpeg. GIF encoding is only used when a
 * caller explicitly passes { allowGif: true }; the AutoRef agent never does,
 * so clips are never uploaded as animated GIFs.
 */
async function encodeClip(frames, width, height, fps, options = {}) {
  const frameFormat = normalizeFrameFormat(options.frameFormat || 'rgb332');
  validateFrames(frames, width, height, frameFormat);
  const allowGif = options.allowGif === true && frameFormat === 'rgb332';
  const ffmpeg = options.forceGif ? '' : (options.ffmpegPath || findFfmpeg());
  if (!ffmpeg) {
    if (allowGif) {
      return {
        buffer: encodeGif(frames, width, height, fps),
        ext: 'gif',
        contentType: 'image/gif',
        encoder: 'gif',
      };
    }
    throw new Error('FFmpeg is required to encode MP4 cheat clips.');
  }
  try {
    const mp4 = await encodeMp4(frames, width, height, fps, ffmpeg, frameFormat);
    if (mp4 && mp4.length > 100) {
      return { buffer: mp4, ext: 'mp4', contentType: 'video/mp4', encoder: 'ffmpeg' };
    }
  } catch (err) {
    console.warn('[clip] FFmpeg MP4 encoding failed:', err && err.message ? err.message : err);
    if (!allowGif) throw err;
  }
  if (!allowGif) throw new Error('FFmpeg did not produce an MP4 cheat clip.');
  return {
    buffer: encodeGif(frames, width, height, fps),
    ext: 'gif',
    contentType: 'image/gif',
    encoder: 'gif',
  };
}

module.exports = {
  RGB332_PALETTE,
  bytesPerPixel,
  normalizeFrameFormat,
  validateFrames,
  expandRgb332,
  expandRgb565,
  expandFrames,
  lzwEncode,
  encodeGif,
  findFfmpeg,
  resetFfmpegCache,
  encodeMp4,
  encodeVideoFile,
  OBS_VIDEO_ATTEMPTS,
  encodeClip,
};
