// Motor das vozes naturais (Piper), rodando fora da tela principal.
// Transforma frases em áudio no próprio aparelho, sem internet depois do download.
/* global ort, createPiperPhonemize */
const BASE = new URL('./', self.location.href).href;
const VOICE_CACHE = 'leio-voices-v1';

importScripts(BASE + 'vendor/piper/piper_phonemize.js', BASE + 'vendor/ort/ort.wasm.min.js');
ort.env.wasm.wasmPaths = BASE + 'vendor/ort/';
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;

let phon = null; // módulo do espeak (criado uma vez)
let phonOut = [];
let phonErr = [];
let session = null;
let config = null;
let loadedKey = null;

async function fetchBuf(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
  return r.arrayBuffer();
}

async function getPhonemizer() {
  if (phon) return phon;
  const [wasmBinary, data] = await Promise.all([
    fetchBuf(BASE + 'vendor/piper/piper_phonemize.wasm'),
    fetchBuf(BASE + 'vendor/piper/piper_phonemize.data'),
  ]);
  phon = await createPiperPhonemize({
    noInitialRun: true,
    wasmBinary,
    getPreloadedPackage: () => data,
    locateFile: (u) => BASE + 'vendor/piper/' + u,
    print: (s) => phonOut.push(s),
    printErr: (s) => phonErr.push(s),
  });
  return phon;
}

function phonemize(texts, voice) {
  phonOut = []; phonErr = [];
  phon.callMain(['-l', voice, '--input', JSON.stringify(texts.map((text) => ({ text }))), '--espeak_data', '/espeak-ng-data']);
  return phonOut.map((line) => JSON.parse(line).phoneme_ids);
}

// Baixa (ou pega do aparelho) um arquivo de voz, avisando o progresso.
// Teste leve: o arquivo vai direto para o aparelho em pedaços, sem montar uma cópia inteira na memória.
async function cachedFile(url, onProgress) {
  const cache = await caches.open(VOICE_CACHE);
  const hit = await cache.match(url);
  if (hit) return hit;
  const res = await fetch(url, { mode: 'cors' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const total = +(res.headers.get('Content-Length') || 0);
  let got = 0, last = 0;
  const count = new TransformStream({
    transform(chunk, ctl) {
      got += chunk.length;
      if (onProgress && Date.now() - last > 200) { last = Date.now(); onProgress(got, total); }
      ctl.enqueue(chunk);
    },
  });
  const headers = { 'Content-Type': 'application/octet-stream' };
  if (total) headers['Content-Length'] = String(total);
  await cache.put(url, new Response(res.body.pipeThrough(count), { headers }));
  return cache.match(url);
}

async function loadVoice(v, id) {
  if (loadedKey === v.key && session) return;
  const progress = (got, total) => self.postMessage({ type: 'progress', id, got, total });
  const cfgRes = await cachedFile(v.json);
  config = await cfgRes.json();
  // solta a voz anterior antes de ler a nova, para não ter as duas na memória ao mesmo tempo
  if (session) { try { await session.release(); } catch {} session = null; loadedKey = null; }
  await getPhonemizer();
  let buf = new Uint8Array(await (await cachedFile(v.onnx, progress)).arrayBuffer());
  // opções que gastam menos memória (um pouco mais lento para gerar, o que não se nota na leitura)
  session = await ort.InferenceSession.create(buf, {
    executionProviders: ['wasm'], graphOptimizationLevel: 'basic', enableCpuMemArena: false, enableMemPattern: false,
  });
  buf = null;
  loadedKey = v.key;
}

async function synth(items, speaker) {
  const ids = phonemize(items, config.espeak.voice);
  const inf = config.inference || {};
  const multi = config.num_speakers > 1;
  const out = [];
  for (const p of ids) {
    if (!p || p.length < 3) { out.push(new Float32Array(0)); continue; }
    const feeds = {
      input: new ort.Tensor('int64', BigInt64Array.from(p.map(BigInt)), [1, p.length]),
      input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(p.length)]), [1]),
      scales: new ort.Tensor('float32', Float32Array.from([inf.noise_scale ?? 0.667, inf.length_scale ?? 1, inf.noise_w ?? 0.8]), [3]),
    };
    if (multi) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([BigInt(speaker || 0)]), [1]);
    const r = await session.run(feeds);
    out.push(new Float32Array(r.output.data));
  }
  return out;
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'download') {
      await cachedFile(m.voice.json);
      await cachedFile(m.voice.onnx, (got, total) => self.postMessage({ type: 'progress', id: m.id, got, total }));
      await getPhonemizer(); // deixa o motor guardado também
      self.postMessage({ type: 'ok', id: m.id });
    } else if (m.type === 'load') {
      await loadVoice(m.voice, m.id);
      self.postMessage({ type: 'ok', id: m.id, sampleRate: config.audio.sample_rate });
    } else if (m.type === 'synth') {
      await loadVoice(m.voice, m.id);
      const pcms = await synth(m.texts, m.speaker);
      self.postMessage({ type: 'audio', id: m.id, pcms, sampleRate: config.audio.sample_rate }, pcms.map((p) => p.buffer));
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, message: String(err && err.message || err) });
  }
};
