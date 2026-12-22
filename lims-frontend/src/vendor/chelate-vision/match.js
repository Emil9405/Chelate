// Match extracted label fields against the host app's catalog (e.g. Chelate reagents).
//
// catalog: [{ id, name, synonyms?: string[], cas?: string, articles?: string[] }]
// returns: [{ id, score (0..1), reasons: string[], conflicts: string[], ambiguous, entry }] best first.
//
// Article and CAS are exact keys; names are fuzzy and only ever a suggestion:
// - names whose locants, isomer prefix, oxidation state, hydrate or key word parts
//   contradict each other never match (1,2- vs 1,4-dichlorobenzene, sulfite vs sulfate);
// - an entry whose CAS differs from a valid CAS on the label is pushed down and flagged;
// - `ambiguous` marks a name-only match with an equally plausible neighbour.
import { similarity, casCheckOk } from './fields.js';

const normArt = (s) => (s || '').toUpperCase().replace(/[\s.,\-/]/g, '');
const CONFUSE = { O: '0', D: '0', Q: '0', I: '1', L: '1', Z: '2', S: '5', B: '8', G: '6', T: '7' };
const loose = (s) => normArt(s).replace(/[ODQILZSBGT]/g, (c) => CONFUSE[c]);

// Catalog number without the pack: 1.00014.2500 -> 100014, 244023-100G -> 244023, 24608.321 -> 24608
export function catalogNumber(article) {
  const s = (article || '').toUpperCase().replace(/\s+/g, '');
  const m = /^(\d[.,]\d{5})[.,]\d{4}$/.exec(s)
    || /^([A-Z]{0,3}\d{3,7})-(?:\d+X)?\d+(?:[.,]\d+)?(?:MG|G|KG|ML|L|UL|ΜL|µL|MCG|EA)(?:-[A-Z0-9]{1,3})?$/.exec(s)
    || /^(\d{5})[.,]\d{3}$/.exec(s)
    || /^([A-Z]?\d{5})\.[A-Z0-9]{2}$/.exec(s);
  return m ? normArt(m[1]) : null;
}

function oneEdit(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++d > 1) return false;
  return d === 1;
}

// ---------------------------------------------------------------- names

const GREEK = { 'α': 'alpha', 'β': 'beta', 'γ': 'gamma', 'δ': 'delta' };
const normName = (s) => (s || '').normalize('NFKC').toLowerCase()
  .replace(/[αβγδ]/g, (c) => GREEK[c])
  .replace(/[‐‑–—]/g, '-')
  .replace(/sulph/g, 'sulf')
  .replace(/\s+/g, ' ').trim();

