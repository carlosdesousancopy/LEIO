// Extrai o texto de PDF, EPUB e TXT em blocos { t: 'p' | 'h', x: texto }.
// As bibliotecas chegam por parâmetro, assim o mesmo código roda no app e nos testes.

const SUPPORTED = { pt: 'pt-BR', es: 'es-ES', en: 'en-US', fr: 'fr-FR', it: 'it-IT' };

export function normLang(code) {
  if (!code) return null;
  const base = String(code).trim().toLowerCase().slice(0, 2);
  return SUPPORTED[base] || null;
}

const STOP = {
  'pt-BR': 'não uma você do da dos das em um são também isso ele ela mais foi ao pelo pela então já nós seu sua muito quando como',
  'es-ES': 'el los las del y pero muy también está son fue al por eso ya sí cuando como su sus yo hay usted esto',
  'en-US': 'the and of to is that with for it was this you he she are not have be his her they which',
  'fr-FR': 'le les et des une est pas pour dans qui au sur avec ce il elle nous vous sont mais plus du je',
  'it-IT': 'il che di non per sono del della gli è nel alla ma anche questo lui lei ho mi si come lo',
};
const STOPSETS = Object.fromEntries(Object.entries(STOP).map(([k, v]) => [k, new Set(v.split(' '))]));

export function detectLang(text, fallback = 'pt-BR') {
  const words = (text.toLowerCase().match(/\p{L}+/gu) || []).slice(0, 4000);
  if (words.length < 5) return fallback;
  let best = fallback, bestScore = 0;
  for (const [lang, set] of Object.entries(STOPSETS)) {
    let s = 0;
    for (const w of words) if (set.has(w)) s++;
    if (s > bestScore) { bestScore = s; best = lang; }
  }
  return best;
}

const clean = (s) => s.replace(/­/g, '').replace(/[  -​  　]/g, ' ').replace(/\s+/g, ' ').trim();
const ENDS_SENTENCE = /[.!?…:;»”"')\]]$/;

// ---------- TXT ----------
export function parseTxt(text, name) {
  const paras = text.replace(/\r\n?/g, '\n').split(/\n\s*\n/);
  const blocks = [];
  for (const p of paras) {
    const x = clean(dehyphenateLines(p.split('\n')));
    if (x) blocks.push({ t: 'p', x });
  }
  return { title: name.replace(/\.[^.]+$/, ''), author: '', blocks, toc: [], lang: detectLang(blocks.slice(0, 200).map(b => b.x).join(' ')) };
}

function dehyphenateLines(lines) {
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l) continue;
    if (!out) { out = l; continue; }
    if (/\p{L}-$/u.test(out) && /^\p{Ll}/u.test(l)) out = out.slice(0, -1) + l;
    else out += ' ' + l;
  }
  return out;
}

