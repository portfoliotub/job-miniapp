// Adapter: turn plain user HTML into a HyperFrames composition.
// If the HTML already is a HyperFrames composition (data-composition-id),
// only duration/size are normalised. Otherwise body content is wrapped in a
// composition root; CSS/Web animations are seeked by the HyperFrames
// renderer frame-by-frame. A paused GSAP timeline is registered so the
// renderer has a timeline to drive.
export function detectSize(html) {
  const vp = html.match(/<meta[^>]+name=["']viewport["'][^>]*content=["'][^"']*width=(\d+)[^"']*height=(\d+)/i);
  if (vp) return { width: +vp[1], height: +vp[2] };
  const body = html.match(/body\s*\{[^}]*width:\s*(\d+)px[^}]*height:\s*(\d+)px/is)
    || html.match(/body\s*\{[^}]*height:\s*(\d+)px[^}]*width:\s*(\d+)px/is);
  if (body) {
    const a = +body[1], b = +body[2];
    // first regex width,height; second height,width — normalise by aspect of known sizes
    return html.match(/body\s*\{[^}]*width:/is) && html.search(/body\s*\{[^}]*width:/is) < html.search(/body\s*\{[^}]*height:/is)
      ? { width: a, height: b } : { width: b, height: a };
  }
  if (/1080\s*x\s*1920|9\s*\/\s*16|aspect-ratio:\s*9/i.test(html)) return { width: 1080, height: 1920 };
  return { width: 1920, height: 1080 };
}

