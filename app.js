import * as pdfjsLib from './vendor/pdf.min.js';
import { LANGS, SAMPLES, t, setUiLang, getUiLang } from './i18n.js';
import { parsePdf, parseEpub, parseTxt } from './parsers.js';
import * as db from './db.js';
import * as neural from './neural.js';
import { pickBookLang } from './lang.js';
import { pt, langName, SLOW_RATES } from './pronounce.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.js', import.meta.url).href;

const $ = (s) => document.querySelector(s);
const APP_VERSION = 8;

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
// Voz Kokoro: áudio gerado antes no GitHub, o app só toca o MP3.
// Novo (v8): capítulos gerados no repositório PRIVADO leio-vozes, baixados com a chave e guardados no iPhone.
// Antigo (v7): livros inteiros em kokoro/livros/<id>/ do repositório público, tocados pela internet.
const KOKORO_LANGS = ['pt-BR', 'en-US'];
const VOZES_REPO = 'carlosdesousancopy/leio-vozes';
const KVOICES = { 'pt-BR': [['pf_dora', 'Dora'], ['pm_alex', 'Alex']], 'en-US': [['af_heart', 'Heart']] };
const kVoiceName = (v) => Object.values(KVOICES).flat().find((x) => x[0] === v)?.[1] || v || '';
const K = { id: null, parts: [], pending: new Map() };
const cmpPos = (a, b) => a.b - b.b || a.s - b.s;
// Acha o trecho com áudio Kokoro que cobre a frase (pula frases sem letras, que não têm áudio).
function kFind(b, s) {
  if (!S.meta || K.id !== S.meta.id || !K.parts.length || !S.blocks.length) return null;
  let p = { b, s }, n = 0;
  while (p && !speakable(segs(p.b)[p.s] || '') && n++ < 300) p = nextPos(p);
  if (!p) return null;
  const lang = bookLang();
  for (let k = 0; k < K.parts.length; k++) {
    const P = K.parts[k];
    if (P.lang !== lang || cmpPos(P.first, p) > 0 || cmpPos(p, P.last) > 0) continue;
    for (const m of P.marks) if (m[0] > p.b || (m[0] === p.b && m[1] >= p.s)) return { k, t0: m[2] };
  }
  return null;
}
const kokoroOn = () => !!(S.meta && !S.meta.kokoroOff && kFind(S.b, S.s));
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
function startKokoro() {
  ++N.gen;
  setRepeating(false);
  S.gen++; if (synth?.speaking) synth.cancel();
  clearChunks();
  N.prod = null; N.valid = true; N.lastMark = null; N.first = false;
  highlight();
  const f = kFind(S.b, S.s);
  if (!f) { N.valid = false; if (neuralId()) startNeural(); else { N.audio.pause(); startSpeaking(); } return; }
  kokoroPart(f.k, Math.max(0, f.t0 - 0.05), prefs.rate);
}
// Toca a parte k a partir de t0. As partes do repositório privado vêm do iPhone (ou são baixadas na hora).
function kokoroPart(k, t0, rate, marksOnly) {
  const P = K.parts[k];
  const g = N.gen;
  const go = (url, isBlob) => {
    if (g !== N.gen) { if (isBlob) URL.revokeObjectURL(url); return; }
    if (N.cur) URL.revokeObjectURL(N.cur.url);
    N.cur = { url, marks: marksOnly || P.marks.map(([b, s, a, c]) => ({ b, s, t0: a, t1: c })), dur: P.dur, kokoro: k };
    N.waiting = false; N.audio.loop = false; N.switching = true;
    N.audio.src = url + (!isBlob && t0 > 0.3 ? `#t=${t0.toFixed(2)}` : '');
    N.audio.addEventListener('loadedmetadata', () => { if ((isBlob ? t0 > 0.05 : t0 > 0.3) && Math.abs(N.audio.currentTime - t0) > 0.3) { try { N.audio.currentTime = t0; } catch {} } }, { once: true });
    N.audio.defaultPlaybackRate = rate; N.audio.playbackRate = rate;
    N.audio.play().catch((e) => { console.warn(e); noteError('kokoro: ' + e.message); });
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
    if (!marksOnly) kPrefetch(k);
  };
  if (P.src === 'pub') { go(P.url, false); return; }
  N.cur = null; holdSilence(); // segura o áudio do iPhone enquanto abre o MP3 guardado
  kBlob(P).then((blob) => go(URL.createObjectURL(blob), true)).catch((e) => {
    if (g !== N.gen) return;
    console.error(e); noteError('kokoro parte: ' + e.message);
    pause(); toast(e.code === 'auth' ? 'A chave do GitHub não abriu o áudio. Confira nos Ajustes.' : 'Não consegui abrir o áudio Kokoro deste trecho. Ele ainda não foi baixado: conecte à internet uma vez.');
  });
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
  if (N.cur && N.cur.kokoro !== undefined) { // Kokoro: próxima parte, se o trecho seguinte também tem áudio
    const P = K.parts[N.cur.kokoro];
    const last = P.marks[P.marks.length - 1];
    const nxt = last && nextPos({ b: last[0], s: last[1] });
    URL.revokeObjectURL(N.cur.url); N.cur = null;
    if (!nxt) { N.valid = false; S.playing = false; N.audio.pause(); updatePlayBtn(); savePos(); toast(t('done')); return; }
    const f = !S.meta?.kokoroOff && kFind(nxt.b, nxt.s);
    if (f) { kokoroPart(f.k, Math.max(0, f.t0 - 0.05), prefs.rate); return; }
    // Acabou o trecho gerado: segue com a voz de antes.
    S.b = nxt.b; S.s = nxt.s; N.valid = false; highlight(); savePosSoon();
    toast('Acabou o trecho com a voz Kokoro. Sigo com a voz de antes.');
    if (neuralId()) startNeural(); else { N.audio.pause(); startSpeaking(); }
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
  const f = kFind(p.b, p.s);
  const m = f && K.parts[f.k].marks.find((x) => x[0] === p.b && x[1] === p.s);
  if (m) {
    R.neural = true; R.kokoro = { t1: m[3] };
    kokoroPart(f.k, Math.max(0, m[2] - 0.05), prefs.slow, [{ b: p.b, s: p.s, t0: m[2], t1: m[3] }]);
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
  K.id = null; K.parts = [];
  kLoad(meta).then(() => kSync(meta)).then((news) => { if (news && S.meta?.id === meta.id) toast(`Voz Kokoro pronta: ${news}`); }).catch((e) => console.warn(e));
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
  for (const b of books) if ((b.kjobs || []).some((j) => j.state === 'enviado')) kSync(b).then((news) => { if (news) toast(`Voz Kokoro pronta: ${b.title} (${news})`); }).catch(() => {});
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
      kForget((b.kjobs || []).map((j) => j.id));
      closeSheet(); renderLibrary();
    };
    body.append(p, kokoroSection(b), del);
  });
}

