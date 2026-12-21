// Frame-exact offline video renderer for QoimaTwin V3 film mode (?film=1&capture=1).
//
// Server behavior:
//   Checks if --url (default http://127.0.0.1:4173) already serves /twin-v3.html.
//   If reachable, reuses that server (useful for an already-running `vite dev` with
//   `/api` proxy when capturing real coordinator runs). Otherwise, spawns a local
//   `vite preview` server serving frontend/dist/ and stops it cleanly on exit.
//
// Usage (from frontend/, after `npm run build` unless reusing an existing server):
//   npm run film:capture -- --from 0 --to 2 --fps 60 --out ./demo.mp4
//   node tools/film-capture.mjs --url-query "run=<A>&runB=<B>" --from 0 --to 6 --hold 4 --fps 60 --out ./film.mp4
//
// Options:
//   --url <origin>       Base URL to reuse or preview port host (default http://127.0.0.1:4173)
//   --url-query <qs>     Extra query params appended to twin-v3.html (e.g. "run=..&runB=..")
//   --from <beat>        Starting beat 0..6 (default 0)
//   --to <beat>          Ending beat 0..6 inclusive (default 6)
//   --hold <seconds>     Hold duration per manual beat 3..6 (default 4)
//   --fps <number>       Output frame rate (default 60)
//   --width <px>         Viewport width (default 1920)
//   --height <px>        Viewport height (default 1080)
//   --out <file.mp4>     Output MP4 path (default ./film-capture.mp4)
//   --ffmpeg <path>      Path to ffmpeg binary (default env FFMPEG or local toolkit binary)
//   --frames-dir <dir>   Directory for intermediate PNG frames (default next to --out)
//   --keep               Keep intermediate PNG frames after encoding
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_FFMPEG =
  'C:/Users/izbas/Documents/Codex/toolkits/blender-runtime/ffmpeg/ffmpeg-9.0.2-essentials_build/bin/ffmpeg.exe';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {
    url: 'http://127.0.0.1:4173',
    urlQuery: '',
    from: 0,
    to: 6,
    hold: 4,
    fps: 60,
    width: 1920,
    height: 1080,
    out: path.resolve(frontendRoot, 'film-capture.mp4'),
    ffmpeg: process.env.FFMPEG || DEFAULT_FFMPEG,
    framesDir: '',
    keep: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    if (a === '--url') out.url = next().replace(/\/$/, '');
    else if (a === '--url-query') out.urlQuery = next().replace(/^[?&]+/, '');
    else if (a === '--from') out.from = Number(next());
    else if (a === '--to') out.to = Number(next());
    else if (a === '--hold') out.hold = Number(next());
    else if (a === '--fps') out.fps = Number(next());
    else if (a === '--width') out.width = Number(next());
    else if (a === '--height') out.height = Number(next());
    else if (a === '--out') out.out = path.resolve(next());
    else if (a === '--ffmpeg') out.ffmpeg = next();
    else if (a === '--frames-dir') out.framesDir = path.resolve(next());
    else if (a === '--keep') out.keep = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node tools/film-capture.mjs [--url <origin>] [--url-query "run=.."] [--from 0] [--to 6] [--hold 4] [--fps 60] [--width 1920] [--height 1080] [--out film.mp4] [--ffmpeg path] [--keep]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (!Number.isFinite(out.fps) || out.fps <= 0 || out.fps > 240) throw new Error(`Invalid --fps: ${out.fps}`);
  if (!Number.isInteger(out.from) || out.from < 0 || out.from > 6) throw new Error(`Invalid --from: ${out.from}`);
  if (!Number.isInteger(out.to) || out.to < out.from || out.to > 6) throw new Error(`Invalid --to: ${out.to}`);
  if (!Number.isFinite(out.hold) || out.hold < 0) throw new Error(`Invalid --hold: ${out.hold}`);
  if (!Number.isInteger(out.width) || out.width <= 0) throw new Error(`Invalid --width: ${out.width}`);
  if (!Number.isInteger(out.height) || out.height <= 0) throw new Error(`Invalid --height: ${out.height}`);
  if (!out.framesDir) {
    const baseName = path.basename(out.out, path.extname(out.out));
    out.framesDir = path.join(path.dirname(out.out), `${baseName}-frames`);
  }
  return out;
}

async function isServerReady(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/twin-v3.html`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureServer(baseUrl) {
  if (await isServerReady(baseUrl)) {
    console.log(`[film-capture] Reusing existing server at ${baseUrl}`);
    return null;
  }
  const parsed = new URL(baseUrl);
  const host = parsed.hostname || '127.0.0.1';
  const port = parsed.port || '4173';
  const distIndex = path.join(frontendRoot, 'dist', 'twin-v3.html');
  if (!existsSync(distIndex)) {
    throw new Error(`No server running at ${baseUrl} and ${distIndex} does not exist. Run "npm run build" first.`);
  }
  const viteBin = path.join(frontendRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  console.log(`[film-capture] Starting vite preview server at ${baseUrl} (serving frontend/dist)`);
  const proc = spawn(
    process.execPath,
    [viteBin, 'preview', '--host', host, '--port', String(port), '--strictPort'],
    { cwd: frontendRoot, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`vite preview exited early (code ${proc.exitCode}): ${stderr}`);
    }
    if (await isServerReady(baseUrl)) {
      console.log(`[film-capture] vite preview ready at ${baseUrl}`);
      return proc;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  proc.kill();
  throw new Error(`Timed out waiting for vite preview at ${baseUrl}: ${stderr}`);
}

function runFfmpeg(ffmpegPath, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'inherit', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}:\n${stderr}`));
    });
  });
}