// ---------- PDF ----------
export async function parsePdf(data, pdfjsLib, name, onProgress = () => {}) {
  const doc = await pdfjsLib.getDocument({ data, isEvalSupported: false, disableFontFace: true, useSystemFonts: false }).promise;
  const meta = await doc.getMetadata().catch(() => null);
  const pages = [];
  const sizes = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    const lines = linesFromItems(tc.items);
    for (const l of lines) sizes.push(l.size);
    pages.push(lines);
    page.cleanup();
    if (p % 3 === 0 || p === doc.numPages) onProgress(p / doc.numPages);
  }
  const body = median(sizes) || 10;
  // páginas quase sem texto (provavelmente escaneadas)
  const emptyPages = pages.filter((lines) => lines.reduce((n, l) => n + l.text.trim().length, 0) < 25).length;
  const scanRatio = pages.length ? emptyPages / pages.length : 0;
  stripRunningHeaders(pages);

  const blocks = [];
  const pageStart = [];
  let open = null; // parágrafo em construção
  const pushOpen = () => { if (open) { const x = clean(open.x); if (x) blocks.push({ t: open.t, x }); open = null; } };

  pages.forEach((lines, pi) => {
    pageStart[pi] = blocks.length + (open ? 0 : 0);
    const gaps = [];
    for (let i = 1; i < lines.length; i++) {
      const g = lines[i - 1].y - lines[i].y;
      if (g > 0) gaps.push(g);
    }
    const lineGap = median(gaps) || body * 1.3;
    const maxW = Math.max(...lines.map(l => l.x1 - l.x0), 1);
    const leftEdge = Math.min(...lines.map(l => l.x0));

    lines.forEach((line, i) => {
      const text = line.text.trim();
      if (!text) return;
      if (/^(\d{1,4}|page \d+|página \d+|pagina \d+|- ?\d+ ?-)$/i.test(text)) return; // número de página
      const isHeading = line.size > body * 1.22 && text.length < 140;
      if (isHeading) {
        if (open && open.t === 'h' && i > 0 && lines[i - 1].y - line.y < line.size * 2) { open.x += ' ' + text; return; }
        pushOpen();
        open = { t: 'h', x: text };
        return;
      }
      if (open && open.t === 'h') pushOpen();
      if (!open) { open = { t: 'p', x: text }; if (i === 0) pageStart[pi] = blocks.length; return; }

      const prev = i > 0 ? lines[i - 1] : null;
      let newPara = false;
      if (prev) {
        const gap = prev.y - line.y;
        const prevShort = (prev.x1 - prev.x0) < maxW * 0.72;
        const indented = line.x0 > leftEdge + body * 1.2 && (prev.x0 <= leftEdge + body * 0.5);
        if (gap > lineGap * 1.45 || gap < 0) newPara = true;
        else if (prevShort && ENDS_SENTENCE.test(prev.text.trim())) newPara = true;
        else if (indented && ENDS_SENTENCE.test(prev.text.trim())) newPara = true;
        else if (Math.abs(line.size - prev.size) > body * 0.25) newPara = true;
      } else {
        // primeira linha da página: continua o parágrafo da página anterior se a frase não terminou
        if (ENDS_SENTENCE.test(open.x.trim()) && !/^\p{Ll}/u.test(text)) newPara = true;
      }
      if (newPara) { pushOpen(); open = { t: 'p', x: text }; return; }
      if (/\p{L}[-‐]$/u.test(open.x) && /^\p{Ll}/u.test(text)) open.x = open.x.slice(0, -1) + text;
      else open.x += ' ' + text;
    });
  });
  pushOpen();

  if (blocks.reduce((n, b) => n + b.x.length, 0) < 40) { await doc.destroy(); const e = new Error('noText'); e.code = 'noText'; throw e; }

  // Sumário: marcadores do PDF, ou páginas.
  let toc = [];
  try {
    const outline = await doc.getOutline();
    if (outline && outline.length) {
      const flat = [];
      const walk = (items, depth) => { for (const it of items) { flat.push({ it, depth }); if (it.items?.length && depth < 2) walk(it.items, depth + 1); } };
      walk(outline, 0);
      for (const { it, depth } of flat) {
        let dest = it.dest;
        if (typeof dest === 'string') dest = await doc.getDestination(dest);
        if (!Array.isArray(dest)) continue;
        const idx = await doc.getPageIndex(dest[0]);
        if (idx >= 0 && pageStart[idx] != null) toc.push({ label: clean(it.title || ''), b: Math.min(pageStart[idx], blocks.length - 1), d: depth });
      }
    }
  } catch { toc = []; }
  if (!toc.length) toc = pageStart.map((b, i) => ({ label: `#${i + 1}`, page: i + 1, b: Math.min(b ?? 0, blocks.length - 1), d: 0 }));

  const info = meta?.info || {};
  const title = clean(info.Title || '') || name.replace(/\.[^.]+$/, '');
  const lang = normLang(info.Language) || detectLang(blocks.slice(0, 300).map(b => b.x).join(' '));
  await doc.destroy();
  return { title, author: clean(info.Author || ''), blocks, toc, lang, scanRatio };
}

function linesFromItems(items) {
  const lines = [];
  let cur = null;
  for (const it of items) {
    if (it.str === undefined) continue;
    const [a, b, c, d, x, y] = it.transform;
    const size = Math.hypot(c, d) || Math.abs(d) || it.height || 10;
    const str = it.str;
    if (!cur || Math.abs(y - cur.y) > size * 0.5) {
      if (cur) lines.push(cur);
      if (!str.trim() && !it.hasEOL) { cur = null; continue; }
      cur = { y, x0: x, x1: x + (it.width || 0), text: str, size };
    } else {
      const gap = x - cur.x1;
      if (gap > size * 0.15 && !/\s$/.test(cur.text) && !/^\s/.test(str)) cur.text += ' ';
      cur.text += str;
      cur.x1 = Math.max(cur.x1, x + (it.width || 0));
      cur.x0 = Math.min(cur.x0, x);
      cur.size = Math.max(cur.size, size);
    }
    if (it.hasEOL && cur) { lines.push(cur); cur = null; }
  }
  if (cur) lines.push(cur);
  return lines.filter(l => l.text.trim());
}

