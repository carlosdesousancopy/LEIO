import * as pdfjsLib from './vendor/pdf.min.js';
import { LANGS, SAMPLES, t, setUiLang, getUiLang } from './i18n.js';
import { parsePdf, parseEpub, parseTxt } from './parsers.js';
import * as db from './db.js';
import * as neural from './neural.js';
import { pickBookLang } from './lang.js';
import { pt, langName, SLOW_RATES } from './pronounce.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.js', import.meta.url).href;

const $ = (s) => document.querySelector(s);
const APP_VERSION = 7;

// Guarda o último erro, para aparecer nos Ajustes e ajudar a achar o problema.
function noteError(msg) { try { localStorage.setItem('leio:lastError', JSON.stringify({ msg: String(msg).slice(0, 200), at: Date.now(), v: APP_VERSION })); } catch {} }
window.addEventListener('error', (e) => noteError(e.message || e.error));
window.addEventListener('unhandledrejection', (e) => noteError(e.reason?.message || e.reason));

// Se a página veio de uma versão antiga guardada, cria o que faltar em vez de travar.
function ensureEl(id, make) { return document.getElementById(id) || make(); }
ensureEl('np', () => { const a = document.createElement('audio'); a.id = 'np'; a.setAttribute('playsinline', ''); a.preload = 'auto'; document.body.append(a); return a; });
ensureEl('slowBtn', () => {
  const b = document.createElement('button'); b.id = 'slowBtn'; b.className = 'icon big'; b.dataset.paria = 'slow';
  b.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" fill="none"/><path d="M6.2 2.8v4.4h4.4" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>';
  document.getElementById('prevBtn')?.before(b);
  return b;
});
const synth = window.speechSynthesis;
const CHARS_PER_SEC = 14.5; // ritmo médio de leitura a 1×
const AHEAD = 3; // frases enfileiradas à frente, para a voz não parar entre elas
const RATES = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const MAX_RATE = 3;

// ---------- Preferências ----------
const prefs = Object.assign({ ui: 'pt-BR', rate: 1, slow: 0.6, size: 20, theme: 'light', font: 'serif', voices: {} }, safeJSON(localStorage.getItem('leio:prefs')));
function savePrefs() { localStorage.setItem('leio:prefs', JSON.stringify(prefs)); }
// Vozes naturais escolhidas numa versão antiga e que não existem mais aqui (as pesadas, ou de outros idiomas) voltam para a voz do iPhone.
for (const [lang, id] of Object.entries(prefs.voices || {})) {
  const p = neural.parseId(id);
  if (p && !neural.allowedKey(p.key)) delete prefs.voices[lang];
}
savePrefs();
neural.dropUnusedVoices();
function safeJSON(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }

// ---------- Estado de leitura ----------
const S = {
  meta: null, blocks: [], toc: [], cum: [], total: 0,
  b: 0, s: 0, playing: false, gen: 0, q: [], tail: null, errors: 0,
  segCache: new Map(), activeEl: null, curSpan: null, userScrollAt: 0, wake: null, repeating: false,
};

// ---------- Vozes ----------
let voices = [];
function loadVoices() {
  voices = synth ? synth.getVoices() : [];
  if (!$('#sheet').hidden && $('#voiceSel')) fillVoiceSelect();
}
if (synth) {
  loadVoices();
  synth.addEventListener?.('voiceschanged', loadVoices);
  synth.onvoiceschanged = loadVoices;
  [250, 1000, 2500].forEach(ms => setTimeout(loadVoices, ms));
}
const vlang = (v) => (v.lang || '').replace('_', '-').toLowerCase();
function quality(v) {
  const id = `${v.voiceURI || ''} ${v.name || ''}`.toLowerCase();
  if (/premium/.test(id)) return 5;
  if (/enhanced|aprimorad|mejorad|amélior|ameliore|ottimizzat|neural|natural/.test(id)) return 4;
  if (/siri/.test(id)) return 3;
  if (/speech\.synthesis\.voice|novelty/.test(id)) return 0; // vozes de efeito (Bolhas, Sinos…)
  if (/eloquence/.test(id)) return 1;
  return 2;
}
function qualityLabel(v) {
  return ({ 5: 'Premium', 4: '★', 3: 'Siri', 1: 'Eloquence', 0: '' })[quality(v)] ?? '';
}
export function voicesFor(lang) {
  const exact = voices.filter(v => vlang(v) === lang.toLowerCase());
  const base = lang.slice(0, 2).toLowerCase();
  const near = voices.filter(v => vlang(v).startsWith(base) && vlang(v) !== lang.toLowerCase());
  const sort = (a, b) => quality(b) - quality(a) || (b.localService ? 1 : 0) - (a.localService ? 1 : 0) || a.name.localeCompare(b.name);
  return [...exact.sort(sort), ...near.sort(sort)];
}
function currentVoice(lang = bookLang()) {
  const list = voicesFor(lang);
  const want = prefs.voices[lang];
  return list.find(v => v.voiceURI === want) || list.find(v => v.name === want) || list[0] || null;
}
const bookLang = () => S.meta?.lang || 'pt-BR';
const neuralId = (lang = bookLang()) => (neural.parseId(prefs.voices[lang]) ? prefs.voices[lang] : null);
// Voz Kokoro: áudio gerado antes no GitHub (kokoro/livros/<id>/), o app só toca o MP3.
const KOKORO_LANGS = ['pt-BR', 'en-US'];
const KOKORO_REPO = 'carlosdesousancopy/LEIO';
const K = { id: null, meta: null };
const kokoroOn = () => !!(K.meta && S.meta && K.id === S.meta.id && K.meta.lang === bookLang() && !S.meta.kokoroOff);
const useAudio = () => kokoroOn() || !!neuralId();

