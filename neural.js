// Vozes naturais (Piper): catálogo, download e geração de áudio.
// O áudio sai por um <audio>, então continua com a tela bloqueada e aceita até 3×.
const HF = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/';
const VOICE_CACHE = 'leio-voices-v1';
const CODES = { 'pt-BR': 'pt_BR', 'es-ES': 'es_ES', 'en-US': 'en_US', 'fr-FR': 'fr_FR', 'it-IT': 'it_IT' }; // vozes naturais leves nos cinco idiomas
const QUAL = { high: 4, medium: 3, low: 2, x_low: 1 };
const MAX_SPEAKERS = 4; // vozes com muitos falantes: mostra só os primeiros

let catalog = null;
export async function loadCatalog() {
  if (catalog) return catalog;
  let data = null;
  try {
    const r = await fetch(HF + 'voices.json', { cache: 'no-cache' });
    if (r.ok) { data = await r.json(); localStorage.setItem('leio:piperCatalog', JSON.stringify(trim(data))); }
  } catch {}
  if (!data) { try { data = JSON.parse(localStorage.getItem('leio:piperCatalog') || 'null'); } catch {} }
  if (!data) { try { data = await (await fetch('./voices-piper.json')).json(); } catch { data = {}; } }
  catalog = trim(data);
  return catalog;
}
function trim(d) {
  const out = {};
  const want = new Set(Object.values(CODES));
  for (const [k, v] of Object.entries(d || {})) {
    if (!v?.language || !want.has(v.language.code)) continue;
    out[k] = { key: k, name: v.name, language: { code: v.language.code }, quality: v.quality, num_speakers: v.num_speakers, speaker_id_map: v.speaker_id_map || {}, files: v.files };
  }
  return out;
}
function filesOf(m) {
  const onnx = Object.keys(m.files).find((p) => p.endsWith('.onnx'));
  return { onnx: HF + encodePath(onnx), json: HF + encodePath(onnx + '.json'), size: m.files[onnx]?.size_bytes || 0 };
}
const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');
const nice = (s) => s.replace(/_/g, ' ').replace(/\b\p{Ll}/gu, (c) => c.toUpperCase());

// Lista de vozes de um idioma: um item por modelo (ou por falante, nos modelos com vários).
export async function voicesForLang(lang) {
  const cat = await loadCatalog();
  const code = CODES[lang];
  const models = Object.values(cat).filter((m) => m.language.code === code)
    .sort((a, b) => (QUAL[b.quality] || 0) - (QUAL[a.quality] || 0) || a.name.localeCompare(b.name));
  // Sem as vozes "alta qualidade" (110 a 140 MB, pesadas demais para o iPhone)
  // e, de cada nome, só o arquivo menor. As mais leves aparecem primeiro.
  const size = (m) => filesOf(m).size || Infinity;
  const light = models.filter((m) => m.quality !== 'high').sort((a, b) => size(a) - size(b) || a.name.localeCompare(b.name));
  const seen = new Set();
  const list = [];
  for (const m of light) {
    if (seen.has(m.name)) continue;
    seen.add(m.name);
    const f = filesOf(m);
    const spk = Object.entries(m.speaker_id_map || {});
    if (m.num_speakers > 1 && spk.length) {
      spk.sort((a, b) => a[1] - b[1]).slice(0, MAX_SPEAKERS).forEach(([name, id]) => list.push({ id: `piper:${m.key}#${id}`, key: m.key, speaker: id, label: `${nice(m.name)} · ${nice(name)}`, quality: m.quality, ...f }));
    } else {
      list.push({ id: `piper:${m.key}#0`, key: m.key, speaker: 0, label: nice(m.name), quality: m.quality, ...f });
    }
  }
  return list;
}
export const hasNatural = (lang) => !!CODES[lang];
// Só vozes leves dos idiomas acima (as de alta qualidade, de 110 a 140 MB, pesam demais no iPhone).
export function allowedKey(key) {
  return Object.values(CODES).some((c) => key.startsWith(c + '-')) && !/-high$/.test(key);
}
// Apaga do aparelho as vozes baixadas numa versão antiga que não são mais usadas aqui, para liberar espaço.
export async function dropUnusedVoices() {
  try {
    const c = await caches.open(VOICE_CACHE);
    for (const req of await c.keys()) {
      const m = /\/([a-z]{2}_[A-Z]{2}-[^/]+?)\.onnx(\.json)?$/.exec(new URL(req.url).pathname);
      if (m && !allowedKey(decodeURIComponent(m[1]))) await c.delete(req);
    }
  } catch {}
}
export function parseId(id) {
  const m = /^piper:(.+)#(\d+)$/.exec(id || '');
  return m ? { key: m[1], speaker: +m[2] } : null;
}
export async function voiceById(id) {
  const p = parseId(id);
  if (!p) return null;
  const cat = await loadCatalog();
  const m = cat[p.key];
  if (!m || !allowedKey(m.key)) return null;
  return { id, key: m.key, speaker: p.speaker, label: nice(m.name), quality: m.quality, ...filesOf(m) };
}
export async function isDownloaded(v) {
  try { const c = await caches.open(VOICE_CACHE); return !!(await c.match(v.onnx)) && !!(await c.match(v.json)); } catch { return false; }
}
export async function removeVoice(v) {
  const c = await caches.open(VOICE_CACHE);
  await c.delete(v.onnx); await c.delete(v.json);
  if (loaded === v.key) { worker?.terminate(); worker = null; loaded = null; }
}

