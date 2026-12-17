// HyperFrames job runner (GitHub Actions): claim one queued job from the
// hyperframes-telegram-bot Worker, render with HyperFrames CLI, upload MP4.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { adaptHtml, detectDuration, detectSize } from './hyperframes-adapter.mjs';

// Probe remote <video>/<audio> durations with ffprobe (best effort, 15s cap).
function probeMediaDuration(html) {
  let best = 0;
  for (const tag of html.match(/<(?:video|audio)[^>]*>/gi) || []) {
    const src = (tag.match(/src=["'](https?:[^"']+)["']/i) || [])[1];
    if (!src) continue;
    const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'csv=p=0', src], { encoding: 'utf8', timeout: 15000 });
    const d = parseFloat(r.stdout);
    if (isFinite(d) && d > best) best = d;
  }
  return best;
}


// Runtime duration probe for JS/rAF pages whose timeline static parsing
// cannot see. Virtual clock shim (performance.now/Date.now/rAF/timers)
// stepped in 250ms increments; screenshot hash tracks last visual change.
// Stops after 2s of no change (min 3s), cap 20s. Returns seconds or 0.
export async function probeRuntimeDuration(html, chromePath, size = { width: 1080, height: 1920 }) {
  let puppeteer;
  try { puppeteer = (await import('puppeteer')).default; } catch { return 0; }
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: true, pipe: true,
      executablePath: chromePath || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--mute-audio'],
    });
    const page = await browser.newPage();
    await page.setViewport({ width: Math.round(size.width / 4), height: Math.round(size.height / 4) });
    await page.evaluateOnNewDocument(() => {
      let now = 0, seq = 0;
      const rafQ = new Map(), timers = new Map();
      window.__hf = { rafCount: 0, maxTimerEnd: 0,
        pending: () => rafQ.size + timers.size };
      performance.now = () => now;
      const RealDate = Date;
      window.Date = class extends RealDate {
        constructor(...a) { super(...(a.length ? a : [RealDate.now() - performance.timeOrigin + now])); }
        static now() { return RealDate.now() - performance.timeOrigin + now; }
      };
      window.requestAnimationFrame = (cb) => { const id = ++seq; rafQ.set(id, cb); return id; };
      window.cancelAnimationFrame = (id) => rafQ.delete(id);
      const addTimer = (fn, ms, repeat, args) => {
        const id = ++seq; const end = now + Math.max(0, ms || 0);
        timers.set(id, { fn, end, repeat: repeat ? Math.max(16, ms || 16) : 0, args });
        if (!repeat && end <= 20000) window.__hf.maxTimerEnd = Math.max(window.__hf.maxTimerEnd, end);
        return id;
      };
      window.setTimeout = (fn, ms, ...a) => addTimer(fn, ms, false, a);
      window.setInterval = (fn, ms, ...a) => addTimer(fn, ms, true, a);
      window.clearTimeout = window.clearInterval = (id) => timers.delete(id);
      window.__hfAdvance = (toMs) => {
        // fire timers/rAF in chronological steps of <=50ms so chained
        // setTimeout scenes and rAF loops progress like real playback
        while (now < toMs) {
          now = Math.min(toMs, now + 50);
          for (const [id, t] of [...timers]) {
            if (t.end <= now) {
              if (t.repeat) t.end = now + t.repeat; else timers.delete(id);
              try { typeof t.fn === 'function' && t.fn(...t.args); } catch (e) {}
            }
          }
          const cbs = [...rafQ.values()]; rafQ.clear();
          window.__hf.rafCount += cbs.length;
          for (const cb of cbs) { try { cb(now); } catch (e) {} }
        }
      };
    });
    fs.writeFileSync('hf-probe.html', html);
    await page.goto('file://' + process.cwd() + '/hf-probe.html', { waitUntil: 'load', timeout: 30000 });
    // Shrink layout into the small probe viewport so movement anywhere on
    // the stage changes the screenshot hash (a cropped solid box would not).
    await page.addStyleTag({ content: 'html{zoom:0.25 !important}' }).catch(() => {});
    await new Promise((r) => setTimeout(r, 800)); // let CDN scripts/fonts arrive
    const { createHash } = await import('node:crypto');
    let lastHash = '', lastChange = 0;
    for (let t = 0; t <= 20000; t += 250) {
      await page.evaluate((ms) => window.__hfAdvance && window.__hfAdvance(ms), t);
      const shot = await page.screenshot({ type: 'jpeg', quality: 40 });
      const hash = createHash('md5').update(shot).digest('hex');
      if (hash !== lastHash) { lastHash = hash; lastChange = t; }
      const st = await page.evaluate(() => window.__hf ? { pending: window.__hf.pending(), maxTimerEnd: window.__hf.maxTimerEnd, raf: window.__hf.rafCount } : null);
      if (t >= 3000 && t - lastChange >= 2000 && (!st || st.maxTimerEnd <= t)) {
        const dur = Math.max(lastChange / 1000 + 0.25, (st?.maxTimerEnd || 0) / 1000);
        console.log(`runtime probe: lastChange=${lastChange}ms raf=${st?.raf} maxTimer=${st?.maxTimerEnd}ms -> ${dur}s`);
        return Math.min(20, Math.max(3, Math.ceil(dur * 2) / 2));
      }
      if (t === 20000) {
        const dur = Math.max(lastChange / 1000 + 0.25, 3);
        console.log(`runtime probe: cap reached lastChange=${lastChange}ms -> ${dur}s`);
        return Math.min(20, dur);
      }
    }
    return 0;
  } catch (e) {
    console.log('runtime probe failed:', String(e.message || e).slice(0, 300));
    return 0;
  } finally { try { await browser?.close(); } catch {} }
}