// ---------- Frases ----------
function splitSentences(text, lang) {
  let parts = [];
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    for (const s of new Intl.Segmenter(lang, { granularity: 'sentence' }).segment(text)) parts.push(s.segment);
  } else {
    parts = text.match(/[^.!?…]+(?:[.!?…]+["'”»)\]]*\s*|$)/g) || [text];
  }
  // junta pedaços curtos demais (abreviações como "Sr." ou "p.")
  const merged = [];
  for (const p of parts) {
    const last = merged[merged.length - 1];
    if (last && (last.trim().length < 4 || /\b(sr|sra|dr|dra|prof|av|pág|pag|cap|vol|n|nº|st|mr|mrs|ms|etc|ex|fig|p|pp|ca|cf|vs|mme|mlle|m|sig|dott)\.\s*$/i.test(last))) merged[merged.length - 1] = last + p;
    else merged.push(p);
  }
  const out = [];
  for (const p of merged) p.length <= 240 ? out.push(p) : out.push(...chunk(p));
  return out.length ? out : [text];
}
function chunk(p) {
  const res = [];
  let rest = p;
  while (rest.length > 240) {
    const win = rest.slice(0, 240);
    let cut = -1;
    const m = [...win.matchAll(/[,;:—–)]\s/g)].filter(x => x.index > 70);
    if (m.length) cut = m[m.length - 1].index + m[m.length - 1][0].length;
    if (cut < 0) { const sp = win.lastIndexOf(' '); cut = sp > 70 ? sp + 1 : 240; }
    res.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) res.push(rest);
  return res;
}
function segs(i) {
  let s = S.segCache.get(i);
  if (!s) { s = splitSentences(S.blocks[i].x, bookLang()); S.segCache.set(i, s); }
  return s;
}
const speakable = (txt) => /[\p{L}\p{N}]/u.test(txt);
function nextPos(p) {
  if (p.s + 1 < segs(p.b).length) return { b: p.b, s: p.s + 1 };
  if (p.b + 1 < S.blocks.length) return { b: p.b + 1, s: 0 };
  return null;
}
function prevPos(p) {
  if (p.s > 0) return { b: p.b, s: p.s - 1 };
  if (p.b > 0) return { b: p.b - 1, s: segs(p.b - 1).length - 1 };
  return { b: 0, s: 0 };
}

// ---------- Fala ----------
function makeUtterance(p, g) {
  const raw = segs(p.b)[p.s];
  const u = new SpeechSynthesisUtterance(prepareForSpeech(raw.trim()));
  const v = currentVoice();
  if (v) u.voice = v;
  u.lang = v?.lang || bookLang();
  u.rate = Math.min(prefs.rate, 2); // as vozes do iPhone não passam de 2×
  u.pitch = 1;
  u.onstart = () => { if (g !== S.gen) return; S.errors = 0; if (S.b !== p.b || S.s !== p.s) { S.b = p.b; S.s = p.s; highlight(); savePosSoon(); } };
  u.onboundary = (e) => { if (g !== S.gen || e.name === 'sentence') return; if (S.b === p.b && S.s === p.s) markWord(e.charIndex, e.charLength); };
  u.onend = () => finished(p, g);
  u.onerror = (e) => {
    if (g !== S.gen || e.error === 'interrupted' || e.error === 'canceled') return;
    S.errors++;
    if (S.errors >= 3) { pause(); toast(t('speechError')); return; }
    finished(p, g);
  };
  return u;
}
// Ajustes leves no texto falado (não muda o que aparece na tela).
function prepareForSpeech(s) {
  // troca caractere por caractere (mesmo tamanho), para o destaque da palavra continuar certo
  return s.replace(/[_*#~^|•]/g, ' ').replace(/[—–]/g, ',');
}
function fill(g) {
  while (S.q.length < AHEAD && S.tail) {
    const p = S.tail;
    S.tail = nextPos(p);
    if (!speakable(segs(p.b)[p.s])) continue;
    const u = makeUtterance(p, g);
    S.q.push({ ...p, u });
    synth.speak(u);
  }
}
function finished(p, g) {
  if (g !== S.gen) return;
  const k = S.q.findIndex(x => x.b === p.b && x.s === p.s);
  if (k >= 0) S.q.splice(0, k + 1);
  if (!S.playing) return;
  if (S.q.length) {
    const n = S.q[0];
    if (S.b !== n.b || S.s !== n.s) { S.b = n.b; S.s = n.s; highlight(); savePosSoon(); }
  }
  fill(g);
  if (!S.q.length && !S.tail) { // fim do livro
    S.playing = false; updatePlayBtn(); releaseWake(); savePos(); toast(t('done'));
  }
}
function startSpeaking() {
  const g = ++S.gen;
  setRepeating(false);
  S.q = []; S.tail = { b: S.b, s: S.s }; S.errors = 0;
  const go = () => { if (g !== S.gen) return; fill(g); highlight(); };
  if (synth.speaking || synth.pending) { synth.cancel(); setTimeout(go, 90); } else go();
}
function play() {
  if (useAudio()) { playNeural(); return; }
  if (!synth) { toast(t('noVoice')); return; }
  if (!currentVoice() && voices.length) toast(t('noVoice'));
  S.playing = true; updatePlayBtn(); S.userScrollAt = 0;
  startSpeaking(); requestWake(); setMediaSession();
  if (!localStorage.getItem('leio:lockTip')) { localStorage.setItem('leio:lockTip', '1'); toast(t('lockTip')); }
}
function pause() {
  S.playing = false; S.gen++; S.q = []; S.tail = null; setRepeating(false);
  if (synth) synth.cancel();
  N.audio.pause();
  updatePlayBtn(); releaseWake(); savePos();
  if (S.curSpan) S.curSpan.textContent = segs(S.b)[S.s];
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  clearTimeout(idleTimer); idleTimer = setTimeout(freeEngine, 60000);
}
// Depois de 1 minuto em pausa, ou quando o app vai para o fundo parado, solta o motor das vozes da memória.
// Ao tocar de novo, ele volta sozinho em poucos segundos.
let idleTimer = null;
function freeEngine() { if (!S.playing) neural.releaseEngine(); }
document.addEventListener('visibilitychange', () => { if (document.hidden) freeEngine(); });
function jump(b, s, { scroll = true } = {}) {
  const resume = cancelRepeat();
  S.b = Math.max(0, Math.min(b, S.blocks.length - 1));
  S.s = Math.max(0, Math.min(s, segs(S.b).length - 1));
  if (scroll) S.userScrollAt = 0;
  N.valid = false;
  if (S.playing) (kokoroOn() ? startKokoro() : neuralId() ? startNeural() : startSpeaking()); else highlight();
  savePosSoon();
  if (resume) play();
}
// Recomeça do ponto atual (troca de voz ou de idioma).
function restartIfPlaying() { N.valid = false; if (!S.playing) return; if (kokoroOn()) startKokoro(); else if (neuralId()) startNeural(); else { N.audio.pause(); startSpeaking(); } }
// Velocidade: a voz natural muda na hora; a do iPhone precisa recomeçar a frase.
function applyRate() {
  N.audio.defaultPlaybackRate = prefs.rate; N.audio.playbackRate = N.waiting ? 1 : prefs.rate;
  if (S.playing && !useAudio()) startSpeaking();
}

// ---------- Vozes naturais: tocam com a tela bloqueada ----------
const N = {
  audio: document.getElementById('np'), gen: 0, chunks: [], cur: null, prod: null, producing: false,
  waiting: false, valid: false, voice: null, first: true, lastMark: null, switching: false,
};
N.audio.preservesPitch = true; N.audio.webkitPreservesPitch = true; N.audio.mozPreservesPitch = true;
const FIRST_CHARS = 140, CHUNK_CHARS = 300, AHEAD_SEC = 30; // leve, como no teste que funcionou: trechos curtos e só 30 s de áudio pronto à frente

async function playNeural() {
  S.playing = true; updatePlayBtn(); S.userScrollAt = 0; releaseWake();
  setMediaSession();
  if (N.valid && (N.cur || N.waiting)) {
    if (N.waiting) holdSilence(); else N.audio.play().catch(() => {});
    produce(N.gen);
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
    return;
  }
  if (kokoroOn()) startKokoro(); else startNeural();
}
// ---------- Voz Kokoro: toca as partes prontas, a partir da frase atual ----------
function kokoroFind(b, s) {
  const parts = K.meta.parts;
  for (let k = 0; k < parts.length; k++) for (const m of parts[k].marks) if (m[0] > b || (m[0] === b && m[1] >= s)) return { k, t0: m[2] };
  return null;
}
const kokoroUrl = (f) => new URL(`kokoro/livros/${K.id}/${f}`, location.href).href;
function startKokoro() {
  ++N.gen;
  setRepeating(false);
  S.gen++; if (synth?.speaking) synth.cancel();
  clearChunks();
  N.prod = null; N.valid = true; N.lastMark = null; N.first = false;
  highlight();
  const f = kokoroFind(S.b, S.s);
  if (!f) { N.valid = false; S.playing = false; N.audio.pause(); updatePlayBtn(); savePos(); toast(t('done')); return; }
  kokoroPart(f.k, Math.max(0, f.t0 - 0.05), prefs.rate);
}
function kokoroPart(k, t0, rate) {
  const p = K.meta.parts[k];
  N.cur = { url: kokoroUrl(p.f), marks: p.marks.map(([b, s, a, c]) => ({ b, s, t0: a, t1: c })), dur: p.dur, kokoro: k };
  N.waiting = false; N.audio.loop = false; N.switching = true;
  N.audio.src = N.cur.url + (t0 > 0.3 ? `#t=${t0.toFixed(2)}` : '');
  N.audio.addEventListener('loadedmetadata', () => { if (t0 > 0.3 && Math.abs(N.audio.currentTime - t0) > 0.6) { try { N.audio.currentTime = t0; } catch {} } }, { once: true });
  N.audio.defaultPlaybackRate = rate; N.audio.playbackRate = rate;
  N.audio.play().catch((e) => { console.warn(e); noteError('kokoro: ' + e.message); });
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
}
function holdSilence() {
  N.waiting = true;
  N.switching = true;
  N.audio.loop = true; N.audio.src = neural.silence(); N.audio.playbackRate = 1;
  N.audio.play().catch(() => {});
}
function clearChunks() {
  if (N.cur) URL.revokeObjectURL(N.cur.url);
  for (const c of N.chunks) URL.revokeObjectURL(c.url);
  N.chunks = []; N.cur = null;
}
async function startNeural() {
  const g = ++N.gen;
  setRepeating(false);
  S.gen++; if (synth?.speaking) synth.cancel();
  clearChunks();
  N.prod = { b: S.b, s: S.s }; N.first = true; N.valid = true; N.lastMark = null;
  holdSilence(); // precisa acontecer ainda dentro do toque, senão o iPhone bloqueia o áudio
  highlight();
  try {
    const v = await neural.voiceById(neuralId());
    if (!v || !(await neural.isDownloaded(v))) throw Object.assign(new Error('missing'), { code: 'missing' });
    if (g !== N.gen) return;
    N.voice = v;
  } catch (e) {
    if (g !== N.gen) return;
    pause(); toast(t(e.code === 'missing' ? 'voiceMissing' : 'voiceError')); return;
  }
  const slow = setTimeout(() => { if (g === N.gen && N.waiting && S.playing) toast(t('preparingVoice')); }, 900);
  produce(g).finally(() => clearTimeout(slow));
}
function bufferedSec() {
  let s = N.chunks.reduce((a, c) => a + c.dur, 0);
  if (N.cur) s += Math.max(0, N.cur.dur - N.audio.currentTime);
  return s / Math.max(prefs.rate, 0.5);
}
// Gera os próximos trechos de áudio à frente da leitura.
async function produce(g) {
  if (N.producing === g) return;
  N.producing = g;
  try {
    while (g === N.gen && S.playing && N.prod && bufferedSec() < AHEAD_SEC) {
      const pos = [];
      let chars = 0;
      const limit = N.first ? FIRST_CHARS : CHUNK_CHARS;
      while (N.prod && (chars < limit || !pos.length) && pos.length < 16) {
        const p = N.prod;
        const txt = segs(p.b)[p.s];
        N.prod = nextPos(p);
        if (!speakable(txt)) continue;
        pos.push(p); chars += txt.length;
        if (N.first) break;
        if (N.prod && N.prod.b !== p.b && chars > limit * 0.5) break; // fecha o trecho no fim do parágrafo
      }
      N.first = false;
      if (!pos.length) break;
      const texts = pos.map((p) => prepareForSpeech(segs(p.b)[p.s]).trim());
      const r = await neural.synth(N.voice, texts);
      if (g !== N.gen) return;
      const sr = r.sampleRate;
      const parts = [], marks = [];
      let tsec = 0;
      pos.forEach((p, k) => {
        const pcm = r.pcms[k] || new Float32Array(0);
        const t0 = tsec;
        parts.push(pcm); tsec += pcm.length / sr;
        marks.push({ b: p.b, s: p.s, t0, t1: tsec });
        const nb = k + 1 < pos.length ? pos[k + 1].b : (N.prod ? N.prod.b : -1);
        const gap = nb !== p.b ? (S.blocks[p.b].t === 'h' ? 0.7 : 0.45) : 0.12;
        const z = new Float32Array(Math.round(gap * sr));
        parts.push(z); tsec += gap;
      });
      const url = URL.createObjectURL(neural.toWav(parts, sr));
      N.chunks.push({ url, marks, dur: tsec });
      if (N.waiting) nextChunk();
    }
  } catch (e) {
    console.error(e);
    if (g === N.gen) { pause(); toast(t('voiceError')); }
  } finally {
    if (N.producing === g) N.producing = null;
    if (g !== N.gen && S.playing && N.valid && neuralId()) produce(N.gen);
  }
}
function nextChunk() {
  if (N.cur && N.cur.kokoro !== undefined) { // Kokoro: próxima parte do livro
    const k = N.cur.kokoro + 1;
    if (K.meta && k < K.meta.parts.length) { kokoroPart(k, 0, prefs.rate); return; }
    N.cur = null; N.valid = false; S.playing = false; N.audio.pause(); updatePlayBtn(); savePos(); toast(t('done'));
    return;
  }
  if (N.cur) { URL.revokeObjectURL(N.cur.url); N.cur = null; }
  const c = N.chunks.shift();
  if (!c) {
    if (!N.prod && !N.producing) { // fim do livro
      N.valid = false; S.playing = false; N.audio.pause(); updatePlayBtn(); savePos(); toast(t('done'));
      return;
    }
    holdSilence(); produce(N.gen); return;
  }
  N.cur = c; N.waiting = false;
  N.audio.loop = false;
  N.switching = true;
  N.audio.src = c.url;
  N.audio.defaultPlaybackRate = prefs.rate; N.audio.playbackRate = prefs.rate;
  N.audio.play().catch((e) => console.warn(e));
  produce(N.gen);
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
}
N.audio.addEventListener('ended', () => { if (S.repeating && R.neural) { endRepeat(true); return; } if (S.playing && !N.waiting) nextChunk(); });
N.audio.addEventListener('timeupdate', () => { if (S.repeating && R.kokoro && N.audio.currentTime >= R.kokoro.t1 + 0.05) { N.audio.pause(); endRepeat(true); return; } tickNeural(); });
N.audio.addEventListener('playing', () => { N.switching = false; });
N.audio.addEventListener('pause', () => {
  // pausa vinda de fora (fone tirado, ligação, botão da tela bloqueada)
  if (S.playing && useAudio() && !N.audio.ended && !N.switching && N.audio.src && document.visibilityState === 'hidden') { S.playing = false; updatePlayBtn(); savePos(); }
});
function tickNeural() {
  if (!N.cur || N.waiting) return;
  const tnow = N.audio.currentTime;
  const ms = N.cur.marks;
  let m = ms[0];
  for (const x of ms) { if (x.t0 <= tnow + 0.05) m = x; else break; }
  if (!m) return;
  if (S.b !== m.b || S.s !== m.s) { S.b = m.b; S.s = m.s; savePosSoon(); if (document.visibilityState === 'visible') highlight(); }
  if (document.visibilityState !== 'visible') return;
  // destaque aproximado da palavra (proporcional ao tempo da frase)
  const raw = segs(m.b)[m.s];
  const frac = (tnow - m.t0) / Math.max(m.t1 - m.t0, 0.01);
  if (frac < 0 || frac > 1) return;
  const body = raw.trim();
  let ci = Math.floor(frac * body.length);
  while (ci > 0 && /[\p{L}\p{N}]/u.test(body[ci - 1])) ci--;
  const key = m.b + ':' + m.s + ':' + ci;
  if (key === N.lastMark) return;
  N.lastMark = key;
  markWord(ci, 0);
}
(function frame() { if (S.playing && useAudio() && document.visibilityState === 'visible') tickNeural(); requestAnimationFrame(frame); })();

// ---------- Repetir a frase devagar (treino de pronúncia) ----------
// Fala a frase atual uma vez, na velocidade lenta escolhida, com a voz do iPhone ou com a voz natural.
// Se estava tocando, depois segue o livro na velocidade normal a partir da frase seguinte.
// Tocar de novo durante a repetição recomeça a frase do início.
const R = { gen: 0, p: null, resume: false, neural: false, kokoro: null };
function setRepeating(on) {
  S.repeating = on;
  if (!on) { R.neural = false; R.kokoro = null; }
  $('#slowBtn')?.classList.toggle('on', on);
}
function repeatSlow() {
  if (!S.blocks.length) return;
  let p = { b: S.b, s: S.s };
  if (!speakable(segs(p.b)[p.s])) { const n = nextPos(p); if (n) p = n; }
  R.resume = S.repeating ? R.resume : S.playing; // tocar de novo durante a repetição mantém o plano
  const g = ++R.gen;
  R.p = p;
  // para a leitura normal sem perder a posição
  S.playing = false; S.gen++; S.q = []; S.tail = null;
  if (synth?.speaking || synth?.pending) synth.cancel();
  N.gen++; clearChunks(); N.valid = false; N.waiting = false;
  S.b = p.b; S.s = p.s;
  setRepeating(true);
  updatePlayBtn();
  highlight();
  const text = prepareForSpeech(segs(p.b)[p.s]).trim();
  if (kokoroOn()) repeatKokoro(p); else if (neuralId()) repeatNeural(text, g); else repeatSystem(text, g);
}
// Kokoro: toca de novo só o trecho da frase no MP3, na velocidade lenta.
function repeatKokoro(p) {
  const parts = K.meta.parts;
  for (let k = 0; k < parts.length; k++) for (const m of parts[k].marks) if (m[0] === p.b && m[1] === p.s) {
    R.neural = true; R.kokoro = { t1: m[3] };
    kokoroPart(k, Math.max(0, m[2] - 0.05), prefs.slow);
    N.cur.marks = [{ b: p.b, s: p.s, t0: m[2], t1: m[3] }];
    if (m[2] <= 0.3) { try { N.audio.currentTime = 0; } catch {} }
    return;
  }
  repeatSystem(prepareForSpeech(segs(p.b)[p.s]).trim(), R.gen);
}
function repeatSystem(text, g) {
  if (!synth) { setRepeating(false); toast(t('noVoice')); return; }
  const sg = S.gen;
  const go = () => {
    if (g !== R.gen || !S.repeating) return;
    N.audio.pause();
    const u = new SpeechSynthesisUtterance(text);
    const v = currentVoice();
    if (v) u.voice = v;
    u.lang = v?.lang || bookLang();
    u.rate = prefs.slow;
    u.pitch = 1;
    u.onboundary = (e) => { if (g === R.gen && sg === S.gen && e.name !== 'sentence' && S.b === R.p.b && S.s === R.p.s) markWord(e.charIndex, e.charLength); };
    u.onend = () => { if (g === R.gen && S.repeating) endRepeat(true); };
    u.onerror = (e) => { if (g !== R.gen || !S.repeating || e.error === 'interrupted' || e.error === 'canceled') return; endRepeat(false); };
    synth.speak(u);
  };
  setTimeout(go, 90);
}
async function repeatNeural(text, g) {
  R.neural = true;
  holdSilence(); // ainda dentro do toque, para o iPhone liberar o áudio
  try {
    const v = await neural.voiceById(neuralId());
    if (!v || !(await neural.isDownloaded(v))) throw Object.assign(new Error('missing'), { code: 'missing' });
    if (g !== R.gen || !S.repeating) return;
    const r = await neural.synth(v, [text]);
    if (g !== R.gen || !S.repeating) return;
    const pcm = r.pcms[0] || new Float32Array(0);
    const dur = pcm.length / r.sampleRate;
    const url = URL.createObjectURL(neural.toWav([pcm, new Float32Array(Math.round(0.15 * r.sampleRate))], r.sampleRate));
    N.cur = { url, marks: [{ b: R.p.b, s: R.p.s, t0: 0, t1: dur }], dur: dur + 0.15 };
    N.waiting = false; N.lastMark = null;
    N.audio.loop = false;
    N.switching = true;
    N.audio.src = url;
    N.audio.defaultPlaybackRate = prefs.slow; N.audio.playbackRate = prefs.slow;
    N.audio.play().catch((e) => { console.warn(e); if (g === R.gen) endRepeat(false); });
  } catch (e) {
    if (g !== R.gen) return;
    console.error(e);
    N.audio.pause();
    setRepeating(false);
    toast(t(e.code === 'missing' ? 'voiceMissing' : 'voiceError'));
  }
}
// Interrompe a repetição (ex.: tocou noutra frase). Diz se a leitura estava tocando antes.
function cancelRepeat() {
  if (!S.repeating) return false;
  R.gen++;
  const resume = R.resume;
  setRepeating(false);
  if (synth?.speaking || synth?.pending) synth.cancel();
  N.audio.pause();
  return resume;
}
function endRepeat(ok) {
  const neuralRun = R.neural;
  setRepeating(false);
  if (neuralRun) { if (N.cur) { URL.revokeObjectURL(N.cur.url); N.cur = null; } N.audio.defaultPlaybackRate = prefs.rate; N.valid = false; }
  if (S.curSpan) S.curSpan.textContent = segs(S.b)[S.s];
  if (!ok) toast(t('speechError'));
  if (ok && R.resume) {
    const n = nextPos(R.p);
    if (n) { S.b = n.b; S.s = n.s; play(); return; }
  }
  if (neuralRun) N.audio.pause();
  updatePlayBtn(); savePos();
}

// Controles da tela bloqueada, do fone e do carro.
function setMediaSession() {
  if (!('mediaSession' in navigator) || !S.meta) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: S.meta.title, artist: S.meta.author || 'Leio', album: currentSection()?.label || 'Leio',
      artwork: [{ src: new URL('icons/icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' }],
    });
    const ms = navigator.mediaSession;
    const prev = () => { const p = prevPos({ b: S.b, s: S.s }); jump(p.b, p.s); };
    const next = () => { const p = nextPos({ b: S.b, s: S.s }); if (p) jump(p.b, p.s); };
    ms.setActionHandler('play', () => play());
    ms.setActionHandler('pause', () => pause());
    ms.setActionHandler('previoustrack', prev);
    ms.setActionHandler('nexttrack', next);
    try { ms.setActionHandler('seekbackward', prev); ms.setActionHandler('seekforward', next); } catch {}
    try { ms.setActionHandler('stop', () => pause()); } catch {}
    ms.playbackState = 'playing';
  } catch (e) { console.warn(e); }
}

// Mantém a tela acesa enquanto lê com a voz do iPhone (ela para com a tela bloqueada).
async function requestWake() { try { if ('wakeLock' in navigator && !S.wake) { S.wake = await navigator.wakeLock.request('screen'); S.wake.addEventListener('release', () => { S.wake = null; }); } } catch { S.wake = null; } }
function releaseWake() { try { S.wake?.release(); } catch {} S.wake = null; }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { savePos(); return; }
  if (!S.playing) return;
  if (useAudio()) { highlight(); return; }
  requestWake(); setTimeout(() => { if (S.playing && !synth.speaking) startSpeaking(); }, 400);
});
window.addEventListener('pagehide', () => savePos());