function fmtSec(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(opts.ffmpeg)) {
    throw new Error(`ffmpeg binary not found at: ${opts.ffmpeg} (configure with --ffmpeg or env FFMPEG)`);
  }

  const totalStart = Date.now();
  mkdirSync(path.dirname(opts.out), { recursive: true });
  rmSync(opts.framesDir, { recursive: true, force: true });
  mkdirSync(opts.framesDir, { recursive: true });

  const serverProc = await ensureServer(opts.url);
  let browser = null;
  const pageErrors = [];
  const consoleErrors = [];

  try {
    const params = new URLSearchParams();
    params.set('film', '1');
    params.set('capture', '1');
    params.set('fps', String(opts.fps));
    params.set('from', String(opts.from));
    params.set('to', String(opts.to));
    params.set('hold', String(opts.hold));
    if (opts.urlQuery) {
      for (const [k, v] of new URLSearchParams(opts.urlQuery).entries()) {
        params.set(k, v);
      }
    }
    const targetUrl = `${opts.url}/twin-v3.html?${params.toString()}`;
    console.log(`[film-capture] Opening headed Chrome with GPU (${opts.width}x${opts.height}, dpr=1)`);
    console.log(`[film-capture] URL: ${targetUrl}`);

    browser = await chromium.launch({
      channel: 'chrome',
      headless: false,
      args: [
        '--use-angle=d3d11',
        '--ignore-gpu-blocklist',
        '--enable-gpu-rasterization',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
      ],
    });
    const context = await browser.newContext({
      viewport: { width: opts.width, height: opts.height },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto(targetUrl, { waitUntil: 'load', timeout: 120_000 });
    await page.waitForFunction(
      () =>
        window.__QOIMA_TWIN_V3__?.snapshot()?.phase === 'ready' &&
        !!window.__QOIMA_FILM_CAPTURE__,
      null,
      { timeout: 180_000 },
    );

    const gpu = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      const ext = gl?.getExtension('WEBGL_debug_renderer_info');
      return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown';
    });
    const totalFrames = await page.evaluate(() => window.__QOIMA_FILM_CAPTURE__.totalFrames);
    console.log(`[film-capture] Ready. GPU: ${gpu}`);
    console.log(`[film-capture] Capturing ${totalFrames} frames (beats ${opts.from}..${opts.to}, ${opts.fps} fps, hold=${opts.hold}s)...`);

    const captureStart = Date.now();
    let captured = 0;
    let lastBeat = -1;

    while (true) {
      const isDone = await page.evaluate(() => window.__QOIMA_FILM_CAPTURE__.done());
      if (isDone) break;

      const stepRes = await page.evaluate(() => window.__QOIMA_FILM_CAPTURE__.step());
      const framePath = path.join(opts.framesDir, `frame-${String(stepRes.frame).padStart(6, '0')}.png`);
      await page.screenshot({ path: framePath, animations: 'allow', timeout: 60_000 });
      captured++;

      const beatChanged = stepRes.beat !== lastBeat;
      lastBeat = stepRes.beat;
      if (beatChanged || captured === 1 || captured % 15 === 0 || captured === totalFrames) {
        const elapsed = Date.now() - captureStart;
        const pct = ((captured / Math.max(1, totalFrames)) * 100).toFixed(1);
        const rate = captured / Math.max(0.001, elapsed / 1000);
        const etaMs = ((totalFrames - captured) / Math.max(0.001, rate)) * 1000;
        console.log(
          `[film-capture] frame ${captured}/${totalFrames} (${pct}%) | beat ${stepRes.beat} | t=${stepRes.t.toFixed(2)}s | ${rate.toFixed(2)} fps cap | elapsed ${fmtSec(elapsed)} | ETA ${fmtSec(etaMs)}`,
        );
      }
      if (stepRes.done) break;
    }

    const captureMs = Date.now() - captureStart;
    console.log(`[film-capture] Captured ${captured} PNG frames in ${fmtSec(captureMs)}.`);

    if (pageErrors.length || consoleErrors.length) {
      console.warn(`[film-capture] Page warnings/errors: pageErrors=${pageErrors.length}, consoleErrors=${consoleErrors.length}`);
      for (const e of [...pageErrors, ...consoleErrors]) console.warn(`  - ${e}`);
    }

    await browser.close();
    browser = null;

    const encodeStart = Date.now();
    console.log(`[film-capture] Encoding MP4 with ffmpeg -> ${opts.out}`);
    const inputPattern = path.join(opts.framesDir, 'frame-%06d.png');
    await runFfmpeg(opts.ffmpeg, [
      '-y',
      '-framerate', String(opts.fps),
      '-start_number', '0',
      '-i', inputPattern,
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-crf', '16',
      '-r', String(opts.fps),
      '-movflags', '+faststart',
      opts.out,
    ]);
    const encodeMs = Date.now() - encodeStart;
    console.log(`[film-capture] Encoded in ${fmtSec(encodeMs)}.`);

    if (!opts.keep) {
      rmSync(opts.framesDir, { recursive: true, force: true });
      console.log(`[film-capture] Cleaned up temporary PNG frames.`);
    } else {
      console.log(`[film-capture] Kept PNG frames at ${opts.framesDir}`);
    }

    const totalMs = Date.now() - totalStart;
    console.log(`[film-capture] Done! Output: ${opts.out} | total ${fmtSec(totalMs)} (capture ${fmtSec(captureMs)}, encode ${fmtSec(encodeMs)})`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (serverProc) {
      serverProc.kill();
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

main().catch((err) => {
  console.error(`[film-capture] FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
