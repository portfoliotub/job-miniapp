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

export function adaptHtml(html, duration) {
  let { width, height } = detectSize(html);
  // Normalise to 1080-class output keeping orientation
  if (height > width) { width = 1080; height = 1920; } else { width = 1920; height = 1080; }

  if (/data-composition-id/i.test(html)) {
    let out = html
      .replace(/data-duration=["'][\d.]+["']/gi, `data-duration="${duration}"`)
      .replace(/data-width=["']\d+["']/i, `data-width="${width}"`)
      .replace(/data-height=["']\d+["']/i, `data-height="${height}"`);
    return { html: out, width, height };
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
  return { html: out, width, height };
}
