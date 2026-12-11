import * as pdfjsLib from './vendor/pdf.min.js';
import { LANGS, SAMPLES, t, setUiLang, getUiLang } from './i18n.js';
import { parsePdf, parseEpub, parseTxt } from './parsers.js';
import * as db from './db.js';
import { pickBookLang } from './lang.js';
import { pt, langName, SLOW_RATES } from './pronounce.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.js', import.meta.url).href;

const $ = (s) => document.querySelector(s);
const APP_VERSION = 5;

// Guarda o último erro, para aparecer nos Ajustes e ajudar a achar o problema.
function noteError(msg) { try { localStorage.setItem('leio:lastError', JSON.stringify({ msg: String(msg).slice(0, 200), at: Date.now(), v: APP_VERSION })); } catch {} }
window.addEventListener('error', (e) => noteError(e.message || e.error));
window.addEventListener('unhandledrejection', (e) => noteError(e.reason?.message || e.reason));

// Se a página veio de uma versão antiga guardada, cria o botão que faltar em vez de travar.
if (!document.getElementById('slowBtn')) {
  const b = document.createElement('button'); b.id = 'slowBtn'; b.className = 'icon big'; b.dataset.paria = 'slow';
  b.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" fill="none"/><path d="M6.2 2.8v4.4h4.4" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>';
  document.getElementById('prevBtn')?.before(b);
}
const synth = window.speechSynthesis;
const CHARS_PER_SEC = 14.5; // ritmo médio de leitura a 1×
const AHEAD = 3; // frases enfileiradas à frente, para a voz não parar entre elas
const RATES = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

// ---------- Preferências ----------
const prefs = Object.assign({ ui: 'pt-BR', rate: 1, slow: 0.6, size: 20, theme: 'light', font: 'serif', voices: {} }, safeJSON(localStorage.getItem('leio:prefs')));
function savePrefs() { localStorage.setItem('leio:prefs', JSON.stringify(prefs)); }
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
  u.rate = prefs.rate;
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
  if (!synth) { toast(t('noVoice')); return; }
  if (!currentVoice() && voices.length) toast(t('noVoice'));
  S.playing = true; updatePlayBtn(); S.userScrollAt = 0;
  startSpeaking(); requestWake();
}
function pause() {
  S.playing = false; S.gen++; S.q = []; S.tail = null; setRepeating(false);
  if (synth) synth.cancel();
  updatePlayBtn(); releaseWake(); savePos();
  if (S.curSpan) S.curSpan.textContent = segs(S.b)[S.s];
}
function jump(b, s, { scroll = true } = {}) {
  S.b = Math.max(0, Math.min(b, S.blocks.length - 1));
  S.s = Math.max(0, Math.min(s, segs(S.b).length - 1));
  if (scroll) S.userScrollAt = 0;
  if (S.playing) startSpeaking(); else highlight();
  savePosSoon();
}
function restartIfPlaying() { if (S.playing) startSpeaking(); }

// ---------- Repetir a frase devagar (treino de pronúncia) ----------
// Fala a frase atual uma vez, na velocidade lenta escolhida. Se estava tocando,
// depois segue o livro na velocidade normal a partir da frase seguinte.
// Tocar de novo durante a repetição recomeça a frase do início.
// O motor de voz fica em speakOnce(): quando houver outro motor (ex.: vozes Piper),
// basta ele oferecer a mesma função para o botão funcionar com ele também.
function setRepeating(on) {
  S.repeating = on;
  $('#slowBtn')?.classList.toggle('on', on);
}
function speakOnce({ text, lang, rate, g, onWord }) {
  return new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(prepareForSpeech(text));
    const v = currentVoice(lang);
    if (v) u.voice = v;
    u.lang = v?.lang || lang;
    u.rate = rate;
    u.pitch = 1;
    u.onboundary = (e) => { if (g === S.gen && e.name !== 'sentence') onWord?.(e.charIndex, e.charLength); };
    u.onend = () => resolve(true);
    u.onerror = (e) => resolve(e.error === 'interrupted' || e.error === 'canceled' ? null : false);
    synth.speak(u);
  });
}
function repeatSlow() {
  if (!S.blocks.length) return;
  if (!synth) { toast(t('noVoice')); return; }
  let p = { b: S.b, s: S.s };
  if (!speakable(segs(p.b)[p.s])) { const n = nextPos(p); if (n) p = n; }
  const wasPlaying = S.playing;
  const g = ++S.gen;
  S.q = []; S.tail = null;
  S.b = p.b; S.s = p.s;
  setRepeating(true);
  highlight();
  const go = async () => {
    if (g !== S.gen) return;
    const raw = segs(p.b)[p.s];
    const ok = await speakOnce({ text: raw.trim(), lang: bookLang(), rate: prefs.slow, g, onWord: (ci, len) => { if (S.b === p.b && S.s === p.s) markWord(ci, len); } });
    if (g !== S.gen) return; // outro comando assumiu
    setRepeating(false);
    if (S.curSpan) S.curSpan.textContent = segs(S.b)[S.s];
    if (ok === false) toast(t('speechError'));
    if (wasPlaying && S.playing) {
      const n = nextPos(p);
      if (n) { S.b = n.b; S.s = n.s; startSpeaking(); } else pause();
    }
  };
  if (synth.speaking || synth.pending) { synth.cancel(); setTimeout(go, 90); } else go();
}

