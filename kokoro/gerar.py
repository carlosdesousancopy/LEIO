"""Leio: transforma um livro (enviado pelo app) em MP3 com a voz Kokoro.

O app manda kokoro/fila/<id>.json com as frases já cortadas exatamente como ele mostra na tela:
  {"v": 1, "lang": "pt-BR" | "en-US", "blocks": [{"h": 0|1, "s": ["frase", ...]}, ...]}
Saída em kokoro/livros/<id>/: p001.mp3, p002.mp3 ... e meta.json com o tempo de cada frase,
para o app destacar a frase que está sendo lida e voltar ao ponto certo.

Uso:
  gerar.py plan  <fila_dir> <plano.json>          # divide cada livro em partes e em lotes paralelos
  gerar.py gen   <fila_dir> <plano.json> <lote> <saida_dir>
  gerar.py fim   <fila_dir> <plano.json> <partes_dir> <livros_dir>
"""
import glob, json, math, os, re, subprocess, sys, tempfile, time

VOICES = {'en-US': ('af_heart', 'en-us'), 'pt-BR': ('pf_dora', 'pt-br')}
PART_CHARS = 12000          # ~14 min de áudio por arquivo
SHARD_PARTS = 8             # partes por lote (~2 h de áudio, ~30 min de máquina)
MAX_SHARDS = 20
SR = 24000
SPEAK = re.compile(r'[^\W_]', re.U)


def load_job(path):
    job = json.load(open(path, encoding='utf-8'))
    if job.get('lang') not in VOICES:
        raise SystemExit(f'idioma sem voz Kokoro: {job.get("lang")}')
    return job


def items(job):
    for b, bl in enumerate(job['blocks']):
        for s, txt in enumerate(bl['s']):
            if SPEAK.search(txt or ''):
                yield b, s, txt.strip()


def split_parts(job):
    parts, cur, chars, last_b = [], [], 0, None
    for b, s, txt in items(job):
        if cur and (chars >= PART_CHARS or (chars >= PART_CHARS * 0.8 and b != last_b)):
            parts.append(cur); cur, chars = [], 0
        cur.append([b, s]); chars += len(txt); last_b = b
    if cur:
        parts.append(cur)
    return parts


def plan(fila, out):
    books, shards = {}, []
    for f in sorted(glob.glob(os.path.join(fila, '*.json'))):
        bid = os.path.splitext(os.path.basename(f))[0]
        if not re.fullmatch(r'[A-Za-z0-9-]{8,64}', bid):
            print('ignorado (nome inválido):', f); continue
        job = load_job(f)
        parts = split_parts(job)
        books[bid] = {'lang': job['lang'], 'parts': parts}
        per = max(SHARD_PARTS, math.ceil(len(parts) / MAX_SHARDS))
        for i in range(0, len(parts), per):
            shards.append({'book': bid, 'from': i, 'to': min(i + per, len(parts))})
    json.dump({'books': books, 'shards': shards}, open(out, 'w'))
    print(json.dumps({'livros': {k: len(v['parts']) for k, v in books.items()}, 'lotes': len(shards)}))
    # matriz para o GitHub Actions
    gh = os.environ.get('GITHUB_OUTPUT')
    if gh:
        with open(gh, 'a') as o:
            o.write('matrix=' + json.dumps({'lote': list(range(len(shards)))}) + '\n')
            o.write('tem=' + ('1' if shards else '0') + '\n')


def trim(s):
    import numpy as np
    idx = np.where(np.abs(s) > 0.01)[0]
    if not len(idx):
        return s[:0]
    return s[max(0, idx[0] - int(0.03 * SR)): min(len(s), idx[-1] + int(0.08 * SR))]


def gen(fila, planf, lote, outdir, model_dir=None):
    import numpy as np, soundfile as sf
    from kokoro_onnx import Kokoro
    model_dir = model_dir or os.environ.get('KOKORO_DIR', os.path.expanduser('~/kokoro'))
    K = Kokoro(os.path.join(model_dir, 'kokoro-v1.0.onnx'), os.path.join(model_dir, 'voices-v1.0.bin'))
    P = json.load(open(planf))
    sh = P['shards'][int(lote)]
    bid = sh['book']
    book = P['books'][bid]
    job = load_job(os.path.join(fila, bid + '.json'))
    voice, lang = VOICES[book['lang']]
    blocks = job['blocks']
    os.makedirs(outdir, exist_ok=True)
    t_start = time.time()
    for k in range(sh['from'], sh['to']):
        pos = book['parts'][k]
        chunks, marks, t = [], [], 0.0
        lead = 0.25
        chunks.append(np.zeros(int(lead * SR), np.float32)); t += lead
        for i, (b, s) in enumerate(pos):
            txt = blocks[b]['s'][s].strip()
            try:
                a, sr = K.create(txt, voice=voice, speed=1.0, lang=lang)
                a = trim(np.asarray(a, np.float32))
            except Exception as e:  # uma frase estranha não derruba o livro
                print('frase pulada', b, s, repr(e)[:120]); a = np.zeros(0, np.float32)
            d = len(a) / SR
            marks.append([b, s, round(t, 2), round(t + d, 2)])
            chunks.append(a); t += d
            nb = pos[i + 1][0] if i + 1 < len(pos) else -1
            gap = (0.7 if blocks[b].get('h') else 0.45) if nb != b else 0.12
            chunks.append(np.zeros(int(gap * SR), np.float32)); t += gap
        name = f'p{k + 1:03d}'
        bdir = os.path.join(outdir, bid)
        os.makedirs(bdir, exist_ok=True)
        with tempfile.NamedTemporaryFile(suffix='.wav') as w:
            sf.write(w.name, np.concatenate(chunks), SR)
            subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-i', w.name, '-ac', '1', '-ar', '24000',
                            '-codec:a', 'libmp3lame', '-b:a', '48k', os.path.join(bdir, name + '.mp3')], check=True)
        json.dump({'k': k, 'dur': round(t, 2), 'marks': marks}, open(os.path.join(bdir, name + '.json'), 'w'))
        print(bid[:8], name, f'{t / 60:.1f} min de áudio', f'{time.time() - t_start:.0f}s', flush=True)


def fim(fila, planf, partes, livros):
    P = json.load(open(planf))
    for bid, book in P['books'].items():
        voice, _ = VOICES[book['lang']]
        out = os.path.join(livros, bid)
        os.makedirs(out, exist_ok=True)
        parts = []
        for k in range(len(book['parts'])):
            name = f'p{k + 1:03d}'
            src = glob.glob(os.path.join(partes, '**', bid, name + '.json'), recursive=True)
            if not src:
                raise SystemExit(f'faltou a parte {name} de {bid}')
            m = json.load(open(src[0]))
            os.replace(src[0][:-5] + '.mp3', os.path.join(out, name + '.mp3'))
            parts.append({'f': name + '.mp3', 'dur': m['dur'], 'marks': m['marks']})
        meta = {'v': 1, 'lang': book['lang'], 'voice': voice, 'parts': parts,
                'dur': round(sum(p['dur'] for p in parts), 1), 'at': int(time.time())}
        json.dump(meta, open(os.path.join(out, 'meta.json'), 'w'), separators=(',', ':'))
        print(bid, len(parts), 'partes', round(meta['dur'] / 60), 'min')


if __name__ == '__main__':
    cmd, *a = sys.argv[1:]
    {'plan': plan, 'gen': gen, 'fim': fim}[cmd](*a)
