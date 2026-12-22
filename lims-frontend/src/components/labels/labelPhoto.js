// components/labels/labelPhoto.js
// Photo of a manufacturer's label -> fields to check. Loads the reader on first use.

const MAX_SIDE = 2600;
const TIMEOUT_MS = 180000;

export const MAKERS = {
  merck: 'Merck', sigma: 'Sigma-Aldrich', vwr: 'VWR', macklin: 'Macklin', thermo: 'Thermo Fisher',
  alfa: 'Alfa Aesar', acros: 'Acros Organics', tci: 'TCI', honeywell: 'Honeywell', carlroth: 'Carl Roth',
  panreac: 'PanReac AppliChem', cdh: 'CDH',
};

/** 2027-05 is printed as "use by May 2027": the last day of that month */
export const fullDate = (v) => {
  const m = /^(\d{4})-(\d{2})$/.exec(v || '');
  if (!m) return v || '';
  return `${v}-${String(new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate()).padStart(2, '0')}`;
};

const toCanvas = async (file) => {
  const url = URL.createObjectURL(file);
  try {
    // <img> applies the EXIF rotation in every browser
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0, c.width, c.height);
    return c;
  } catch (_) {
    throw new Error('This file is not a photo the browser can open');
  } finally {
    URL.revokeObjectURL(url);
  }
};

/** The page as it was read: a sideways photo turned counter-clockwise by `deg` */
const turned = (src, deg) => {
  if (!deg) return src;
  const c = document.createElement('canvas');
  c.width = deg === 180 ? src.width : src.height;
  c.height = deg === 180 ? src.height : src.width;
  const g = c.getContext('2d');
  g.translate(c.width / 2, c.height / 2);
  g.rotate((-deg * Math.PI) / 180);
  g.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
};

/** The piece of the photo a value was read from, as a data URL */
const cropUrl = (src, line) => {
  const box = line && (line.uprightBox || line.box);
  if (!box) return null;
  const xs = box.map(p => p[0]);
  const ys = box.map(p => p[1]);
  const x = Math.max(0, Math.min(...xs) - 6);
  const y = Math.max(0, Math.min(...ys) - 6);
  const w = Math.min(src.width, Math.max(...xs) + 6) - x;
  const h = Math.min(src.height, Math.max(...ys) + 6) - y;
  if (w < 2 || h < 2) return null;
  const k = 72 / h;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k));
  c.height = 72;
  c.getContext('2d').drawImage(src, x, y, w, h, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.85);
};

export const createLabelReader = () => {
  let worker = null;
  let pending = null;
  let seq = 0;

  const fail = (message) => { const p = pending; pending = null; if (p) { clearTimeout(p.timer); p.reject(new Error(message)); } };
  const close = () => {
    if (worker) worker.terminate();
    worker = null;
    fail('Cancelled');
  };

  const run = (image, onStage) => new Promise((resolve, reject) => {
    if (!worker) {
      worker = new Worker(new URL('./labelReader.worker.js', import.meta.url));
      worker.onmessage = ({ data }) => {
        if (!pending || data.id !== pending.id) return;
        if (data.stage) { pending.onStage(data.stage); return; }
        const p = pending;
        pending = null;
        clearTimeout(p.timer);
        if (data.error) p.reject(new Error(data.error)); else p.resolve(data.result);
      };
      worker.onerror = () => { fail('This browser could not start the label reader'); worker = null; };
    }
    seq += 1;
    pending = { id: seq, resolve, reject, onStage, timer: setTimeout(() => { fail('Reading took too long. Type the data instead.'); close(); }, TIMEOUT_MS) };
    worker.postMessage({ id: seq, image }, [image.data.buffer]);
  });

  /** -> { maker, fields: { article, batch, cas, name, expiry, pcode } }, each { value, sure, crop } or null */
  const read = async (file, onStage = () => {}) => {
    const canvas = await toCanvas(file);
    const image = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const { fields: f, lines, rotation } = await run({ data: image.data, width: image.width, height: image.height }, onStage);
    const src = turned(canvas, rotation);
    const pick = (x, value = x && x.value) => (x && value
      ? { value, sure: x.confidence === 'high', crop: cropUrl(src, lines[x.line]) } : null);
    return {
      maker: (f.brand && f.brand.value) || '',
      fields: {
        article: pick(f.article),
        batch: pick(f.batch),
        cas: pick(f.cas),
        name: pick(f.names && f.names[0]),
        expiry: f.expiry ? pick(f.expiry, fullDate(f.expiry.value)) : null,
        pcode: pick(f.pcode),
      },
    };
  };

  return { read, close };
};