const PREFIX = { ortho: 'o', meta: 'm', para: 'p' };
const RE_PREFIX = /(?:^|[\s(,\-])(ortho|meta|para|sec|tert|iso|cis|trans|alpha|beta|gamma|delta|dl|[ompndlrsez])-/g;
const RE_HYDRATE = /(anhydrous|(?:hemi|mono|di|tri|tetra|penta|hexa|hepta|octa|nona|deca|dodeca)\s?hydrate)/;
// Word parts that make two similar-looking names different substances.
const RE_PART = /perchlor|hypochlor|chlor|brom|iod|fluor|meth|eth|prop|but|pent|hex|hept|oct|sulf|phosph|phosp|nitr|sodium|potassium|calcium|cadmium|(?:ate|ite|ide|ane|ene|yne|ol|al|one|ic|ous)(?![a-z])/g;

const RE_OX = /\(([0ivx1l|!]{1,4})\)/i;
const POSITION = { 2: 'o', 3: 'm', 4: 'p', '1,2': 'o', '1,3': 'm', '1,4': 'p' };

function signature(name) {
  const ox = RE_OX.exec(name);
  return {
    // "1,2-", "2,4,6-", "N,N-" style locants in order of appearance
    locants: [...name.matchAll(/(?<![a-z0-9.])(\d{1,2}(?:\s?,\s?\d{1,2})*)'?-(?=[a-z([])/g)].map((m) => m[1].replace(/\s/g, '')).join(';'),
    prefix: [...name.matchAll(RE_PREFIX)].map((m) => PREFIX[m[1]] || m[1]).join(';'),
    ox: ox ? ox[1].replace(/[1l|!]/g, 'i') : '',
    // l, 1 and | are what OCR makes of I, and it often drops one: "(III)" -> "(11)"
    oxSure: ox ? !/[1l|!]/.test(ox[1]) : true,
    hydrate: (RE_HYDRATE.exec(name)?.[1] || '').replace(/\s/g, ''),
    percent: /(\d{1,3}(?:[.,]\d+)?(?:\s?-\s?\d{1,3})?)\s?%/.exec(name)?.[1].replace(/\s/g, '').replace(',', '.') || '',
    parts: name.match(RE_PART) || [],
  };
}

// -> 'conflict' (different substances), 'partial' (one side is less specific), 'same'
function compareSignatures(a, b) {
  let partial = false;
  // "o-Chlorophenol" / "4-Chlorophenol": compare the two notations with each other
  for (const [p, q] of [[a, b], [b, a]]) {
    if (/^[omp]$/.test(p.prefix) && !p.locants && !q.prefix && POSITION[q.locants] && POSITION[q.locants] !== p.prefix) return 'conflict';
  }
  for (const k of ['locants', 'prefix', 'hydrate']) {
    if (a[k] === b[k]) continue;
    if (a[k] && b[k]) return 'conflict';
    partial = true;
  }
  if (a.ox !== b.ox) {
    if (a.ox && b.ox && a.oxSure && b.oxSure) return 'conflict';
    partial = true;
  }
  if (a.percent !== b.percent) partial = true;
  if (a.parts.length === b.parts.length && a.parts.some((p, i) => p !== b.parts[i])) return 'conflict';
  return partial ? 'partial' : 'same';
}

/** Name similarity 0..1 that knows which small differences matter in chemistry. */
export function nameMatch(label, entry) {
  const n = normName(label), l = normName(entry);
  if (!n || !l) return 0;
  const cmp = compareSignatures(signature(n), signature(l));
  if (cmp === 'conflict') return 0;
  // the oxidation state is judged by its signature: OCR writes (III) as (lll), (ill) or (11)
  const bare = (t) => t.replace(RE_OX, ' ');
  let s = similarity(bare(n), bare(l));
  if (s === 1 && cmp === 'same') return 1;
  // label text cut off at the edge: "Ammonia sol" vs "Ammonia solution 25%"
  const nl = n.replace(/[^a-z]/g, ''), ll = l.replace(/[^a-z]/g, '');
  if (nl.length >= 6 && (ll.startsWith(nl) || (nl.length >= 8 && ll.startsWith(nl.slice(0, -1))))) s = Math.max(s, 0.85);
  return Math.min(s, 0.9);
}

// ---------------------------------------------------------------- catalog

export function matchCatalog(fields, catalog, { limit = 5 } = {}) {
  const article = fields?.article?.value || null;
  const art = article ? normArt(article) : null;
  const artLoose = art ? loose(art) : null;
  const artCat = article ? catalogNumber(article) : null;
  const cas = fields?.cas?.value || null;
  const names = (fields?.names || []).map((n) => n.value).filter(Boolean);
  const out = [];
  for (const e of catalog || []) {
    const reasons = [], conflicts = [];
    let score = 0;
    const arts = (e.articles || []).map(normArt);
    if (art && arts.includes(art)) { score = 1; reasons.push('article'); }
    else if (artCat && (e.articles || []).some((a) => catalogNumber(a) === artCat)) { score = 0.95; reasons.push('article~pack'); }
    else if (art && arts.some((a) => loose(a) === artLoose)) { score = 0.85; reasons.push('article~ocr'); }
    else if (art && arts.some((a) => oneEdit(a, art))) { score = 0.6; reasons.push('article~1'); }
    const strongArticle = score >= 0.95;
    if (cas && e.cas) {
      if (e.cas === cas) { score = Math.max(score, 0.9); reasons.push('cas'); }
      else if (casCheckOk(e.cas)) conflicts.push('cas');
    }
    let best = 0;
    for (const n of names) for (const l of [e.name, ...(e.synonyms || [])]) best = Math.max(best, nameMatch(n, l));
    if (best >= 0.75) { score = Math.max(score, 0.7 * best); reasons.push(`name ${best.toFixed(2)}`); }
    // agreement bonus: two independent keys pointing to the same entry
    if (reasons.length >= 2) score = Math.min(1, score + 0.1);
    if (conflicts.length) score = Math.min(score, strongArticle ? 0.8 : 0.3);
    if (score > 0) out.push({ id: e.id, score: Number(score.toFixed(3)), reasons, conflicts, ambiguous: false, entry: e });
  }
  out.sort((a, b) => b.score - a.score);
  const nameOnly = (r) => r.reasons.every((x) => x.startsWith('name'));
  for (const r of out) r.ambiguous = nameOnly(r) && out.some((o) => o !== r && Math.abs(o.score - r.score) < 0.05);
  return out.slice(0, limit);
}