// ---------- Texto na tela ----------
const textEl = $('#text');
function renderBook() {
  const frag = document.createDocumentFragment();
  S.blocks.forEach((bl, i) => {
    const el = document.createElement(bl.t === 'h' ? 'h2' : 'p');
    el.dataset.i = i;
    el.textContent = bl.x;
    frag.append(el);
  });
  textEl.replaceChildren(frag);
  S.activeEl = null; S.curSpan = null;
}
function activate(i) {
  const el = textEl.children[i];
  if (S.activeEl && S.activeEl !== el) {
    S.activeEl.textContent = S.blocks[+S.activeEl.dataset.i].x;
    S.activeEl.classList.remove('active');
    S.activeEl = null;
  }
  if (S.activeEl !== el) {
    el.replaceChildren(...segs(i).map((sg, j) => { const sp = document.createElement('span'); sp.dataset.s = j; sp.textContent = sg; return sp; }));
    el.classList.add('active');
    S.activeEl = el;
  }
  return el;
}
function highlight() {
  if (!S.blocks.length) return;
  const el = activate(S.b);
  if (S.curSpan && S.curSpan.parentNode === el) { S.curSpan.classList.remove('cur'); S.curSpan.textContent = segs(S.b)[+S.curSpan.dataset.s]; }
  const sp = el.children[S.s];
  if (sp) { sp.classList.add('cur'); S.curSpan = sp; }
  maybeScroll(sp || el);
  updateProgress();
}
function markWord(ci, len) {
  const sp = S.curSpan;
  if (!sp || ci == null) return;
  const raw = segs(S.b)[S.s];
  const lead = raw.length - raw.trimStart().length;
  const start = lead + ci;
  let end = len > 0 ? start + len : start + (raw.slice(start).match(/^[\p{L}\p{N}’'\-]+/u)?.[0].length || 0);
  if (end <= start || start >= raw.length) return;
  const mark = document.createElement('mark');
  mark.textContent = raw.slice(start, end);
  sp.replaceChildren(raw.slice(0, start), mark, raw.slice(end));
}
function maybeScroll(el) {
  if (!el) return;
  if (S.userScrollAt && Date.now() - S.userScrollAt < 6000) { $('#followBtn').hidden = !S.playing; return; }
  $('#followBtn').hidden = true;
  const r = el.getBoundingClientRect();
  const top = textEl.getBoundingClientRect().top;
  const bottom = $('.player').getBoundingClientRect().top;
  if (r.top < top + 30 || r.bottom > bottom - 60) el.scrollIntoView({ block: 'center', behavior: S.playing ? 'smooth' : 'auto' });
}
['touchmove', 'wheel'].forEach(ev => textEl.addEventListener(ev, () => { S.userScrollAt = Date.now(); if (S.playing) $('#followBtn').hidden = false; }, { passive: true }));
$('#followBtn').onclick = () => { S.userScrollAt = 0; $('#followBtn').hidden = true; S.curSpan?.scrollIntoView({ block: 'center', behavior: 'smooth' }); };

textEl.addEventListener('click', (e) => {
  if (window.getSelection()?.toString()) return;
  const blockEl = e.target.closest('[data-i]');
  if (!blockEl) return;
  const i = +blockEl.dataset.i;
  const sp = e.target.closest('span[data-s]');
  jump(i, sp && blockEl.classList.contains('active') ? +sp.dataset.s : 0, { scroll: false });
  S.userScrollAt = 0;
});

// ---------- Progresso ----------
function computeCum() {
  S.cum = new Array(S.blocks.length);
  let c = 0;
  S.blocks.forEach((b, i) => { S.cum[i] = c; c += b.x.length + 1; });
  S.total = c || 1;
}
function charPos() {
  let off = 0;
  const sg = segs(S.b);
  for (let j = 0; j < S.s && j < sg.length; j++) off += sg[j].length;
  return S.cum[S.b] + off;
}
function fmtTime(sec) {
  const m = Math.round(sec / 60);
  if (m < 1) return '< 1 min';
  const h = Math.floor(m / 60);
  return h ? `${h} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`;
}
function updateProgress() {
  const pos = charPos();
  const pct = pos / S.total;
  const scrub = $('#scrub');
  if (!scrub.matches(':active')) scrub.value = Math.round(pct * 1000);
  scrub.style.setProperty('--fill', (pct * 100).toFixed(1) + '%');
  $('#pctLbl').textContent = `${Math.floor(pct * 100)}%`;
  $('#leftLbl').textContent = `${fmtTime((S.total - pos) / (CHARS_PER_SEC * prefs.rate))} ${t('left')}`;
  const sec = currentSection();
  $('#bookSection').textContent = sec ? sec.label : '';
}
function currentSection() {
  let cur = null;
  for (const e of S.toc) { if (e.b <= S.b) cur = e; else break; }
  return cur && { label: tocLabel(cur) };
}
function tocLabel(e) { return e.page ? `${t('page')} ${e.page}` : e.label; }
$('#scrub').addEventListener('input', (e) => {
  const pct = e.target.value / 1000;
  e.target.style.setProperty('--fill', (pct * 100).toFixed(1) + '%');
  $('#pctLbl').textContent = `${Math.floor(pct * 100)}%`;
});
$('#scrub').addEventListener('change', (e) => {
  const target = (e.target.value / 1000) * S.total;
  let lo = 0, hi = S.cum.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (S.cum[mid] <= target) lo = mid; else hi = mid - 1; }
  jump(lo, 0);
});

// ---------- Guardar posição ----------
let saveTimer = null;
function savePosSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(savePos, 700); try { if (S.meta) localStorage.setItem('leio:pos:' + S.meta.id, JSON.stringify({ b: S.b, s: S.s, at: Date.now() })); } catch {} }
async function savePos() {
  clearTimeout(saveTimer);
  if (!S.meta) return;
  const now = Date.now();
  try { localStorage.setItem('leio:pos:' + S.meta.id, JSON.stringify({ b: S.b, s: S.s, at: now })); } catch {}
  S.meta.pos = { b: S.b, s: S.s, at: now };
  S.meta.pct = charPos() / S.total;
  S.meta.lastOpened = now;
  try { await db.putMeta(S.meta); } catch (e) { console.warn(e); }
}

// ---------- Abrir livro ----------
async function openBook(id) {
  const [meta, content] = await Promise.all([db.getMeta(id), db.getContent(id)]);
  if (!meta || !content) return;
  S.meta = meta; S.blocks = content.blocks; S.toc = content.toc || [];
  S.segCache.clear(); S.q = []; S.tail = null; S.playing = false;
  // Livros guardados antes do novo reconhecimento: confere o idioma pelo texto (se você não escolheu à mão).
  if (!meta.langChecked) {
    if (!meta.langManual) {
      const found = pickBookLang(null, S.blocks, meta.lang || 'pt-BR');
      if (found !== meta.lang) { meta.lang = found; langToast(found).then(toast); }
    }
    meta.langChecked = true;
  }
  computeCum();
  const local = safeJSON(localStorage.getItem('leio:pos:' + id));
  const pos = (local.at || 0) > (meta.pos?.at || 0) ? local : (meta.pos || { b: 0, s: 0 });
  S.b = Math.min(pos.b || 0, S.blocks.length - 1); S.s = 0;
  S.s = Math.min(pos.s || 0, segs(S.b).length - 1);
  $('#bookTitle').textContent = meta.title;
  showView('reader');
  renderBook();
  S.userScrollAt = 0;
  highlight();
  requestAnimationFrame(() => S.curSpan?.scrollIntoView({ block: 'center' }));
  updatePlayBtn(); updateSpeedBtn();
  meta.lastOpened = Date.now(); db.putMeta(meta);
  K.id = null; K.meta = null;
  if (meta.kokoro || KOKORO_LANGS.includes(meta.lang)) kokoroCheck(meta).then(() => { if (S.meta?.id === meta.id && kokoroOn() && !S.playing) toast('Voz Kokoro pronta neste livro.'); });
  localStorage.setItem('leio:last', id);
}
async function closeBook() {
  if (S.playing) pause();
  await savePos();
  S.meta = null; S.blocks = []; textEl.replaceChildren();
  showView('library');
  renderLibrary();
}
function showView(v) {
  $('#library').hidden = v !== 'library';
  $('#reader').hidden = v !== 'reader';
}

// ---------- Biblioteca ----------
async function renderLibrary() {
  let books = [];
  try { books = await db.listBooks(); } catch (e) { console.warn(e); }
  for (const b of books) if (b.kokoro === 'enviado') kokoroCheck(b).then((st) => { if (st === 'pronto') toast(`Voz Kokoro pronta: ${b.title}`); if (st === 'erro') toast(`A voz Kokoro não ficou pronta: ${b.title}`); });
  books.sort((a, b) => (b.lastOpened || b.addedAt) - (a.lastOpened || a.addedAt));
  const grid = $('#books');
  grid.replaceChildren();
  $('#empty').hidden = books.length > 0;
  const cont = $('#continue');
  cont.replaceChildren();
  const last = books.find(b => b.lastOpened && (b.pct || 0) < 0.995);
  if (last) {
    const c = document.createElement('button');
    c.className = 'continue';
    c.innerHTML = `<div class="cover"></div><div class="info"><div class="k"></div><div class="t"></div><div class="row"><div class="minibar"><i></i></div></div></div><div class="go"><svg><use href="#i-play"/></svg></div>`;
    c.querySelector('.cover').append(coverNode(last));
    c.querySelector('.k').textContent = t('continue');
    c.querySelector('.t').textContent = last.title;
    c.querySelector('.minibar i').style.width = ((last.pct || 0) * 100).toFixed(1) + '%';
    c.onclick = () => openBook(last.id);
    cont.append(c);
  }
  for (const b of books) {
    const el = document.createElement('div');
    el.className = 'book';
    el.innerHTML = `<button class="open"><div class="cover"></div></button><div class="t"></div><div class="a"></div><div class="row"><div class="minibar"><i></i></div><small></small></div><button class="menu"><svg><use href="#i-more"/></svg></button>`;
    el.querySelector('.cover').append(coverNode(b));
    const type = document.createElement('span'); type.className = 'type'; type.textContent = b.type.toUpperCase();
    el.querySelector('.cover').append(type);
    el.querySelector('.t').textContent = b.title;
    el.querySelector('.a').textContent = b.author || '';
    el.querySelector('.minibar i').style.width = ((b.pct || 0) * 100).toFixed(1) + '%';
    el.querySelector('small').textContent = `${Math.floor((b.pct || 0) * 100)}%`;
    el.querySelector('.open').onclick = () => openBook(b.id);
    el.querySelector('.t').onclick = () => openBook(b.id);
    el.querySelector('.menu').setAttribute('aria-label', t('more'));
    el.querySelector('.menu').onclick = () => bookMenu(b);
    grid.append(el);
  }
}
function coverNode(b) {
  if (b.cover) {
    const img = document.createElement('img');
    img.alt = '';
    img.src = URL.createObjectURL(b.cover);
    img.onload = () => URL.revokeObjectURL(img.src);
    return img;
  }
  let h = 0;
  for (const ch of b.title) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = h % 360;
  const d = document.createElement('div');
  d.className = 'gen';
  d.style.background = `linear-gradient(155deg, hsl(${hue} 45% 38%), hsl(${(hue + 40) % 360} 50% 24%))`;
  const bt = document.createElement('b'); bt.textContent = b.title;
  const sp = document.createElement('span'); sp.textContent = b.author || '';
  d.append(bt, sp);
  return d;
}
function bookMenu(b) {
  openSheet(b.title, (body) => {
    const p = document.createElement('div');
    p.className = 'field';
    p.innerHTML = `<div class="lbl"></div><select id="bookLangSel"></select>`;
    p.querySelector('.lbl').textContent = t('bookLang');
    const sel = p.querySelector('select');
    for (const l of LANGS) sel.append(new Option(l.name, l.code, false, l.code === b.lang));
    sel.onchange = async () => { b.lang = sel.value; b.langManual = true; b.langChecked = true; await db.putMeta(b); };
    const del = document.createElement('button');
    del.className = 'btn danger'; del.style.marginTop = '18px'; del.textContent = t('del');
    del.onclick = async () => {
      if (!confirm(t('confirmDel'))) return;
      await db.deleteBook(b.id);
      localStorage.removeItem('leio:pos:' + b.id);
      closeSheet(); renderLibrary();
    };
    body.append(p, kokoroSection(b), del);
  });
}

// ---------- Voz Kokoro: enviar o livro e ver se o áudio ficou pronto ----------
// Confere no site se o áudio deste livro já existe. Guarda o resultado no livro.
async function kokoroCheck(b) {
  const base = `kokoro/livros/${b.id}/`;
  try {
    const r = await fetch(base + 'meta.json?t=' + Date.now(), { cache: 'no-store' });
    if (r.ok) {
      const m = await r.json();
      if (S.meta?.id === b.id) { K.id = b.id; K.meta = m; }
      if (b.kokoro !== 'pronto' || b.kokoroDur !== m.dur) { b.kokoro = 'pronto'; b.kokoroDur = m.dur; await db.putMeta(b); }
      return 'pronto';
    }
    if (b.kokoro === 'enviado') {
      const e = await fetch(base + 'erro.json?t=' + Date.now(), { cache: 'no-store' });
      if (e.ok && (await e.json()).at * 1000 > (b.kokoroAt || 0) - 60000) { b.kokoro = 'erro'; await db.putMeta(b); return 'erro'; }
    }
  } catch (e) { console.warn(e); }
  return b.kokoro || null;
}
const kokoroToken = () => localStorage.getItem('leio:gh') || '';
function b64utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
// Manda as frases do livro (cortadas igual à tela) para o GitHub gerar o áudio.
async function kokoroSend(b) {
  const content = await db.getContent(b.id);
  if (!content) throw new Error('sem livro');
  const blocks = content.blocks.map((bl) => ({ h: bl.t === 'h' ? 1 : 0, s: splitSentences(bl.x, b.lang).map((x) => prepareForSpeech(x).trim()) }));
  const body = JSON.stringify({ v: 1, lang: b.lang, blocks });
  const api = `https://api.github.com/repos/${KOKORO_REPO}/contents/kokoro/fila/${b.id}.json`;
  const headers = { Authorization: `Bearer ${kokoroToken()}`, Accept: 'application/vnd.github+json' };
  let sha;
  const old = await fetch(api, { headers, cache: 'no-store' });
  if (old.ok) sha = (await old.json()).sha;
  const r = await fetch(api, { method: 'PUT', headers, body: JSON.stringify({ message: 'Leio: livro para a voz Kokoro', content: b64utf8(body), sha }) });
  if (!r.ok) { const err = new Error('github ' + r.status); err.status = r.status; throw err; }
  b.kokoro = 'enviado'; b.kokoroAt = Date.now(); b.kokoroOff = false; await db.putMeta(b);
}
function kokoroSection(b) {
  const wrap = document.createElement('div');
  const info = document.createElement('p'); info.className = 'hint';
  const btn = document.createElement('button'); btn.className = 'btn'; btn.style.marginTop = '8px';
  const btn2 = document.createElement('button'); btn2.className = 'btn ghost'; btn2.style.marginTop = '8px'; btn2.hidden = true;
  const tokWrap = document.createElement('div'); tokWrap.hidden = true; tokWrap.style.marginTop = '8px';
  const tok = document.createElement('input'); tok.type = 'password'; tok.placeholder = 'github_pat_...'; tok.autocomplete = 'off'; tok.className = 'tok';
  const tokHint = document.createElement('p'); tokHint.className = 'hint';
  tokHint.textContent = 'Cole aqui a chave do GitHub (só precisa uma vez). Ela fica guardada só neste iPhone e serve só para enviar livros.';
  tokWrap.append(tok, tokHint);
  const dur = (sec) => { const m = Math.round(sec / 60); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };
  const show = () => {
    btn2.hidden = true; btn.disabled = false;
    if (!KOKORO_LANGS.includes(b.lang)) { info.textContent = 'Por enquanto a voz Kokoro é só para livros em português e inglês.'; btn.hidden = true; return; }
    btn.hidden = false;
    if (b.kokoro === 'pronto') {
      info.textContent = `Pronta (${dur(b.kokoroDur || 0)} de áudio). ${b.kokoroOff ? 'Desligada neste livro.' : 'O livro toca com a voz Kokoro, também com a tela bloqueada. Precisa de internet para tocar.'}`;
      btn.textContent = b.kokoroOff ? 'Usar a voz Kokoro' : 'Voltar para a voz de antes';
      btn.onclick = async () => { b.kokoroOff = !b.kokoroOff; await db.putMeta(b); if (S.meta?.id === b.id) { S.meta.kokoroOff = b.kokoroOff; restartIfPlaying(); } show(); };
      return;
    }
    if (b.kokoro === 'enviado') {
      const mins = Math.round((Date.now() - (b.kokoroAt || 0)) / 60000);
      info.textContent = `Gerando o áudio no GitHub (enviado há ${mins} min). Um livro inteiro costuma levar de 10 a 40 minutos. Pode fechar o app.`;
      btn.textContent = 'Ver se já ficou pronto';
      btn.onclick = async () => { btn.disabled = true; await kokoroCheck(b); show(); };
      return;
    }
    info.textContent = b.kokoro === 'erro'
      ? 'A geração do áudio falhou. Pode tentar de novo.'
      : 'Gera o áudio do livro inteiro com a voz Kokoro, no GitHub. Depois o Leio só toca o MP3, também com a tela bloqueada.';
    btn.textContent = b.kokoro === 'erro' ? 'Tentar de novo' : 'Gerar voz Kokoro';
    btn.onclick = async () => {
      if (!kokoroToken()) {
        if (tokWrap.hidden) { tokWrap.hidden = false; tok.focus(); return; }
        const v = tok.value.trim();
        if (!v) { tok.focus(); return; }
        localStorage.setItem('leio:gh', v);
      }
      btn.disabled = true; info.textContent = 'Enviando o livro…';
      try { await kokoroSend(b); tokWrap.hidden = true; }
      catch (e) {
        console.error(e); noteError('kokoro envio: ' + e.message);
        if (e.status === 401 || e.status === 403 || e.status === 404) { localStorage.removeItem('leio:gh'); tok.value = ''; tokWrap.hidden = false; toast('A chave do GitHub não foi aceita. Confira e cole de novo.'); }
        else toast('Não deu para enviar. Confira a internet e tente de novo.');
      }
      show();
    };
  };
  show();
  if (b.kokoro !== 'pronto' && KOKORO_LANGS.includes(b.lang)) kokoroCheck(b).then(show);
  const lbl = document.createElement('div'); lbl.className = 'lbl'; lbl.textContent = 'Voz Kokoro';
  const f = document.createElement('div'); f.className = 'field'; f.style.marginTop = '18px';
  const code = document.createElement('p'); code.className = 'hint'; code.style.opacity = '.6'; code.textContent = `Código do livro: ${b.id}`;
  f.append(lbl, info, tokWrap, btn, btn2, code);
  return f;
}

// ---------- Importar ----------
$('#addBtn').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  for (const f of files) await importFile(f);
  renderLibrary();
};
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', async (e) => {
  e.preventDefault();
  if ($('#library').hidden) return;
  for (const f of e.dataTransfer.files) await importFile(f);
  renderLibrary();
});
async function importFile(file) {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const type = ext === 'pdf' || file.type === 'application/pdf' ? 'pdf' : ext === 'epub' || file.type === 'application/epub+zip' ? 'epub' : ext === 'txt' || file.type === 'text/plain' ? 'txt' : null;
  if (!type) { toast(t('unsupported')); return; }
  busy(true, `${t('importing')}\n${file.name}`, 0);
  try {
    let book;
    const onProgress = (f) => busy(true, null, f);
    if (type === 'pdf') {
      const buf = await file.arrayBuffer();
      let parsed = null, scanned = false;
      try { parsed = await parsePdf(new Uint8Array(buf.slice(0)), pdfjsLib, file.name, onProgress); scanned = parsed.scanRatio > 0.5; }
      catch (e) { if (e.code === 'noText') scanned = true; else throw e; }
      if (scanned) { // PDF escaneado fica de fora por enquanto: usa só o texto que o PDF já tem
        if (!parsed) throw Object.assign(new Error('noText'), { code: 'noText' });
        book = parsed;
      } else book = parsed;
    }
    else if (type === 'epub') book = await parseEpub(await file.arrayBuffer(), window.JSZip, DOMParser, file.name, onProgress);
    else book = parseTxt(await file.text(), file.name);
    if (!book.blocks.length) throw Object.assign(new Error('noText'), { code: 'noText' });
    const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
    let cover = null;
    if (book.cover) cover = await shrinkCover(new Blob([book.cover.data], { type: book.cover.type }));
    const meta = { id, title: book.title, author: book.author || '', lang: book.lang, langChecked: true, type, addedAt: Date.now(), lastOpened: 0, pct: 0, pos: { b: 0, s: 0, at: 0 }, cover, size: file.size, blocks: book.blocks.length };
    await db.saveBook(meta, { id, blocks: book.blocks, toc: book.toc });
    toast(`${book.title}: ${await langToast(book.lang)}`);
    navigator.storage?.persist?.();
  } catch (err) {
    console.error(err);
    toast(err.code === 'noText' ? t('noText') : err.code === 'ocrEmpty' ? t('ocrEmpty') : `${t('importError')} (${file.name})`);
  } finally { busy(false); if (!S.playing) releaseWake(); }
}
// "Idioma reconhecido: English (US) · voz Samantha" (ou a voz natural escolhida para o idioma)
async function langToast(lang) {
  let name = null;
  const nid = neuralId(lang);
  if (nid) { try { name = (await neural.voiceById(nid))?.label || null; } catch {} }
  if (!name) name = currentVoice(lang)?.name || null;
  return `${pt('detected')}: ${langName(lang)} · ${name ? `${pt('voiceWord')} ${name}` : pt('noVoiceLang')}`;
}
async function shrinkCover(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const w = 360, h = Math.round(bmp.height * (w / bmp.width));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(bmp, 0, 0, w, h);
    return await new Promise(r => c.toBlob(r, 'image/jpeg', 0.82)) || blob;
  } catch { return blob; }
}