// ---------- Conversa com o motor ----------
let worker = null;
let seq = 0;
let loaded = null;
const pending = new Map();
function getWorker() {
  if (worker) return worker;
  worker = new Worker('./tts-worker.js');
  worker.onmessage = (e) => {
    const m = e.data;
    const p = pending.get(m.id);
    if (!p) return;
    if (m.type === 'progress') { p.onProgress?.(m.got, m.total); return; }
    pending.delete(m.id);
    if (m.type === 'error') p.reject(new Error(m.message)); else p.resolve(m);
  };
  worker.onerror = (e) => { for (const p of pending.values()) p.reject(new Error(e.message || 'worker')); pending.clear(); worker = null; loaded = null; };
  return worker;
}
function call(msg, onProgress) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    getWorker().postMessage({ ...msg, id });
  });
}
const plain = (v) => ({ key: v.key, onnx: v.onnx, json: v.json });
// Solta o motor das vozes da memória (só quando não há nada sendo gerado).
export function releaseEngine() {
  if (!worker || pending.size) return false;
  worker.terminate(); worker = null; loaded = null;
  return true;
}
export function downloadVoice(v, onProgress) { return call({ type: 'download', voice: plain(v) }, onProgress); }
export async function loadVoice(v, onProgress) { const r = await call({ type: 'load', voice: plain(v) }, onProgress); loaded = v.key; return r; }
export async function synth(v, texts) { const r = await call({ type: 'synth', voice: plain(v), speaker: v.speaker, texts }); loaded = v.key; return r; }

// ---------- Áudio ----------
export function toWav(chunks, sampleRate) {
  const n = chunks.reduce((s, c) => s + c.length, 0);
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  let o = 44;
  for (const c of chunks) for (let i = 0; i < c.length; i++) { const s = Math.max(-1, Math.min(1, c[i])); v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); o += 2; }
  return new Blob([buf], { type: 'audio/wav' });
}
// Meio segundo de silêncio, para "destravar" o áudio no toque e segurar a sessão enquanto o próximo trecho fica pronto.
let silentUrl = null;
export function silence() {
  if (!silentUrl) silentUrl = URL.createObjectURL(toWav([new Float32Array(11025)], 22050));
  return silentUrl;
}
