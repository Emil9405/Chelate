import { extractLabelFields } from './fields.js';

export { LabelOCR, MODEL_FILES } from './ocr.js';
export { extractLabelFields, casCheckOk, parseDate, similarity } from './fields.js';
export { matchCatalog, nameMatch, catalogNumber } from './match.js';

const KEYS = ['article', 'batch', 'cas', 'expiry'];
const found = (fields) => KEYS.filter((k) => fields[k]?.value).length;

/**
 * One call for the common case: OCR an image and extract label fields.
 * If the article or the batch is not found, the photo is read once more with a finer
 * detector (opt.retryLimit, default 1280; 0 = never) and the fuller result wins.
 * Finer is not better in general, so it is a second try and not the default.
 * @returns {Promise<{fields, lines, rotation, retried, timings}>}
 */
export async function readLabel(ocr, image, opt = {}) {
  const { retryLimit = 1280, ...ocrOpt } = opt;
  const read = async (o) => {
    const r = await ocr.recognize(image, o);
    return { fields: extractLabelFields(r.lines), ...r };
  };
  const first = await read(ocrOpt);
  const missing = !first.fields.article || first.fields.article.confidence === 'low' || !first.fields.batch;
  const base = ocrOpt.detLimit ?? ocr.opt?.detLimit ?? 960;
  if (!missing || !first.lines.length || !(retryLimit > base)) return { ...first, retried: false };
  const second = await read({ ...ocrOpt, detLimit: retryLimit });
  const best = found(second.fields) > found(first.fields) ? second : first;
  return { ...best, retried: true, timings: { ...best.timings, total: first.timings.total + second.timings.total } };
}