// ---------- Painéis ----------
function openSheet(title, build) {
  $('#sheetTitle').textContent = title;
  const body = $('#sheetBody');
  body.replaceChildren();
  build(body);
  $('#sheet').hidden = false;
}
let sheetDone = null; // quem espera a resposta de um painel
function closeSheet() { $('#sheet').hidden = true; $('#sheetBody').replaceChildren(); const d = sheetDone; sheetDone = null; d?.(null); }
// Pergunta o idioma de um PDF escaneado antes de ler as páginas.
function askScanLang(name, guess) {
  return new Promise((resolve) => {
    let pick = LANGS.some((l) => l.code === guess) ? guess : getUiLang();
    openSheet(t('scannedTitle'), (body) => {
      const p = document.createElement('p'); p.textContent = t('scannedAsk'); p.style.lineHeight = '1.45';
      const nm = document.createElement('p'); nm.className = 'hint'; nm.textContent = name;
      const grid = document.createElement('div'); grid.className = 'lang-pick';
      for (const l of LANGS) {
        const b = document.createElement('button'); b.textContent = l.name; if (l.code === pick) b.className = 'on';
        b.onclick = () => { pick = l.code; grid.querySelectorAll('button').forEach((x) => x.classList.remove('on')); b.classList.add('on'); };
        grid.append(b);
      }
      const note = document.createElement('p'); note.className = 'hint'; note.textContent = t('ocrNote');
      const row = document.createElement('div'); row.className = 'row-between';
      const no = document.createElement('button'); no.className = 'btn ghost'; no.textContent = t('cancel');
      const go = document.createElement('button'); go.className = 'btn'; go.textContent = t('ocrRun');
      no.onclick = () => closeSheet();
      go.onclick = () => { sheetDone = null; closeSheet(); resolve(pick); };
      row.append(no, go);
      body.append(p, nm, grid, note, row);
    });
    sheetDone = resolve;
  });
}
$('#sheetClose').onclick = closeSheet;
$('.sheet-backdrop').onclick = closeSheet;