// Mantém a tela acesa enquanto lê (o iPhone pausa a voz com a tela bloqueada).
async function requestWake() { try { if ('wakeLock' in navigator && !S.wake) { S.wake = await navigator.wakeLock.request('screen'); S.wake.addEventListener('release', () => { S.wake = null; }); } } catch { S.wake = null; } }
function releaseWake() { try { S.wake?.release(); } catch {} S.wake = null; }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { savePos(); return; }
  if (S.playing) { requestWake(); setTimeout(() => { if (S.playing && !synth.speaking) startSpeaking(); }, 400); }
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
      if (found !== meta.lang) { meta.lang = found; toast(langToast(found)); }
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
    body.append(p, del);
  });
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
    if (type === 'pdf') book = await parsePdf(new Uint8Array(await file.arrayBuffer()), pdfjsLib, file.name, onProgress);
    else if (type === 'epub') book = await parseEpub(await file.arrayBuffer(), window.JSZip, DOMParser, file.name, onProgress);
    else book = parseTxt(await file.text(), file.name);
    if (!book.blocks.length) throw Object.assign(new Error('noText'), { code: 'noText' });
    const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
    let cover = null;
    if (book.cover) cover = await shrinkCover(new Blob([book.cover.data], { type: book.cover.type }));
    const meta = { id, title: book.title, author: book.author || '', lang: book.lang, langChecked: true, type, addedAt: Date.now(), lastOpened: 0, pct: 0, pos: { b: 0, s: 0, at: 0 }, cover, size: file.size, blocks: book.blocks.length };
    await db.saveBook(meta, { id, blocks: book.blocks, toc: book.toc });
    toast(`${book.title}: ${langToast(book.lang)}`);
    navigator.storage?.persist?.();
  } catch (err) {
    console.error(err);
    toast(err.code === 'noText' ? t('noText') : `${t('importError')} (${file.name})`);
  } finally { busy(false); }
}
// "Idioma reconhecido: English (US) · voz Samantha"
function langToast(lang) {
  const v = currentVoice(lang);
  return `${pt('detected')}: ${langName(lang)} · ${v ? `${pt('voiceWord')} ${v.name}` : pt('noVoiceLang')}`;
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
function closeSheet() { $('#sheet').hidden = true; $('#sheetBody').replaceChildren(); }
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

function fillVoiceSelect() {
  const sel = $('#voiceSel');
  if (!sel) return;
  const lang = sel.dataset.lang;
  const list = voicesFor(lang);
  const cur = currentVoice(lang);
  sel.replaceChildren();
  if (!list.length) { sel.append(new Option(t('noVoice'), '')); sel.disabled = true; }
  else {
    sel.disabled = false;
    for (const v of list) {
      const q = qualityLabel(v);
      sel.append(new Option(`${v.name}${q ? ' · ' + q : ''} (${v.lang.replace('_', '-')})`, v.voiceURI, false, v === cur));
    }
  }
  const c = $('#voiceCount');
  if (c) c.textContent = `${list.filter(v => vlang(v) === lang.toLowerCase()).length} ${t('voicesCount')} (${lang})`;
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
    vs.onchange = () => { prefs.voices[vs.dataset.lang] = vs.value; savePrefs(); restartIfPlaying(); };
    const row = document.createElement('div'); row.className = 'row-between'; row.style.marginTop = '8px';
    const count = document.createElement('small'); count.id = 'voiceCount'; count.style.color = 'var(--muted)';
    const sample = document.createElement('button'); sample.className = 'btn ghost'; sample.textContent = t('sample');
    sample.onclick = () => {
      const lang = vs.dataset.lang;
      if (S.playing) pause();
      synth.cancel();
      const u = new SpeechSynthesisUtterance(SAMPLES[lang]);
      const v = currentVoice(lang); if (v) u.voice = v; u.lang = v?.lang || lang; u.rate = prefs.rate;
      synth.speak(u);
    };
    row.append(count, sample);
    voiceWrap.append(vs, row);
    body.append(field(t('voice'), voiceWrap));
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
  const range = document.createElement('input'); range.type = 'range'; range.min = 0.5; range.max = 2; range.step = 0.05; range.value = prefs.rate;
  const setFill = () => range.style.setProperty('--fill', ((range.value - 0.5) / 1.5 * 100) + '%');
  setFill();
  const apply = (v) => { prefs.rate = Math.round(v * 100) / 100; savePrefs(); big.textContent = fmtRate(prefs.rate); updateSpeedBtn(); if (S.blocks.length) updateProgress(); };
  range.oninput = () => { setFill(); apply(+range.value); };
  range.onchange = () => restartIfPlaying();
  const presets = segButtons(RATES.map(r => [r, fmtRate(r)]), prefs.rate, (v) => { range.value = v; setFill(); apply(v); restartIfPlaying(); });
  presets.style.marginTop = '8px';
  wrap.append(big, range, presets);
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
function busy(on, text, frac) {
  $('#busy').hidden = !on;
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
window.__leio = { S, prefs, voicesFor, importFile, openBook, play, pause, jump, splitSentences, repeatSlow };
