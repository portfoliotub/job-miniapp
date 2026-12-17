// HyperFrames job runner (GitHub Actions): claim one queued job from the
// hyperframes-telegram-bot Worker, render with HyperFrames CLI, upload MP4.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { adaptHtml, detectDuration } from './hyperframes-adapter.mjs';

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

// NOT WORKER_URL: the shared workflow sets that to the old bot's Worker.
const WORKER = process.env.HF_WORKER_URL || 'https://hyperframes-telegram-bot.1ravixo.workers.dev';
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' };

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
      if (media > duration) { duration = Math.min(20, Math.max(1, media)); source = 'media element (ffprobe)'; }
    }
    const adapted = adaptHtml(html, duration);
    fs.mkdirSync('hf-project', { recursive: true });
    fs.writeFileSync('hf-project/index.html', adapted.html);
    console.log(`Rendering ${duration}s (${source}) ${adapted.width}x${adapted.height} with HyperFrames...`);

    const env = { ...process.env };
    if (!env.HYPERFRAMES_BROWSER_PATH) {
      // Prefer the runner's preinstalled Chrome (no download); fall back to
      // Puppeteer's bundled Chrome.
      for (const c of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium-browser', '/usr/bin/chromium']) {
        if (fs.existsSync(c)) { env.HYPERFRAMES_BROWSER_PATH = c; break; }
      }
      if (!env.HYPERFRAMES_BROWSER_PATH) {
        try { const puppeteer = (await import('puppeteer')).default; env.HYPERFRAMES_BROWSER_PATH = puppeteer.executablePath(); } catch (e) {}
      }
    }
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