// ---------- Voz Kokoro: mandar capítulos para o GitHub, baixar e guardar o áudio ----------
const kokoroToken = () => localStorage.getItem('leio:gh') || '';
const KCACHE = 'leio-kokoro-audio';
const kKey = (job, f) => new URL(`./kokoro-audio/${job}/${f}`, location.href).href;
const K_CHARS_MIN = 14.5 * 60;   // letras por minuto de áudio (a 1×)
const K_RUN_PER_MIN = 0.62;      // minutos de máquina do GitHub por minuto de áudio (medido: 18 min de áudio em 11,4 min)
const kMin = (chars) => Math.max(1, Math.round(chars / K_CHARS_MIN));
const kDur = (sec) => { const m = Math.max(1, Math.round(sec / 60)); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };
const kMB = (bytes) => `${Math.max(1, Math.round(bytes / 1048576))} MB`;
function b64utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
// Chamada à API do GitHub no repositório privado, com a chave guardada no iPhone.
async function gh(path, { method = 'GET', body, raw = false } = {}) {
  const tok = kokoroToken();
  if (!tok) throw Object.assign(new Error('sem chave'), { code: 'auth' });
  const r = await fetch(`https://api.github.com/repos/${VOZES_REPO}${path ? '/' + path : ''}`, {
    method, cache: 'no-store', body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: `Bearer ${tok}`, Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (r.status === 401) throw Object.assign(new Error('github 401'), { code: 'auth', status: 401 });
  return r;
}
function kPart(src, job, lang, p, url) {
  const a = p.marks[0] || [0, 0], z = p.marks[p.marks.length - 1] || a;
  return { src, job, lang, f: p.f, url, dur: p.dur, size: p.size || 0, marks: p.marks, first: { b: a[0], s: a[1] }, last: { b: z[0], s: z[1] } };
}
// Junta o áudio pronto do livro: os capítulos do repositório privado (o mais novo vence) e o livro antigo do público.
async function kLoad(b) {
  const parts = [];
  const jobs = (b.kjobs || []).filter((j) => j.state === 'pronto' && j.meta).sort((x, y) => (y.at || 0) - (x.at || 0));
  for (const j of jobs) for (const p of j.meta.parts) if (p.marks.length) parts.push(kPart('gh', j.id, j.meta.lang, p));
  if (b.kokoro === 'pronto' || b.kokoro === 'enviado') {
    try {
      const r = await fetch(`kokoro/livros/${b.id}/meta.json?t=${Date.now()}`, { cache: 'no-store' });
      if (r.ok) {
        const m = await r.json();
        for (const p of m.parts) if (p.marks.length) parts.push(kPart('pub', b.id, m.lang, p, new URL(`kokoro/livros/${b.id}/${p.f}`, location.href).href));
        if (b.kokoro !== 'pronto' || b.kokoroDur !== m.dur) { b.kokoro = 'pronto'; b.kokoroDur = m.dur; await db.putMeta(b); }
      }
    } catch (e) { console.warn(e); }
  }
  if (S.meta?.id === b.id) { K.id = b.id; K.parts = parts; }
  return parts;
}
// MP3 de uma parte: do iPhone se já foi guardado, senão baixa do GitHub e guarda.
function kBlob(P) {
  const key = kKey(P.job, P.f);
  if (K.pending.has(key)) return K.pending.get(key);
  const pr = (async () => {
    const c = await caches.open(KCACHE);
    const hit = await c.match(key);
    if (hit) return new Blob([await hit.arrayBuffer()], { type: 'audio/mpeg' });
    const r = await gh(`contents/pronto/${P.job}/${P.f}`, { raw: true });
    if (!r.ok) throw Object.assign(new Error('github ' + r.status), { code: r.status === 404 || r.status === 403 ? 'auth' : 'net' });
    const blob = new Blob([await r.arrayBuffer()], { type: 'audio/mpeg' });
    await c.put(key, new Response(blob, { headers: { 'Content-Type': 'audio/mpeg' } }));
    return blob;
  })().finally(() => K.pending.delete(key));
  K.pending.set(key, pr);
  return pr;
}
// Enquanto toca, já guarda as duas partes seguintes (para continuar sem internet e com a tela bloqueada).
function kPrefetch(k) { for (const j of [k + 1, k + 2]) { const P = K.parts[j]; if (P && P.src === 'gh') kBlob(P).catch(() => {}); } }
async function kCachedCount(j) {
  const c = await caches.open(KCACHE);
  let n = 0;
  for (const p of j.meta.parts) if (await c.match(kKey(j.id, p.f))) n++;
  return n;
}
async function kForget(ids) {
  if (!ids.length) return;
  const c = await caches.open(KCACHE);
  for (const req of await c.keys()) if (ids.some((id) => req.url.includes(`/kokoro-audio/${id}/`))) await c.delete(req);
}
// Baixa todas as partes de um capítulo pronto (só uma vez por vez).
const KDL = new Map(); // job -> { done, total }
async function kDownload(j) {
  if (KDL.has(j.id)) return;
  const st = { done: 0, total: j.meta.parts.length };
  KDL.set(j.id, st);
  try {
    for (const p of j.meta.parts) { await kBlob(kPart('gh', j.id, j.meta.lang, p)); st.done++; }
  } finally { KDL.delete(j.id); }
}
function kAutoDownload(b) {
  for (const j of b.kjobs || []) if (j.state === 'pronto' && j.meta && (j.size || 0) <= 80 * 1048576) kDownload(j).catch((e) => console.warn(e));
}
let kListCache = { at: 0, names: [] };
async function kList() {
  if (Date.now() - kListCache.at < 60000) return kListCache.names;
  const r = await gh('contents/pronto');
  const names = r.ok ? (await r.json()).filter((e) => e.type === 'dir').map((e) => e.name) : [];
  kListCache = { at: Date.now(), names };
  return names;
}
async function kJobCheck(j) {
  const r = await gh(`contents/pronto/${j.id}/meta.json`, { raw: true });
  if (r.ok) {
    const m = JSON.parse(await r.text());
    Object.assign(j, { state: 'pronto', meta: m, dur: m.dur, size: m.parts.reduce((a, p) => a + (p.size || 0), 0), voice: j.voice || m.voice, label: j.label || m.label, at: j.at || m.at * 1000 });
    return 'pronto';
  }
  if (r.status === 404) {
    const e = await gh(`contents/erro/${j.id}.json`, { raw: true });
    if (e.ok) { j.state = 'erro'; return 'erro'; }
  }
  return j.state;
}
// Confere no GitHub o que ficou pronto. Também acha áudio deste livro que o app ainda não conhecia.
async function kSync(b) {
  if (!kokoroToken() || !KOKORO_LANGS.includes(b.lang)) return null;
  const news = [];
  let changed = false;
  try {
    for (const name of await kList()) if (name.startsWith(b.id + '--') && !(b.kjobs || []).some((j) => j.id === name)) { b.kjobs = [...(b.kjobs || []), { id: name, state: 'enviado', at: 0 }]; changed = true; }
  } catch (e) { console.warn(e); }
  for (const j of b.kjobs || []) if (j.state === 'enviado') {
    try { const st = await kJobCheck(j); if (st !== 'enviado') { changed = true; if (st === 'pronto') news.push(j.label || kVoiceName(j.voice)); } } catch (e) { console.warn(e); }
  }
  if (b.kokoro === 'enviado' && (b.kjobs || []).some((j) => j.state === 'pronto')) { b.kokoro = null; changed = true; } // envio antigo que travou
  if (changed) { await db.putMeta(b); if (S.meta?.id === b.id) { Object.assign(S.meta, b); await kLoad(S.meta); } kAutoDownload(b); }
  return news.length ? news.join(', ') : null;
}
// Progresso no GitHub (só aparece se a chave também puder ler o Actions).
async function kProgress(j) {
  try {
    const r = await gh('actions/runs?per_page=10');
    if (!r.ok) return null;
    const runs = (await r.json()).workflow_runs.filter((x) => Date.parse(x.created_at) >= (j.at || 0) - 120000 && x.conclusion !== 'cancelled');
    const run = runs[runs.length - 1];
    if (!run) return null;
    if (run.status !== 'in_progress') return run.status === 'completed' ? 'terminando' : 'na fila do GitHub';
    const jr = await gh(`actions/runs/${run.id}/jobs?per_page=50`);
    if (!jr.ok) return 'gerando';
    const jobs = (await jr.json()).jobs.filter((x) => x.name.startsWith('gerar'));
    if (!jobs.length) return 'começando';
    const done = jobs.filter((x) => x.status === 'completed').length;
    return done === jobs.length ? 'juntando o áudio' : `gerando: ${done} de ${jobs.length} partes prontas`;
  } catch { return null; }
}
// Divide o livro em capítulos pelo sumário (ou em partes de ~25 min, quando não há sumário).
function kChapters(content) {
  const blocks = content.blocks, n = blocks.length;
  const size = (a, z) => { let c = 0; for (let i = a; i < z; i++) c += blocks[i].x.length; return c; };
  const toc = (content.toc || []).filter((e) => !e.page && Number.isFinite(e.b) && e.b < n).sort((a, b) => a.b - b.b || (a.d || 0) - (b.d || 0));
  let out = [];
  if (toc.length >= 2) {
    let parent = '';
    const starts = [];
    for (const e of toc) {
      const lab = (e.label || '').trim() || `#${starts.length + 1}`;
      if (!e.d) parent = lab;
      const label = e.d && parent && lab.length <= 14 ? `${parent} · ${lab}` : lab;
      if (starts.length && starts[starts.length - 1].b === e.b) { starts[starts.length - 1].label = label; continue; }
      starts.push({ b: e.b, label });
    }
    if (starts[0].b > 0) starts.unshift({ b: 0, label: 'Início' });
    out = starts.map((x, i) => ({ from: x.b, to: i + 1 < starts.length ? starts[i + 1].b : n, label: x.label }));
  } else {
    let a = 0, c = 0;
    for (let i = 0; i < n; i++) { c += blocks[i].x.length; if (c >= 20000 || i === n - 1) { out.push({ from: a, to: i + 1, label: `Parte ${out.length + 1}` }); a = i + 1; c = 0; } }
  }
  const merged = [];
  for (const ch of out) {
    ch.chars = size(ch.from, ch.to);
    const prev = merged[merged.length - 1];
    if (prev && prev.chars < 1500) { prev.to = ch.to; prev.chars += ch.chars; prev.label = ch.label; } // títulos e epígrafes vão junto com o capítulo seguinte
    else if (ch.chars > 0) merged.push(ch);
  }
  return merged;
}
async function kSend(b, voice, ch) {
  const content = await db.getContent(b.id);
  if (!content) throw new Error('sem livro');
  const blocks = content.blocks.slice(ch.from, ch.to).map((bl) => ({ h: bl.t === 'h' ? 1 : 0, s: splitSentences(bl.x, b.lang).map((x) => prepareForSpeech(x).trim()) }));
  const id = `${b.id}--${ch.from}-${voice.slice(3)}-${Date.now().toString(36)}`;
  const job = { v: 2, book: b.id, lang: b.lang, voice, label: ch.label, b0: ch.from, blocks };
  const r = await gh(`contents/fila/${id}.json`, { method: 'PUT', body: { message: `Leio: ${ch.label} com a voz ${kVoiceName(voice)}`, content: b64utf8(JSON.stringify(job)) } });
  if (!r.ok) throw Object.assign(new Error('github ' + r.status), { status: r.status, code: [403, 404].includes(r.status) ? 'auth' : 'net' });
  b.kjobs = [...(b.kjobs || []), { id, voice, label: ch.label, from: ch.from, to: ch.to, chars: ch.chars, state: 'enviado', at: Date.now() }];
  b.kokoroOff = false;
  await db.putMeta(b);
  if (S.meta?.id === b.id) Object.assign(S.meta, { kjobs: b.kjobs, kokoroOff: false });
}
// Campo da chave do GitHub (Ajustes e painel da voz Kokoro).
function kTokenField(onSaved) {
  const w = document.createElement('div');
  const show = () => {
    w.replaceChildren();
    const info = document.createElement('p'); info.className = 'hint'; info.style.marginTop = '0';
    if (kokoroToken()) {
      info.textContent = 'Chave guardada só neste iPhone.';
      const row = document.createElement('div'); row.className = 'row-between'; row.style.marginTop = '8px';
      const test = document.createElement('button'); test.className = 'btn ghost small'; test.textContent = 'Testar a chave';
      test.onclick = async () => {
        test.disabled = true;
        try { const r = await gh(''); toast(r.ok ? 'Chave aceita: ela abre o leio-vozes.' : 'A chave não abre o repositório leio-vozes. Confira o acesso dela no GitHub.'); }
        catch (e) { toast(e.code === 'auth' ? 'A chave não foi aceita pelo GitHub. Cole de novo.' : 'Sem internet para testar agora.'); }
        test.disabled = false;
      };
      const change = document.createElement('button'); change.className = 'btn ghost small'; change.textContent = 'Trocar a chave';
      change.onclick = () => { if (!confirm('Apagar a chave guardada e colar outra?')) return; localStorage.removeItem('leio:gh'); show(); };
      row.append(test, change);
      w.append(info, row);
      return;
    }
    info.textContent = 'Cole aqui a chave do GitHub que abre o repositório leio-vozes (só precisa uma vez). Ela fica guardada só neste iPhone.';
    const tok = document.createElement('input'); tok.type = 'password'; tok.placeholder = 'github_pat_...'; tok.autocomplete = 'off'; tok.className = 'tok'; tok.style.marginTop = '8px';
    const save = document.createElement('button'); save.className = 'btn'; save.style.marginTop = '8px'; save.textContent = 'Guardar a chave';
    save.onclick = async () => {
      const v = tok.value.trim();
      if (!v) { tok.focus(); return; }
      localStorage.setItem('leio:gh', v);
      save.disabled = true;
      try {
        const r = await gh('');
        if (!r.ok) { toast('A chave foi guardada, mas não abre o repositório leio-vozes. Confira o acesso dela no GitHub.'); }
        else toast('Chave guardada e aceita.');
      } catch (e) {
        if (e.code === 'auth') { localStorage.removeItem('leio:gh'); toast('O GitHub não aceitou essa chave. Confira e cole de novo.'); save.disabled = false; return; }
        toast('Chave guardada. Não deu para testar agora (sem internet).');
      }
      show(); onSaved?.();
    };
    w.append(info, tok, save);
  };
  show();
  return w;
}
// Painel da voz Kokoro de um livro: capítulos prontos, gerando, e o botão para gerar um capítulo.
function kokoroSection(b) {
  const f = document.createElement('div'); f.className = 'field kokoro'; f.style.marginTop = '18px';
  const lbl = document.createElement('div'); lbl.className = 'lbl'; lbl.textContent = 'Voz Kokoro';
  const body = document.createElement('div');
  f.append(lbl, body);
  if (!KOKORO_LANGS.includes(b.lang)) {
    const p = document.createElement('p'); p.className = 'hint'; p.textContent = 'Por enquanto a voz Kokoro é só para livros em português e inglês.';
    body.append(p); return f;
  }
  let chapters = null, pickVoice = (KVOICES[b.lang] || [])[0]?.[0], pickCh = null, timer = null, sending = false;
  const voices = KVOICES[b.lang] || [];
  const ago = (at) => { const m = Math.round((Date.now() - at) / 60000); return m < 1 ? 'agora' : m < 60 ? `há ${m} min` : `há ${Math.floor(m / 60)} h ${m % 60} min`; };
  const row = (title, sub, ...btns) => {
    const r = document.createElement('div'); r.className = 'kjob';
    const t1 = document.createElement('div'); t1.className = 'kt';
    const b1 = document.createElement('b'); b1.textContent = title;
    const s1 = document.createElement('small'); s1.textContent = sub;
    t1.append(b1, s1); r.append(t1, ...btns);
    return { r, s1 };
  };
  const smallBtn = (txt, fn, ghost = true) => { const x = document.createElement('button'); x.className = `btn small${ghost ? ' ghost' : ''}`; x.textContent = txt; x.onclick = fn; return x; };
  const render = async () => {
    if (!chapters) { const c = await db.getContent(b.id); chapters = c ? kChapters(c) : []; const at = S.meta?.id === b.id ? S.b : (b.pos?.b || 0); pickCh = Math.max(0, chapters.findIndex((ch) => at >= ch.from && at < ch.to)); }
    body.replaceChildren();
    const jobs = (b.kjobs || []).slice().sort((x, y) => (x.from ?? x.meta?.b0 ?? 0) - (y.from ?? y.meta?.b0 ?? 0));
    const ready = jobs.filter((j) => j.state === 'pronto');
    for (const j of jobs) {
      const name = j.label || '(capítulo)';
      const voice = kVoiceName(j.voice);
      if (j.state === 'pronto') {
        const dl = KDL.get(j.id);
        const { r, s1 } = row(name, `${voice} · ${kDur(j.dur || 0)} · ${dl ? `baixando ${dl.done} de ${dl.total}` : 'conferindo…'}`,
          smallBtn('Apagar', async () => { if (!confirm(`Apagar do iPhone o áudio de "${name}" (${voice})?`)) return; b.kjobs = b.kjobs.filter((x) => x.id !== j.id); await db.putMeta(b); if (S.meta?.id === b.id) { S.meta.kjobs = b.kjobs; await kLoad(S.meta); } await kForget([j.id]); render(); }));
        body.append(r);
        if (!dl) kCachedCount(j).then((n) => {
          if (n >= j.meta.parts.length) s1.textContent = `${voice} · ${kDur(j.dur || 0)} · guardado no iPhone`;
          else { s1.textContent = `${voice} · ${kDur(j.dur || 0)} · ${n ? `${n} de ${j.meta.parts.length} partes guardadas` : 'toca pela internet'}`; r.insertBefore(smallBtn(`Baixar ${kMB(j.size || 0)}`, () => { kDownload(j).finally(render); setTimeout(render, 300); }, false), r.lastChild); }
        });
      } else if (j.state === 'erro') {
        body.append(row(name, `${voice} · a geração falhou`,
          smallBtn('Apagar', async () => { b.kjobs = b.kjobs.filter((x) => x.id !== j.id); await db.putMeta(b); render(); })).r);
      } else {
        const { r, s1 } = row(name, `${voice} · gerando no GitHub (enviado ${ago(j.at || Date.now())})`);
        body.append(r);
        kProgress(j).then((p) => { if (p) s1.textContent = `${voice} · ${p} (enviado ${ago(j.at || Date.now())})`; });
      }
    }
    if (b.kokoro === 'pronto') body.append(row('Livro inteiro (versão antiga)', `${kDur(b.kokoroDur || 0)} · toca pela internet`).r);
    if (ready.length || b.kokoro === 'pronto') {
      const tg = smallBtn(b.kokoroOff ? 'Usar a voz Kokoro neste livro' : 'Voltar para a voz de antes', async () => { b.kokoroOff = !b.kokoroOff; await db.putMeta(b); if (S.meta?.id === b.id) { S.meta.kokoroOff = b.kokoroOff; restartIfPlaying(); } render(); });
      tg.style.marginTop = '8px';
      body.append(tg);
    }
    // Gerar um capítulo novo
    const g = document.createElement('div'); g.className = 'kgen';
    const vs = document.createElement('select');
    for (const [id, nm] of voices) vs.append(new Option(`${nm}${id[1] === 'm' ? ' (masculina)' : ' (feminina)'}`, id, false, id === pickVoice));
    vs.onchange = () => { pickVoice = vs.value; upd(); };
    const cs = document.createElement('select'); cs.style.marginTop = '8px';
    chapters.forEach((ch, i) => {
      const has = jobs.filter((j) => j.state !== 'erro' && j.from === ch.from).map((j) => kVoiceName(j.voice));
      cs.append(new Option(`${ch.label} · ~${kMin(ch.chars)} min${has.length ? ' · já tem ' + has.join(', ') : ''}`, String(i), false, i === pickCh));
    });
    const whole = { from: 0, to: S.meta?.id === b.id ? S.blocks.length : chapters.length ? chapters[chapters.length - 1].to : 0, label: 'Livro inteiro', chars: chapters.reduce((a, c) => a + c.chars, 0) };
    cs.append(new Option(`Livro inteiro · ~${kDur(whole.chars / 14.5)}`, 'all', false, pickCh === 'all'));
    cs.onchange = () => { pickCh = cs.value === 'all' ? 'all' : +cs.value; upd(); };
    const est = document.createElement('p'); est.className = 'hint';
    const go = document.createElement('button'); go.className = 'btn'; go.style.marginTop = '8px';
    const tokBox = document.createElement('div'); tokBox.style.marginTop = '8px';
    const sel = () => (pickCh === 'all' ? whole : chapters[pickCh]);
    const upd = () => {
      const ch = sel();
      go.textContent = `Gerar com ${pickVoice?.[1] === 'm' ? 'o' : 'a'} ${kVoiceName(pickVoice)}`;
      go.disabled = sending || !ch || !kokoroToken();
      if (!ch) { est.textContent = 'Este livro não tem texto para gerar.'; return; }
      const min = kMin(ch.chars), parts = Math.max(1, Math.ceil(ch.chars / 12000)), shards = Math.min(20, parts), per = Math.ceil(parts / shards);
      const run = Math.ceil(min * K_RUN_PER_MIN) + shards * 2, ready = Math.ceil(per * Math.min(min, 14) * K_RUN_PER_MIN) + 5;
      est.textContent = `Uns ${kDur(min * 60)} de áudio. O GitHub gasta perto de ${run} dos 2.000 minutos grátis do mês, e fica pronto em uns ${ready} min (pode demorar mais se o GitHub estiver cheio). Pode fechar o app enquanto isso.`
        + (pickCh === 'all' && run > 400 ? ' Atenção: o livro inteiro usa uma parte grande dos minutos do mês. Gerar capítulo por capítulo sai mais leve.' : '');
    };
    go.onclick = async () => {
      const ch = sel();
      if (!ch || sending) return;
      sending = true; upd(); go.textContent = 'Enviando…';
      try { await kSend(b, pickVoice, ch); toast(`Enviado: ${ch.label}. Aviso aqui quando ficar pronto.`); kListCache.at = 0; }
      catch (e) {
        console.error(e); noteError('kokoro envio: ' + e.message);
        toast(e.code === 'auth' ? 'A chave do GitHub não abriu o repositório leio-vozes. Confira a chave nos Ajustes.' : 'Não deu para enviar. Confira a internet e tente de novo.');
      }
      sending = false; render();
    };
    g.append(vs, cs, est);
    if (!kokoroToken()) tokBox.append(kTokenField(() => render()));
    g.append(tokBox, go);
    const glbl = document.createElement('div'); glbl.className = 'lbl'; glbl.style.marginTop = '14px'; glbl.textContent = 'Gerar áudio de um capítulo';
    body.append(glbl, g);
    upd();
  };
  render();
  // Enquanto o painel está aberto, confere o GitHub a cada 20 s se há algo gerando.
  kSync(b).then((news) => { if (news) toast(`Voz Kokoro pronta: ${news}`); render(); }).catch(() => {});
  timer = setInterval(async () => {
    if (!f.isConnected) { clearInterval(timer); return; }
    if ((b.kjobs || []).some((j) => j.state === 'enviado')) { const news = await kSync(b).catch(() => null); if (news) toast(`Voz Kokoro pronta: ${news}`); }
    if (f.isConnected && !sending && !f.contains(document.activeElement)) render();
  }, 20000);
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
    body.append(field('Voz Kokoro: chave do GitHub', kTokenField()));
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
    if (!S.toc.length) { const p = document.createElement('p'); p.className = 'empty'; p.textContent = t('noToc'); body.append(p); if (KOKORO_LANGS.includes(S.meta.lang)) body.append(kokoroSection(S.meta)); return; }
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
    if (KOKORO_LANGS.includes(S.meta.lang)) body.append(kokoroSection(S.meta));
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
window.__leio = { S, K, kFind, kSync, kChapters, prefs, voicesFor, importFile, openBook, play, pause, jump, splitSentences, repeatSlow, neural, N };