function field(label, inner) {
  const f = document.createElement('div');
  f.className = 'field';
  const l = document.createElement('div'); l.className = 'lbl'; l.textContent = label;
  f.append(l, inner);
  return f;
}
function segButtons(options, value, onPick) {
  const wrap = document.createElement('div'); wrap.className = 'seg';
  for (const [val, label] of options) {
    const b = document.createElement('button'); b.textContent = label; if (val === value) b.className = 'on';
    b.onclick = () => { wrap.querySelectorAll('button').forEach(x => x.classList.remove('on')); b.classList.add('on'); onPick(val); };
    wrap.append(b);
  }
  return wrap;
}

async function fillVoiceSelect() {
  const sel = $('#voiceSel');
  if (!sel) return;
  const lang = sel.dataset.lang;
  const list = voicesFor(lang);
  let nat = [];
  try { nat = await neural.voicesForLang(lang); } catch {}
  const have = [];
  for (const v of nat) if (await neural.isDownloaded(v)) have.push(v);
  if ($('#voiceSel') !== sel || sel.dataset.lang !== lang) return;
  const want = prefs.voices[lang];
  const curSys = currentVoice(lang);
  sel.replaceChildren();
  if (have.length) {
    const g = document.createElement('optgroup'); g.label = t('naturalGroup');
    for (const v of have) g.append(new Option(`${v.label} · ${qualName(v.quality)}`, v.id, false, v.id === want));
    sel.append(g);
  }
  if (list.length) {
    const g = document.createElement('optgroup'); g.label = t('systemGroup');
    for (const v of list) {
      const q = qualityLabel(v);
      g.append(new Option(`${v.name}${q ? ' · ' + q : ''} (${v.lang.replace('_', '-')})`, v.voiceURI, false, !neural.parseId(want) && v === curSys));
    }
    sel.append(g);
  }
  if (neural.parseId(want) && !have.some((v) => v.id === want)) { delete prefs.voices[lang]; savePrefs(); }
  sel.disabled = !sel.options.length;
  if (!sel.options.length) sel.append(new Option(t('noVoice'), ''));
  const c = $('#voiceCount');
  if (c) c.textContent = `${have.length + list.filter(v => vlang(v) === lang.toLowerCase()).length} ${t('voicesCount')} (${lang})`;
  renderNaturalList(lang, nat, have);
}
const qualName = (q) => ({ high: t('qHigh'), medium: t('qMedium'), low: t('qLow'), x_low: t('qLow') })[q] || q;
const mb = (n) => `${Math.round(n / 1e6)} MB`;
const downloading = new Map(); // chave do modelo -> fração baixada

