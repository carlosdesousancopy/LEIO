// Reconhece o idioma de um livro pelo próprio texto (pt-BR, es-ES, en-US, fr-FR, it-IT).
// Usa palavras muito comuns de cada língua e algumas letras típicas (ã, ñ, œ…).
// Funciona sem internet e não depende do que o arquivo diz sobre si mesmo.

export const SUPPORTED = { pt: 'pt-BR', es: 'es-ES', en: 'en-US', fr: 'fr-FR', it: 'it-IT' };

export function normLang(code) {
  if (!code) return null;
  const base = String(code).trim().toLowerCase().slice(0, 2);
  return SUPPORTED[base] || null;
}

// Palavras frequentes que quase só aparecem numa das cinco línguas.
const STOP = {
  'pt-BR': 'não uma você vocês do da dos das um uns umas são também isso isto ele ela eles elas mais foi ao aos pelo pela pelos pelas então já nós seu sua seus suas muito muita quando como ou mas está estão era eram tem têm há sem sobre até depois ainda num numa nem meu minha também porque coisa onde quem aquele aquela essa esse este esta fazer pode vai ser só bem tudo nada',
  'es-ES': 'el los las del y pero muy también está están son fue al por eso esto ya sí cuando como su sus yo hay usted ustedes una uno unos unas era eran tiene sin sobre hasta después todavía ni mi mis porque cosa donde quien aquel aquella esa ese este esta hacer puede va ser sólo solo bien todo nada pues entonces muy nosotros ellos ellas',
  'en-US': 'the and of to is that with for it was this you he she are not have be his her they which from had were been their there what would about will one all an or by at but so can if out up more when who them some could into than then its only also over just like my your our we him me',
  'fr-FR': 'le les et des une est pas pour dans qui au aux sur avec ce cette ces il elle ils elles nous vous sont mais plus du je ne était été avait ont fait peut tout tous comme sans leur leurs où quand aussi bien très chez donc alors ça celui être avoir lui même deux après encore moi toi',
  'it-IT': 'il che di non per sono del della dei delle degli gli è nel nella alla ma anche questo questa lui lei ho mi si come lo una uno ed era erano ha hanno sul sulla dal dalla tutto tutti molto quando dove chi perché cosa più già ancora poi ci ne essere fare può io tu noi voi loro solo bene così',
};
// Uma palavra que aparece em mais de uma lista não ajuda a decidir, então sai de todas.
const COUNT = new Map();
for (const v of Object.values(STOP)) for (const w of new Set(v.split(' '))) COUNT.set(w, (COUNT.get(w) || 0) + 1);
const STOPSETS = Object.fromEntries(Object.entries(STOP).map(([k, v]) => [k, new Set(v.split(' ').filter(w => COUNT.get(w) === 1))]));

// Letras que pesam a favor de uma língua (pontos por ocorrência).
const MARKS = [
  [/[ãõ]/g, 'pt-BR', 3],
  [/ç[ãõa-z]/g, 'pt-BR', 0.5],
  [/[ñ¿¡]/g, 'es-ES', 3],
  [/[œûîëïù]/g, 'fr-FR', 2],
  [/ç[aou]/g, 'fr-FR', 0.5],
  [/[èì]/g, 'it-IT', 0.6],
  [/[èàù]/g, 'fr-FR', 0.4],
];

// Pega trechos espalhados pelo livro (o começo costuma ter ficha técnica em outra língua).
export function sampleText(blocks, max = 24000) {
  if (!blocks?.length) return '';
  const n = blocks.length;
  const start = n > 40 ? Math.floor(n * 0.05) : 0;
  const picks = Math.min(400, n - start);
  const step = (n - start) / picks;
  let out = '';
  for (let k = 0; k < picks && out.length < max; k++) out += ' ' + blocks[start + Math.floor(k * step)].x;
  return out;
}

// Devolve { lang, conf, hits }: conf vai de 0 a 1 (quanto o melhor ganha do segundo).
export function scoreLang(text) {
  const lower = String(text || '').toLowerCase();
  const words = (lower.match(/\p{L}+/gu) || []).slice(0, 6000);
  const score = Object.fromEntries(Object.keys(STOPSETS).map(k => [k, 0]));
  for (const w of words) for (const [lang, set] of Object.entries(STOPSETS)) if (set.has(w)) score[lang]++;
  const hits = Object.values(score).reduce((a, b) => a + b, 0);
  const sample = lower.slice(0, 40000);
  for (const [re, lang, pts] of MARKS) score[lang] += (sample.match(re)?.length || 0) * pts;
  const ranked = Object.entries(score).sort((a, b) => b[1] - a[1]);
  const [best, s1] = ranked[0];
  const s2 = ranked[1][1];
  const conf = s1 > 0 ? (s1 - s2) / s1 : 0;
  return { lang: s1 > 0 ? best : null, conf, hits, words: words.length };
}

export function detectLang(text, fallback = 'pt-BR') {
  const r = scoreLang(text);
  return r.words >= 5 && r.lang ? r.lang : fallback;
}

// Escolhe o idioma do livro: o texto manda quando é claro; senão vale o que o arquivo declara.
export function pickBookLang(declared, blocks, fallback = 'pt-BR') {
  const meta = normLang(declared);
  const r = scoreLang(sampleText(blocks));
  const clear = r.lang && r.hits >= 25 && r.conf >= 0.35;
  if (clear) return r.lang;
  if (meta) return meta;
  return r.lang && r.words >= 5 ? r.lang : fallback;
}
