/* eslint-disable no-restricted-globals */
// components/labels/labelReader.worker.js
// Text recognition of a label photo, off the main thread: it takes seconds on a
// phone and would freeze the page. Everything runs on the device; the models and
// the runtime are served by Chelate itself, so it works without Internet access.

import * as ort from 'onnxruntime-web/wasm';
import { LabelOCR, readLabel } from '../../vendor/chelate-vision';
import det from '../../vendor/chelate-vision/models/ppocr_v3_det.onnx';
import rec from '../../vendor/chelate-vision/models/ppocr_v3_rec.onnx';
import cls from '../../vendor/chelate-vision/models/ppocr_mobile_v2_cls.onnx';
import keys from '../../vendor/chelate-vision/models/ppocr_v3_keys.txt';

// The runtime loads these two itself. The loader is a plain copy in public/ because the
// build would rewrite it; when onnxruntime-web is updated, copy
// dist/ort-wasm-simd-threaded.mjs there again under the new version.
const ORT_LOADER = new URL('/vision/ort-loader-1.22.0.mjs', self.location.origin).href;
const ORT_WASM = new URL('../../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm', import.meta.url).href;

const FILES = {
  'ppocr_v3_det.onnx': det, 'ppocr_v3_rec.onnx': rec, 'ppocr_mobile_v2_cls.onnx': cls, 'ppocr_v3_keys.txt': keys,
};

const fetchFile = async (url) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Could not load the reading model (${r.status})`);
  return r;
};

let ocrPromise = null;
const getOcr = () => {
  if (!ocrPromise) {
    // More threads need cross-origin isolation, which Chelate does not use
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = { mjs: ORT_LOADER, wasm: ORT_WASM };
    ocrPromise = LabelOCR.create({
      ort,
      load: async (f) => { const r = await fetchFile(FILES[f]); return f.endsWith('.txt') ? r.text() : r.arrayBuffer(); },
    }).catch((e) => { ocrPromise = null; throw e; });
  }
  return ocrPromise;
};

self.onmessage = async ({ data: { id, image } }) => {
  try {
    const ocr = await getOcr();
    self.postMessage({ id, stage: 'reading' });
    const { fields, lines, rotation } = await readLabel(ocr, image);
    self.postMessage({ id, result: { fields, lines, rotation } });
  } catch (e) {
    self.postMessage({ id, error: (e && e.message) || 'Could not read the photo' });
  }
};