function renderNaturalList(lang, nat, have) {
  natMemo.set(lang, [nat, have]);
  const box = $('#natList');
  if (!box) return;
  const fld = box.closest('.field'); if (fld) fld.hidden = !neural.hasNatural(lang);
  box.replaceChildren();
  if (!nat.length) { const p = document.createElement('p'); p.className = 'hint'; p.textContent = t('needsNet'); box.append(p); return; }
  const haveIds = new Set(have.map((v) => v.id));
  for (const v of nat) {
    const row = document.createElement('div'); row.className = 'nat-row';
    const info = document.createElement('div'); info.className = 'nat-info';
    const nm = document.createElement('b'); nm.textContent = v.label;
    const sub = document.createElement('small'); sub.textContent = `${qualName(v.quality)} · ${mb(v.size)}`;
    info.append(nm, sub);
    const act = document.createElement('div'); act.className = 'nat-act';
    const busyFrac = downloading.get(v.key);
    if (busyFrac != null) {
      const sp = document.createElement('span'); sp.className = 'nat-prog'; sp.textContent = `${Math.round(busyFrac * 100)}%`; act.append(sp);
    } else if (haveIds.has(v.id)) {
      const use = document.createElement('button'); use.className = 'btn small' + (prefs.voices[lang] === v.id ? ' on' : '');
      use.textContent = prefs.voices[lang] === v.id ? t('inUse') : t('use');
      use.onclick = () => { prefs.voices[lang] = v.id; savePrefs(); fillVoiceSelect(); restartIfPlaying(); };
      const del = document.createElement('button'); del.className = 'btn small ghost'; del.textContent = t('del');
      del.onclick = async () => {
        if (!confirm(t('confirmDelVoice'))) return;
        if (S.playing && neuralId() && neural.parseId(neuralId()).key === v.key) pause();
        await neural.removeVoice(v);
        for (const k of Object.keys(prefs.voices)) if (neural.parseId(prefs.voices[k])?.key === v.key) delete prefs.voices[k];
        savePrefs(); N.valid = false; fillVoiceSelect();
      };
      act.append(use, del);
    } else {
      const dl = document.createElement('button'); dl.className = 'btn small'; dl.textContent = t('download');
      dl.onclick = () => startDownload(v, lang);
      act.append(dl);
    }
    row.append(info, act);
    box.append(row);
  }
}
async function startDownload(v, lang) {
  if (downloading.has(v.key)) return;
  if (!navigator.onLine) { toast(t('needsNet')); return; }
  downloading.set(v.key, 0); fillVoiceSelect();
  navigator.storage?.persist?.();
  let last = 0;
  try {
    await neural.downloadVoice(v, (got, total) => {
      downloading.set(v.key, total ? got / total : 0);
      if (Date.now() - last > 500) { last = Date.now(); const box = $('#natList'); if (box) renderNaturalList(lang, ...lastNat(lang)); }
    });
    downloading.delete(v.key);
    if (!neural.parseId(prefs.voices[lang])) { prefs.voices[lang] = v.id; savePrefs(); restartIfPlaying(); }
    toast(t('voiceReady'));
  } catch (e) {
    console.error(e); downloading.delete(v.key); toast(t('downloadError'));
  }
  fillVoiceSelect();
}
// guarda a última lista para redesenhar o progresso sem consultar tudo de novo
const natMemo = new Map();
function lastNat(lang) { return natMemo.get(lang) || [[], []]; }