// ---- Auto duration detection -------------------------------------------
// User does not need to give a duration: infer it from the HTML.
// Priority is not strict — the LONGEST credible end time wins, except a
// HyperFrames composition root data-duration which is authoritative.
// Infinite loops contribute one loop (capped 10s) so a looping background
// does not stretch a finite main animation. Fallback: 10s. Clamp 1..20s.
const clampDur = (d) => Math.min(20, Math.max(1, Math.round(d * 100) / 100));
function timeVal(tok) {
  const m = String(tok).trim().match(/^(-?[\d.]+)(ms|s)$/i);
  if (!m) return null;
  return m[2].toLowerCase() === 'ms' ? parseFloat(m[1]) / 1000 : parseFloat(m[1]);
}
function splitTop(s) { // split on commas outside parentheses
  const out = []; let depth = 0, cur = '';
  for (const c of s) {
    if (c === '(') depth++; if (c === ')') depth--;
    if (c === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}
export function detectDuration(html) {
  const candidates = []; // {end, source}
  const add = (end, source) => { if (isFinite(end) && end > 0) candidates.push({ end, source }); };

  // 1) HyperFrames composition: root data-duration authoritative;
  //    otherwise latest clip end (data-start + data-duration).
  if (/data-composition-id/i.test(html)) {
    const root = html.match(/data-composition-id[^>]*?data-duration=["']([\d.]+)["']/i)
      || html.match(/data-duration=["']([\d.]+)["'][^>]*?data-composition-id/i);
    if (root) return { duration: clampDur(parseFloat(root[1])), source: 'composition data-duration' };
    let latest = 0;
    for (const tag of html.match(/<[^>]+data-duration=["'][\d.]+["'][^>]*>/gi) || []) {
      const dur = parseFloat((tag.match(/data-duration=["']([\d.]+)["']/i) || [])[1] || 0);
      const start = parseFloat((tag.match(/data-start=["']([\d.]+)["']/i) || [])[1] || 0);
      latest = Math.max(latest, start + dur);
    }
    if (latest) return { duration: clampDur(latest), source: 'composition clips' };
  }

  // 2) CSS animations/transitions (style blocks + inline styles)
  const cssText = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n')
    + '\n' + [...html.matchAll(/style=["']([^"']*)["']/gi)].map((m) => m[1]).join(';\n');
  for (const decl of cssText.matchAll(/(?:^|[;{])\s*animation\s*:\s*([^;}]+)/gi)) {
    for (const part of splitTop(decl[1])) {
      if (/^\s*none\b/i.test(part)) continue;
      const times = [...part.matchAll(/(-?[\d.]+(?:ms|s))\b/gi)].map((m) => timeVal(m[1]));
      if (!times.length || !times[0]) continue;
      const dur = times[0], delay = Math.max(0, times[1] || 0);
      if (/\binfinite\b/i.test(part)) add(delay + Math.min(10, dur), 'css animation (infinite, one loop)');
      else {
        const iter = part.match(/(?:^|\s)([\d.]+)(?:\s|$)/);
        add(delay + dur * (iter ? parseFloat(iter[1]) : 1), 'css animation');
      }
    }
  }
  // longhand: pair duration/delay/iteration lists per rule block (approx: global lists)
  const grabList = (prop) => {
    const vals = [];
    for (const m of cssText.matchAll(new RegExp(prop + '\\s*:\\s*([^;}]+)', 'gi')))
      vals.push(...splitTop(m[1]).map((v) => v.trim()));
    return vals;
  };
  const durs = grabList('animation-duration'), delays = grabList('animation-delay'), iters = grabList('animation-iteration-count');
  durs.forEach((d, i) => {
    const dur = timeVal(d); if (!dur) return;
    const delay = Math.max(0, timeVal(delays[i] || '0s') || 0);
    const it = iters[i] || '1';
    if (/infinite/i.test(it)) add(delay + Math.min(10, dur), 'css animation longhand (infinite, one loop)');
    else add(delay + dur * (parseFloat(it) || 1), 'css animation longhand');
  });
  for (const decl of cssText.matchAll(/(?:^|[;{])\s*transition\s*:\s*([^;}]+)/gi)) {
    for (const part of splitTop(decl[1])) {
      const times = [...part.matchAll(/(-?[\d.]+(?:ms|s))\b/gi)].map((m) => timeVal(m[1]));
      if (times.length && times[0]) add(Math.max(0, times[1] || 0) + times[0], 'css transition');
    }
  }

  // 3) Web Animations: .animate(keyframes, {duration, delay, iterations}) or (…, ms)
  for (const m of html.matchAll(/\.animate\s*\(/g)) {
    const args = html.slice(m.index, m.index + 600).split(/\}\)/)[0];
    const durM = args.match(/duration\s*:\s*([\d.]+)/) || args.match(/,\s*([\d.]+)\s*$/);
    if (!durM) continue;
    const dur = parseFloat(durM[1]) / 1000;
    const delay = (parseFloat((args.match(/delay\s*:\s*([\d.]+)/) || [])[1] || 0)) / 1000;
    if (/iterations\s*:\s*Infinity/.test(args)) add(delay + Math.min(10, dur), 'web animation (infinite, one loop)');
    else add(delay + dur * (parseFloat((args.match(/iterations\s*:\s*([\d.]+)/) || [])[1] || 1)), 'web animation');
  }

  // 4) GSAP tweens: duration/delay/repeat in vars. Timeline chains are
  //    sequential, so their durations sum; standalone tweens take the max.
  const tweenEnds = []; let timelineSum = 0, hasTimeline = /gsap\.timeline|\.timeline\s*\(/.test(html);
  for (const m of html.matchAll(/\.(?:to|from|fromTo)\s*\(/g)) {
    const args = html.slice(m.index, m.index + 500).split(/\}\)/)[0];
    if (!/duration\s*:/.test(args) && !hasTimeline) continue;
    const dur = parseFloat((args.match(/duration\s*:\s*([\d.]+)/) || [])[1] || 0.5); // GSAP default 0.5
    const delay = parseFloat((args.match(/delay\s*:\s*([\d.]+)/) || [])[1] || 0);
    const repeat = parseFloat((args.match(/repeat\s*:\s*(-?[\d.]+)/) || [])[1] || 0);
    const total = repeat < 0 ? Math.min(10, dur) : dur * (repeat + 1);
    tweenEnds.push(delay + total);
    if (!/["']\s*[<>]/.test(args)) timelineSum += delay + total; // "<"/">" = parallel, don't sum
  }
  if (tweenEnds.length) add(hasTimeline ? Math.max(timelineSum, ...tweenEnds) : Math.max(...tweenEnds), 'gsap');

  // 5) setTimeout(…, ms): last scheduled moment (ignore >60s timers)
  for (const m of html.matchAll(/setTimeout\s*\([\s\S]{0,400}?,\s*([\d.]+)\s*\)/g)) {
    const s = parseFloat(m[1]) / 1000;
    if (s > 0 && s <= 60) add(s, 'setTimeout');
  }

  // 6) media elements with explicit duration hints
  for (const tag of html.match(/<(?:video|audio)[^>]*>/gi) || []) {
    const d = tag.match(/data-duration=["']([\d.]+)["']/i);
    if (d) add(parseFloat(d[1]), 'media data-duration');
  }

  if (!candidates.length) return { duration: 10, source: 'fallback default' };
  candidates.sort((a, b) => b.end - a.end);
  return { duration: clampDur(candidates[0].end), source: candidates[0].source };
}

export function adaptHtml(html, duration) {
  const detected = duration ? null : detectDuration(html);
  if (!duration) duration = detected.duration;
  let { width, height } = detectSize(html);
  // Normalise to 1080-class output keeping orientation
  if (height > width) { width = 1080; height = 1920; } else { width = 1920; height = 1080; }

  if (/data-composition-id/i.test(html)) {
    let out = html
      .replace(/data-duration=["'][\d.]+["']/gi, `data-duration="${duration}"`)
      .replace(/data-width=["']\d+["']/i, `data-width="${width}"`)
      .replace(/data-height=["']\d+["']/i, `data-height="${height}"`);
    return { html: out, width, height, duration, durationSource: detected?.source || "caption override" };
  }

  // Extract head extras (styles/links/scripts) and body content
  const head = (html.match(/<head[^>]*>([\s\S]*?)<\/head>/i) || [, ''])[1]
    .replace(/<meta[^>]+name=["']viewport["'][^>]*>/gi, '')
    .replace(/<title[\s\S]*?<\/title>/gi, '');
  let body = (html.match(/<body[^>]*>([\s\S]*?)<\/body>/i) || [, html])[1];
  const bodyAttrs = (html.match(/<body([^>]*)>/i) || [, ''])[1];

  const out = `<!doctype html>
<html><head><meta charset="UTF-8">
<meta name="viewport" content="width=${width}, height=${height}">
<script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
${head}
<style>html,body{margin:0;padding:0;width:${width}px;height:${height}px;overflow:hidden}
#hf-root{width:${width}px;height:${height}px;position:relative;overflow:hidden}</style>
</head>
<body${bodyAttrs}>
<div id="hf-root" data-composition-id="main" data-start="0" data-duration="${duration}" data-width="${width}" data-height="${height}">
<div class="clip" data-start="0" data-duration="${duration}" data-track-index="0" style="width:100%;height:100%">
${body}
</div></div>
<script>
window.__timelines = window.__timelines || {};
try { const tl = gsap.timeline({paused:true}); tl.to({}, {duration:${duration}}); window.__timelines["main"] = tl; tl.seek(0); } catch(e) {}
</script>
</body></html>`;
  return { html: out, width, height, duration, durationSource: detected?.source || "caption override" };
}