function stripRunningHeaders(pages) {
  if (pages.length < 3) return;
  const key = (l) => l && l.text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  const count = new Map();
  for (const lines of pages) {
    const ks = new Set([key(lines[0]), key(lines[1]), key(lines[lines.length - 1]), key(lines[lines.length - 2])].filter(Boolean));
    for (const k of ks) count.set(k, (count.get(k) || 0) + 1);
  }
  const limit = pages.length < 6 ? pages.length : Math.max(3, pages.length * 0.3);
  const bad = new Set([...count].filter(([k, n]) => n >= limit && k.length < 120).map(([k]) => k));
  if (!bad.size) return;
  for (let i = 0; i < pages.length; i++) {
    const lines = pages[i];
    const edge = (j) => j < 2 || j >= lines.length - 2;
    pages[i] = lines.filter((l, j) => !(edge(j) && bad.has(key(l))));
  }
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// ---------- EPUB ----------
const BLOCK = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'pre', 'dd', 'dt', 'figcaption', 'td', 'th', 'section', 'article', 'aside', 'header', 'footer', 'ul', 'ol', 'dl', 'table', 'tbody', 'thead', 'tr', 'figure', 'main', 'nav', 'hr', 'body', 'center']);
const SKIP = new Set(['script', 'style', 'head', 'title', 'rt', 'rp', 'svg', 'math', 'img', 'image', 'audio', 'video', 'object', 'iframe', 'noscript']);

export async function parseEpub(data, JSZip, DOMParserImpl, name, onProgress = () => {}) {
  const zip = await JSZip.loadAsync(data);
  const read = async (path) => { const f = zip.file(path) || zip.file(decodeURIComponent(path)); return f ? f.async('string') : null; };
  const parseXml = (s, type = 'application/xml') => new DOMParserImpl().parseFromString(s, type);

  const container = await read('META-INF/container.xml');
  if (!container) throw new Error('epub: container.xml');
  const opfPath = byTag(parseXml(container), 'rootfile')[0]?.getAttribute('full-path');
  const opf = parseXml(await read(opfPath));
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';

  const meta = (tag) => clean(byTag(opf, tag)[0]?.textContent || '');
  const manifest = new Map();
  for (const it of byTag(opf, 'item')) {
    manifest.set(it.getAttribute('id'), { href: resolve(base, it.getAttribute('href')), type: it.getAttribute('media-type') || '', props: it.getAttribute('properties') || '' });
  }
  const spine = byTag(opf, 'itemref').map(r => manifest.get(r.getAttribute('idref'))).filter(Boolean);

  const blocks = [];
  const fileStart = new Map();
  const headings = [];
  for (let i = 0; i < spine.length; i++) {
    const item = spine[i];
    fileStart.set(item.href, blocks.length);
    const src = await read(item.href);
    if (src) {
      let doc = parseXml(src, 'application/xhtml+xml');
      if (byTag(doc, 'parsererror').length) doc = parseXml(src, 'text/html');
      const body = byTag(doc, 'body')[0] || doc.documentElement;
      const out = [];
      walk(body, out);
      for (const b of out) {
        if (b.t === 'h' && b.level <= 3) headings.push({ label: b.x, b: blocks.length, d: b.level - 1 });
        blocks.push({ t: b.t, x: b.x });
      }
    }
    onProgress((i + 1) / spine.length);
  }
  if (!blocks.length) throw new Error('epub: vazio');

  // Sumário a partir do nav (EPUB 3) ou do NCX (EPUB 2).
  let toc = [];
  try {
    const navItem = [...manifest.values()].find(m => /\bnav\b/.test(m.props));
    const ncxItem = [...manifest.values()].find(m => m.type === 'application/x-dtbncx+xml');
    if (navItem) {
      const nav = parseXml(await read(navItem.href), 'application/xhtml+xml');
      const navs = byTag(nav, 'nav');
      const tocNav = navs.find(n => /toc/.test(n.getAttribute('epub:type') || n.getAttributeNS?.('http://www.idpf.org/2007/ops', 'type') || '')) || navs[0];
      if (tocNav) for (const a of byTag(tocNav, 'a')) {
        let depth = 0; for (let p = a.parentNode; p && p !== tocNav; p = p.parentNode) if (p.localName === 'ol') depth++;
        toc.push({ label: clean(a.textContent), href: resolve(navItem.href, (a.getAttribute('href') || '').split('#')[0]), d: Math.max(0, depth - 1) });
      }
    } else if (ncxItem) {
      const ncx = parseXml(await read(ncxItem.href));
      for (const np of byTag(ncx, 'navPoint')) {
        let depth = 0; for (let p = np.parentNode; p && p.localName === 'navPoint'; p = p.parentNode) depth++;
        const label = clean(byTag(np, 'text')[0]?.textContent || '');
        const src = byTag(np, 'content')[0]?.getAttribute('src') || '';
        toc.push({ label, href: resolve(ncxItem.href, src.split('#')[0]), d: depth });
      }
    }
    toc = toc.map(e => ({ label: e.label, b: fileStart.get(e.href), d: Math.min(e.d, 2) })).filter(e => e.b != null && e.label);
    toc = toc.map(e => ({ ...e, b: Math.min(e.b, blocks.length - 1) }));
  } catch { toc = []; }
  if (toc.length < 2 && headings.length) toc = headings;

  // Capa
  let cover = null;
  try {
    let coverItem = [...manifest.values()].find(m => /cover-image/.test(m.props));
    if (!coverItem) {
      const metaCover = byTag(opf, 'meta').find(m => m.getAttribute('name') === 'cover');
      if (metaCover) coverItem = manifest.get(metaCover.getAttribute('content'));
    }
    if (coverItem && /^image\//.test(coverItem.type)) {
      const f = zip.file(coverItem.href) || zip.file(decodeURIComponent(coverItem.href));
      if (f) cover = { type: coverItem.type, data: await f.async('uint8array') };
    }
  } catch { cover = null; }

  const lang = normLang(meta('language')) || detectLang(blocks.slice(0, 300).map(b => b.x).join(' '));
  return { title: meta('title') || name.replace(/\.[^.]+$/, ''), author: meta('creator'), blocks, toc, lang, cover };
}

