// Leitura de PDF escaneado: reconhece o texto das páginas no próprio aparelho (Tesseract).
const BASE = new URL('./', import.meta.url).href;
const CODES = { 'pt-BR': 'por', 'es-ES': 'spa', 'en-US': 'eng', 'fr-FR': 'fra', 'it-IT': 'ita' };
const ENDS = /[.!?…:;»"”)\]]$/;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (window.Tesseract) return resolve();
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('load ' + src));
    document.head.append(s);
  });
}

const clean = (s) => s.replace(/\s+/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trim();

// Junta as linhas de um parágrafo, desfazendo a hifenização no fim da linha.
function joinLines(lines) {
  let out = '';
  for (const raw of lines) {
    const l = raw.trim();
    if (!l) continue;
    if (/\p{L}[-‐¬]$/u.test(out) && /^\p{Ll}/u.test(l)) out = out.slice(0, -1) + l;
    else out = out ? out + ' ' + l : l;
  }
  return clean(out);
}

export function parasOf(blocks) {
  const out = [];
  for (const b of blocks || []) {
    for (const p of b.paragraphs || []) {
      const lines = (p.lines || []).map((l) => l.text || '');
      const text = lines.length ? joinLines(lines) : clean(p.text || '');
      const conf = p.confidence ?? 100;
      if (!text || conf < 35) continue;
      if (!/[\p{L}]{2,}/u.test(text)) continue; // só números ou sujeira
      out.push({ text, lines: lines.length });
    }
  }
  return out;
}

export async function ocrPdf(data, pdfjsLib, lang, name, onProgress = () => {}, shouldStop = () => false) {
  await loadScript(BASE + 'vendor/tesseract/tesseract.min.js');
  const worker = await window.Tesseract.createWorker(CODES[lang] || 'eng', 1, {
    workerPath: BASE + 'vendor/tesseract/worker.min.js',
    corePath: BASE + 'vendor/tesseract/',
    langPath: BASE + 'vendor/tessdata',
    gzip: true,
    cacheMethod: 'none',
    workerBlobURL: false,
  });
  const doc = await pdfjsLib.getDocument({ data, isEvalSupported: false }).promise;
  const pages = [];
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      if (shouldStop()) break;
      const page = await doc.getPage(p);
      const vp1 = page.getViewport({ scale: 1 });
      const scale = Math.min(3, Math.max(1.2, 1600 / vp1.width));
      const vp = page.getViewport({ scale });
      canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      page.cleanup();
      const { data: res } = await worker.recognize(canvas, {}, { text: false, blocks: true });
      pages.push(parasOf(res.blocks));
      onProgress(p / doc.numPages, p, doc.numPages);
    }
  } finally {
    await worker.terminate().catch(() => {});
    canvas.width = canvas.height = 0;
  }
  const numPages = doc.numPages;
  const meta = await doc.getMetadata().catch(() => null);
  await doc.destroy();
  return build(pages, numPages, name, meta?.info, lang);
}

// Monta o livro: tira cabeçalhos e números de página repetidos, emenda parágrafos que viram a página.
export function build(pages, numPages, name, info, lang) {
  const norm = (s) => s.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  if (pages.length >= 3) {
    const count = new Map();
    for (const ps of pages) {
      const edge = new Set([ps[0], ps[ps.length - 1]].filter(Boolean).filter((x) => x.text.length < 90).map((x) => norm(x.text)));
      for (const k of edge) count.set(k, (count.get(k) || 0) + 1);
    }
    const limit = Math.max(2, Math.ceil(pages.length * 0.3));
    for (const ps of pages) {
      for (const idx of [ps.length - 1, 0]) {
        const x = ps[idx];
        if (x && x.text.length < 90 && count.get(norm(x.text)) >= limit) ps.splice(idx, 1);
      }
    }
  }
  const blocks = [];
  const pageStart = [];
  pages.forEach((ps, pi) => {
    pageStart[pi] = blocks.length;
    ps.forEach((x, i) => {
      const text = x.text;
      if (/^(\d{1,4}|- ?\d+ ?-|page \d+|página \d+|pagina \d+)$/i.test(text)) return;
      const isHeading = x.lines === 1 && text.length < 70 && !/[.,;:]$/.test(text) && /^[\p{Lu}\d]/u.test(text) && text.split(' ').length <= 10;
      const last = blocks[blocks.length - 1];
      // primeiro parágrafo da página continua o último da anterior?
      if (i === 0 && last && last.t === 'p' && !ENDS.test(last.x) && /^\p{Ll}/u.test(text)) {
        if (/\p{L}[-‐¬]$/u.test(last.x)) last.x = last.x.slice(0, -1) + text; else last.x += ' ' + text;
        return;
      }
      blocks.push({ t: isHeading ? 'h' : 'p', x: text });
    });
  });
  const toc = pageStart.map((b, i) => ({ label: `#${i + 1}`, page: i + 1, b: Math.min(b ?? 0, Math.max(blocks.length - 1, 0)), d: 0 }));
  const title = clean(info?.Title || '') || name.replace(/\.[^.]+$/, '');
  return { title, author: clean(info?.Author || ''), blocks, toc, lang, pages: numPages };
}