async function playSample(lang) {
  if (S.playing) pause();
  N.valid = false;
  const id = neural.parseId(prefs.voices[lang]) ? prefs.voices[lang] : null;
  if (!id) {
    synth?.cancel();
    const u = new SpeechSynthesisUtterance(SAMPLES[lang]);
    const v = currentVoice(lang); if (v) u.voice = v; u.lang = v?.lang || lang; u.rate = Math.min(prefs.rate, 2);
    synth?.speak(u);
    return;
  }
  // destrava o áudio dentro do toque e depois troca pelo trecho gerado
  N.audio.loop = true; N.audio.src = neural.silence(); N.audio.play().catch(() => {});
  try {
    const v = await neural.voiceById(id);
    const r = await neural.synth(v, [SAMPLES[lang]]);
    N.audio.loop = false; N.audio.src = URL.createObjectURL(neural.toWav(r.pcms, r.sampleRate));
    N.audio.playbackRate = prefs.rate; N.audio.play().catch(() => {});
  } catch (e) { console.error(e); N.audio.pause(); toast(t('voiceError')); }
}

function openSettings(inReader) {
  openSheet(t('settings'), (body) => {
    if (inReader) {
      const ls = document.createElement('select');
      for (const l of LANGS) ls.append(new Option(l.name, l.code, false, l.code === bookLang()));
      ls.onchange = async () => {
        S.meta.lang = ls.value; S.meta.langManual = true; S.meta.langChecked = true; await db.putMeta(S.meta);
        S.segCache.clear(); renderBook(); highlight(); $('#voiceSel').dataset.lang = ls.value; fillVoiceSelect(); restartIfPlaying();
      };
      body.append(field(t('bookLang'), ls));
    }
    // Voz (por idioma)
    const voiceWrap = document.createElement('div');
    const langPick = document.createElement('select');
    if (!inReader) {
      for (const l of LANGS) langPick.append(new Option(l.name, l.code, false, l.code === getUiLang()));
      voiceWrap.append(langPick);
      langPick.style.marginBottom = '8px';
    }
    const vs = document.createElement('select');
    vs.id = 'voiceSel';
    vs.dataset.lang = inReader ? bookLang() : getUiLang();
    langPick.onchange = () => { vs.dataset.lang = langPick.value; fillVoiceSelect(); };
    vs.onchange = () => { prefs.voices[vs.dataset.lang] = vs.value; savePrefs(); restartIfPlaying(); fillVoiceSelect(); };
    const row = document.createElement('div'); row.className = 'row-between'; row.style.marginTop = '8px';
    const count = document.createElement('small'); count.id = 'voiceCount'; count.style.color = 'var(--muted)';
    const sample = document.createElement('button'); sample.className = 'btn ghost'; sample.textContent = t('sample');
    sample.onclick = () => playSample(vs.dataset.lang);
    row.append(count, sample);
    voiceWrap.append(vs, row);
    body.append(field(t('voice'), voiceWrap));
    const nat = document.createElement('div'); nat.id = 'natList'; nat.className = 'nat-list';
    const natHint = document.createElement('p'); natHint.className = 'hint'; natHint.textContent = t('naturalHint');
    const natWrap = document.createElement('div'); natWrap.append(natHint, nat);
    body.append(field(t('naturalTitle'), natWrap));
    fillVoiceSelect();

    body.append(field(t('speed'), speedControl()));
    body.append(field(pt('slowSpeed'), segButtons(SLOW_RATES.map(r => [r, fmtRate(r)]), prefs.slow, (v) => { prefs.slow = v; savePrefs(); })));
    const size = segButtons([[16, 'A−−'], [18, 'A−'], [20, 'A'], [23, 'A+'], [26, 'A++'], [30, 'A+++']], prefs.size, (v) => { prefs.size = v; savePrefs(); applyLook(); });
    body.append(field(t('fontSize'), size));
    body.append(field(t('font'), segButtons([['serif', t('serif')], ['sans', t('sans')]], prefs.font, (v) => { prefs.font = v; savePrefs(); applyLook(); })));
    body.append(field(t('theme'), segButtons([['light', t('light')], ['sepia', t('sepia')], ['dark', t('dark')]], prefs.theme, (v) => { prefs.theme = v; savePrefs(); applyLook(); })));
    const ui = document.createElement('select');
    for (const l of LANGS) ui.append(new Option(l.name, l.code, false, l.code === getUiLang()));
    ui.onchange = () => { prefs.ui = ui.value; savePrefs(); setUiLang(ui.value); translateStatic(); closeSheet(); openSettings(inReader); if (!inReader) renderLibrary(); };
    body.append(field(t('uiLang'), ui));
    const hint = document.createElement('p'); hint.className = 'hint'; hint.textContent = t('voicesHint');
    const hint2 = document.createElement('p'); hint2.className = 'hint'; hint2.textContent = pt('slowHint');
    const ver = document.createElement('p'); ver.className = 'hint'; ver.style.opacity = '.7';
    const last = safeJSON(localStorage.getItem('leio:lastError'));
    ver.textContent = `Leio v${APP_VERSION}` + (last.msg ? ` · ${new Date(last.at).toLocaleString()} · ${last.msg}` : '');
    body.append(hint2, hint, ver);
  });
}
function speedControl() {
  const wrap = document.createElement('div');
  const big = document.createElement('div'); big.className = 'speed-big'; big.textContent = fmtRate(prefs.rate);
  const range = document.createElement('input'); range.type = 'range'; range.min = 0.5; range.max = MAX_RATE; range.step = 0.05; range.value = prefs.rate;
  const setFill = () => range.style.setProperty('--fill', ((range.value - 0.5) / (MAX_RATE - 0.5) * 100) + '%');
  setFill();
  const apply = (v) => { prefs.rate = Math.round(v * 100) / 100; savePrefs(); big.textContent = fmtRate(prefs.rate); updateSpeedBtn(); if (S.blocks.length) updateProgress(); };
  range.oninput = () => { setFill(); apply(+range.value); };
  range.onchange = () => applyRate();
  const presets = segButtons(RATES.map(r => [r, fmtRate(r)]), prefs.rate, (v) => { range.value = v; setFill(); apply(v); applyRate(); });
  presets.style.marginTop = '8px';
  const note = document.createElement('p'); note.className = 'hint'; note.textContent = t('rateNote');
  wrap.append(big, range, presets, note);
  return wrap;
}
const fmtRate = (r) => `${r.toFixed(2).replace(/0$/, '')}×`;
function updateSpeedBtn() { $('#speedBtn').textContent = fmtRate(prefs.rate); }
function updatePlayBtn() {
  const b = $('#playBtn');
  b.classList.toggle('playing', S.playing);
  b.querySelector('use').setAttribute('href', S.playing ? '#i-pause' : '#i-play');
  b.setAttribute('aria-label', t(S.playing ? 'pause' : 'play'));
}