function byTag(doc, tag) {
  const all = doc.getElementsByTagName('*');
  const out = [];
  for (const el of all) if ((el.localName || el.nodeName).toLowerCase().replace(/^.*:/, '') === tag.toLowerCase()) out.push(el);
  return out;
}

function resolve(basePath, rel) {
  if (!rel) return basePath;
  try {
    const u = new URL(rel, 'http://x/' + basePath);
    return decodeURIComponent(u.pathname.slice(1));
  } catch { return rel; }
}

function tagOf(el) { return (el.localName || el.nodeName || '').toLowerCase().replace(/^.*:/, ''); }

function hasBlockChild(el) {
  for (const ch of el.children || []) {
    const tg = tagOf(ch);
    if (BLOCK.has(tg) || (!SKIP.has(tg) && hasBlockChild(ch))) return true;
  }
  return false;
}

function isNoteRef(el) {
  const tg = tagOf(el);
  const type = el.getAttribute?.('epub:type') || '';
  if (/noteref/.test(type)) return true;
  if ((tg === 'sup' || tg === 'a') && /^\s*[[(]?\d{1,3}[\])]?\s*$/.test(el.textContent || '') && (tg === 'sup' || el.querySelector?.('sup'))) return true;
  return false;
}

function inlineText(el) {
  let s = '';
  for (const ch of el.childNodes) {
    if (ch.nodeType === 3) s += ch.nodeValue;
    else if (ch.nodeType === 1) {
      const tg = tagOf(ch);
      if (SKIP.has(tg) || isNoteRef(ch)) continue;
      if (tg === 'br') { s += ' '; continue; }
      s += inlineText(ch);
    }
  }
  return s;
}

function walk(node, out) {
  let buf = '';
  const flush = () => { const x = clean(buf); if (x && /[\p{L}\p{N}]/u.test(x)) out.push({ t: 'p', x }); buf = ''; };
  for (const ch of node.childNodes) {
    if (ch.nodeType === 3) { buf += ch.nodeValue; continue; }
    if (ch.nodeType !== 1) continue;
    const tg = tagOf(ch);
    if (SKIP.has(tg) || isNoteRef(ch)) continue;
    if (/pagebreak/.test(ch.getAttribute?.('epub:type') || '')) continue;
    if (tg === 'br') { buf += ' '; continue; }
    if (BLOCK.has(tg) || hasBlockChild(ch)) {
      flush();
      if (hasBlockChild(ch)) walk(ch, out);
      else {
        const x = clean(inlineText(ch));
        if (x && /[\p{L}\p{N}]/u.test(x)) {
          const m = /^h([1-6])$/.exec(tg);
          out.push(m ? { t: 'h', x, level: +m[1] } : { t: 'p', x });
        }
      }
    } else {
      buf += inlineText(ch);
    }
  }
  flush();
}