// NOT WORKER_URL: the shared workflow sets that to the old bot's Worker.
const WORKER = process.env.HF_WORKER_URL || 'https://hyperframes-telegram-bot.1ravixo.workers.dev';
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' };


function findChrome() {
  if (process.env.HYPERFRAMES_BROWSER_PATH) return process.env.HYPERFRAMES_BROWSER_PATH;
  for (const c of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium-browser', '/usr/bin/chromium']) {
    if (fs.existsSync(c)) return c;
  }
  return undefined; // puppeteer/hyperframes default
}

export async function runHyperframesJobs() {
  // Drain the whole queue in one Actions run (setup cost paid once).
  for (;;) {
    const queue = await (await fetch(`${WORKER}/queue`, { headers: HEADERS })).json();
    const job = (queue.jobs || []).find((j) => j.status === 'queued');
    if (!job) { console.log('No queued HyperFrames jobs.'); return; }
    const claim = await fetch(`${WORKER}/job/${job.id}/claim`, { method: 'POST', headers: HEADERS });
    if (!claim.ok) { console.log('Claim failed:', claim.status); return; }
    await renderOne(job);
  }
}

async function renderOne(job) {
  const t0 = Date.now();

  try {
    const meta = await (await fetch(`${WORKER}/job/${job.id}`, { headers: HEADERS })).json();
    const html = await (await fetch(`${WORKER}/job/${job.id}/html`, { headers: HEADERS })).text();
    // Caption number overrides; otherwise auto-detect from the HTML itself.
    let duration = meta.duration ? Math.min(20, Math.max(1, meta.duration)) : null;
    let source = duration ? 'caption override' : null;
    if (!duration) {
      const det = detectDuration(html);
      duration = det.duration; source = det.source;
      const media = probeMediaDuration(html);
      if (media > duration) { duration = Math.min(20, Math.max(3, media)); source = 'media element (ffprobe)'; }
      // Weak static hint on a JS page: ask the page itself (virtual clock).
      if (det.weak && /requestAnimationFrame|setInterval|gsap|anime\s*\(/.test(html)
          && !/data-composition-id/i.test(html)) {
        const probed = await probeRuntimeDuration(html, findChrome(), detectSize(html));
        if (probed) { duration = probed; source = 'runtime probe (virtual clock)'; }
      }
    }
    const adapted = adaptHtml(html, duration);
    fs.mkdirSync('hf-project', { recursive: true });
    fs.writeFileSync('hf-project/index.html', adapted.html);
    console.log(`Rendering ${duration}s (${source}) ${adapted.width}x${adapted.height} with HyperFrames...`);

    const env = { ...process.env };
    if (!env.HYPERFRAMES_BROWSER_PATH) env.HYPERFRAMES_BROWSER_PATH = findChrome();
    console.log('Chrome:', env.HYPERFRAMES_BROWSER_PATH || '(hyperframes default)');
    // Locally installed CLI (render/package.json) beats npx download per run.
    const localBin = 'node_modules/.bin/hyperframes';
    const cmd = fs.existsSync(localBin) ? localBin : 'npx';
    const args = fs.existsSync(localBin)
      ? ['render', 'hf-project', '-o', 'hf-job.mp4', '--fps', '30', '--workers', 'auto']
      : ['-y', 'hyperframes@0.10.46', 'render', 'hf-project', '-o', 'hf-job.mp4', '--fps', '30', '--workers', 'auto'];
    const r = spawnSync(cmd, args, { stdio: 'inherit', timeout: 20 * 60 * 1000, env });
    if (r.status !== 0 || !fs.existsSync('hf-job.mp4')) throw new Error('hyperframes render failed');

    // Ensure an audio track exists (silent; no music, no speech) so Telegram
    // treats it as a normal video everywhere.
    const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a',
      '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', 'hf-job.mp4'], { encoding: 'utf8' });
    if (!probe.stdout.trim()) {
      const mux = spawnSync('ffmpeg', ['-y', '-i', 'hf-job.mp4', '-f', 'lavfi',
        '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
        '-c:v', 'copy', '-c:a', 'aac', '-shortest', 'hf-job-audio.mp4'], { stdio: 'inherit' });
      if (mux.status === 0) fs.renameSync('hf-job-audio.mp4', 'hf-job.mp4');
    }

    const form = new FormData();
    form.append('video', new Blob([fs.readFileSync('hf-job.mp4')], { type: 'video/mp4' }), 'hf-job.mp4');
    const up = await fetch(`${WORKER}/job/${job.id}/result`, { method: 'POST', body: form, headers: HEADERS });
    if (!up.ok) throw new Error('result upload failed: ' + up.status);
    console.log(`Done: ${job.id} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } catch (e) {
    console.error(e);
    await fetch(`${WORKER}/job/${job.id}/fail`, { method: 'POST', headers: HEADERS }).catch(() => {});
  }
}
export const runHyperframesJob = runHyperframesJobs;
if (import.meta.url === `file://${process.argv[1]}`) runHyperframesJobs();