function openToc() {
  openSheet(t('contents'), (body) => {
    if (!S.toc.length) { const p = document.createElement('p'); p.className = 'empty'; p.textContent = t('noToc'); body.append(p); return; }
    const list = document.createElement('div'); list.className = 'toc';
    let curIdx = -1;
    S.toc.forEach((e, i) => { if (e.b <= S.b) curIdx = i; });
    S.toc.forEach((e, i) => {
      const a = document.createElement('a'); a.href = '#';
      a.className = `d${e.d || 0}${i === curIdx ? ' on' : ''}`;
      a.textContent = tocLabel(e);
      a.onclick = (ev) => { ev.preventDefault(); closeSheet(); jump(e.b, 0); };
      list.append(a);
    });
    body.append(list);
    requestAnimationFrame(() => list.querySelector('.on')?.scrollIntoView({ block: 'center' }));
  });
}

// ---------- Botões ----------
$('#playBtn').onclick = () => (S.playing ? pause() : play());
$('#prevBtn').onclick = () => { const p = prevPos({ b: S.b, s: S.s }); jump(p.b, p.s); };
$('#nextBtn').onclick = () => { const p = nextPos({ b: S.b, s: S.s }); if (p) jump(p.b, p.s); };
$('#slowBtn').onclick = repeatSlow;
$('#speedBtn').onclick = () => openSheet(t('speed'), (body) => body.append(speedControl()));
$('#readerSettings').onclick = () => openSettings(true);
$('#libSettings').onclick = () => openSettings(false);
$('#tocBtn').onclick = openToc;
$('#backBtn').onclick = closeBook;
document.addEventListener('keydown', (e) => {
  if ($('#reader').hidden || !$('#sheet').hidden || e.target.matches('input, select, textarea')) return;
  if (e.code === 'Space') { e.preventDefault(); S.playing ? pause() : play(); }
  if (e.code === 'ArrowRight') $('#nextBtn').click();
  if (e.code === 'ArrowLeft') $('#prevBtn').click();
  if (e.code === 'KeyR') repeatSlow();
});

// ---------- Aparência e textos ----------
function applyLook() {
  document.body.dataset.theme = prefs.theme;
  document.body.dataset.font = prefs.font;
  document.documentElement.style.setProperty('--read-size', prefs.size + 'px');
  const meta = document.querySelector('meta[name=theme-color]');
  meta.content = getComputedStyle(document.body).getPropertyValue('--bg').trim() || '#fbfaf7';
  if (S.curSpan) requestAnimationFrame(() => S.curSpan?.scrollIntoView({ block: 'center' }));
}
function translateStatic() {
  document.querySelectorAll('[data-t]').forEach(el => { el.textContent = t(el.dataset.t); });
  document.querySelectorAll('[data-aria]').forEach(el => { el.setAttribute('aria-label', t(el.dataset.aria)); el.title = t(el.dataset.aria); });
  document.querySelectorAll('[data-paria]').forEach(el => { el.setAttribute('aria-label', pt(el.dataset.paria)); el.title = pt(el.dataset.paria); });
}

// ---------- Avisos ----------
let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3800);
}
function busy(on, text, frac, onCancel) {
  $('#busy').hidden = !on;
  const c = $('#busyCancel');
  c.hidden = !(on && onCancel);
  c.textContent = t('cancel');
  c.onclick = onCancel ? () => { onCancel(); c.disabled = true; } : null;
  if (!on || !onCancel) c.disabled = false;
  if (text != null) $('#busyText').textContent = text;
  if (frac != null) $('#busyBar').style.width = Math.round(frac * 100) + '%';
}

// ---------- Início ----------
setUiLang(prefs.ui);
translateStatic();
applyLook();
updateSpeedBtn();
renderLibrary();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').then(async (reg) => {
    await navigator.serviceWorker.ready;
    if (!localStorage.getItem('leio:offline')) { localStorage.setItem('leio:offline', '1'); toast(t('offline')); }
  }).catch((e) => console.warn('sw', e));
}

// Para testes automáticos.
window.__leio = { S, prefs, voicesFor, importFile, openBook, play, pause, jump, splitSentences, repeatSlow, neural, N };
