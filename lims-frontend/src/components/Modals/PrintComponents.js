// components/modals/PrintComponents.js - Label Printing Components

import React, { useState, useEffect } from 'react';
import Modal from '../Modal';
import Button from '../Button';
import { CheckIcon, CloseIcon, FlaskIcon } from '../Icons';
import { getExpiryStatus } from './helpers';

// Local PrinterIcon
const PrinterIcon = ({ size = 24, color = "currentColor" }) => (
  <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="6 9 6 2 18 2 18 9"></polyline>
    <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path>
    <rect x="6" y="14" width="12" height="8"></rect>
  </svg>
);

/** Escape text for insertion into HTML (element content and quoted attributes) */
const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

// ==================== STICKER (one layout for preview and print) ====================
//
// The preview used to be a React copy of the printed HTML and the two drifted
// apart: the printed name had font-size 1px, the hazard stripe was dropped by
// the browser (no print-color-adjust), pictograms beyond the 4th were cut and
// the 3rd one overflowed, and the stripe was drawn over the date and ID.
// Now one HTML string is shown in the preview (iframe) and sent to the printer.

const STICKER_W = 100;   // mm
const STICKER_H = 58;    // mm
const GHS_BOX = { w: 40, h: 27 };  // mm available for pictograms

const fmtMw = (mw) => {
  const n = Number(mw);
  return mw === null || mw === undefined || mw === '' || !Number.isFinite(n) ? '—' : String(Math.round(n * 1000) / 1000);
};

/** Pictogram size (mm) and columns so that all of them fit the box */
const ghsLayout = (n) => {
  if (n === 0) return { size: 0, cols: 0 };
  let best = { size: 0, cols: 1 };
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const size = Math.min(14, (GHS_BOX.w - (cols - 1)) / cols, (GHS_BOX.h - (rows - 1)) / rows);
    if (size > best.size) best = { size, cols };
  }
  return best;
};

/**
 * Formula font (pt) so the whole formula fits one line of the left column
 * (~47 mm on a 95 mm sheet sticker, 44 mm budgeted; Courier is 0.6 em per character,
 * 1 pt = 0.3528 mm): 17 pt down to 9 pt, cut with "…" only below that.
 */
const formulaFontPt = (formula) => {
  const len = String(formula || '').length;
  return Math.min(17, Math.max(9, 44 / (0.6 * 0.3528 * Math.max(len, 1))));
};

/** Name font (pt): long names shrink instead of being cut */
const nameFontPt = (name) => {
  const len = String(name || '').length;
  return len <= 22 ? 16 : Math.max(10, 16 * 22 / len);
};

/**
 * One sticker as HTML. All reagent/batch fields are user data and are escaped.
 */
const generateLabelHTML = (reagent, batch) => {
  // GHS codes go into a URL path: keep only the GHS01..GHS09 form
  const ghsCodes = (reagent.hazard_pictograms || '')
    .split(',').map(c => c.trim().toUpperCase()).filter(c => /^GHS0[1-9]$/.test(c));
  const hasHazards = ghsCodes.length > 0;
  const dateStr = batch?.received_date
    ? new Date(batch.received_date).toLocaleDateString('ru-RU')
    : new Date().toLocaleDateString('ru-RU');
  const { size, cols } = ghsLayout(ghsCodes.length);
  const origin = window.location.origin;

  return `
    <div class="sticker ${hasHazards ? 'hazard' : 'safe'}">
      <div class="head">
        <div class="name" style="font-size:${nameFontPt(reagent.name).toFixed(1)}pt">${escapeHtml(reagent.name)}</div>
        <div class="sub">CAS: ${escapeHtml(reagent.cas_number || '—')} | MW: ${escapeHtml(fmtMw(reagent.molecular_weight))} g/mol</div>
      </div>
      <div class="body">
        <div class="left">
          <div class="cap">Formula:</div>
          <div class="formula" style="font-size:${formulaFontPt(reagent.formula || '—').toFixed(1)}pt">${escapeHtml(reagent.formula || '—')}</div>
          <div class="storage"><div class="cap up">Storage:</div>${escapeHtml(reagent.storage_conditions || 'Ambient')}</div>
        </div>
        <div class="right">
          ${hasHazards
            ? `<div class="ghs" style="grid-template-columns:repeat(${cols}, ${size.toFixed(2)}mm)">${ghsCodes.map(code =>
                `<img src="${origin}/assets/ghs/${code}.svg" alt="${code}" style="width:${size.toFixed(2)}mm;height:${size.toFixed(2)}mm">`).join('')}</div>`
            : '<div class="nohaz">No Hazards</div>'}
        </div>
      </div>
      <div class="foot"><span>${escapeHtml(dateStr)}</span><span>ID: ${escapeHtml(batch?.batch_number || batch?.id || 'N/A')}</span></div>
      <div class="stripe"></div>
    </div>`;
};

/** Stickers per A4 sheet in the 'sheet' layout */
// margin = blank band kept along the left/right edges of the paper. Office
// printers can't print the outer ~4-5 mm; with 2 x 100 mm stickers only 3 mm
// were left and the outer sticker borders were cut off on paper (the screen
// preview has no such limit, so it looked fine there). Stickers on a sheet
// are therefore a little narrower than on a label printer: 95 mm.
export const SHEET = { cols: 2, rows: 4, gapX: 4, gapY: 3, margin: 8 };
export const STICKERS_PER_SHEET = SHEET.cols * SHEET.rows;
const SHEET_STICKER_W = (210 - 2 * SHEET.margin - (SHEET.cols - 1) * SHEET.gapX) / SHEET.cols;

const STICKER_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #fff; }
  body { font-family: Arial, Helvetica, sans-serif; color: #000;
    -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .sticker { width: ${STICKER_W}mm; height: ${STICKER_H}mm; border: 0.5mm solid #000; border-radius: 2mm;
    overflow: hidden; display: flex; flex-direction: column; background: #fff; }
  .head { margin: 0 3mm; padding: 2.5mm 0 1.5mm; border-bottom: 0.5mm solid #000; }
  .name { font-weight: 900; text-transform: uppercase; line-height: 1.1;
    display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; }
  .sub { font-size: 7.5pt; font-weight: 700; margin-top: 0.8mm; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .body { flex: 1; min-height: 0; display: flex; gap: 2mm; padding: 1.5mm 3mm 0; }
  .left { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 0.6mm; }
  .cap { font-size: 6.5pt; color: #555; }
  .cap.up { text-transform: uppercase; color: #000; font-size: 6pt; margin-bottom: 0.3mm; }
  .formula { font-size: 17pt; font-weight: 700; font-family: "Courier New", monospace; line-height: 1;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #1a365d; }
  .storage { margin-top: 1.2mm; border: 0.5mm solid #000; padding: 0.8mm 1.5mm; font-size: 7.5pt; font-weight: 700;
    max-width: 34mm; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; }
  .right { flex: 0 0 ${GHS_BOX.w}mm; display: flex; align-items: flex-start; justify-content: flex-end; }
  .ghs { display: grid; gap: 1mm; justify-content: end; }
  .ghs img { display: block; }
  .nohaz { border: 0.5mm solid #38a169; color: #2f855a; padding: 1mm 2mm; font-size: 7.5pt; font-weight: 700; }
  .foot { display: flex; justify-content: space-between; gap: 2mm; padding: 0.8mm 3mm; font-size: 7pt; font-weight: 700; }
  .foot span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .stripe { height: 3.5mm; flex: 0 0 3.5mm; border-top: 0.5mm solid #000; background: #38a169; }
  .hazard .stripe { background: repeating-linear-gradient(-45deg, #f6e05e 0 2.5mm, #1a202c 2.5mm 5mm); }
  .page { padding: 5mm; break-after: page; page-break-after: always; }
  .page:last-child { break-after: auto; page-break-after: auto; }
  /* A4 sheet: a fixed 2 x 4 grid, centred on the page and filled from the top,
     so every cell sits at the same place whether the sheet is full or not */
  .sheet { width: 210mm; height: 297mm; display: grid; justify-content: center; align-content: start;
    padding-top: ${((297 - (SHEET.rows * STICKER_H + (SHEET.rows - 1) * SHEET.gapY)) / 2).toFixed(2)}mm;
    grid-template-columns: repeat(${SHEET.cols}, ${SHEET_STICKER_W}mm); grid-auto-rows: ${STICKER_H}mm;
    column-gap: ${SHEET.gapX}mm; row-gap: ${SHEET.gapY}mm; break-after: page; page-break-after: always; overflow: hidden; }
  .sheet:last-child { break-after: auto; page-break-after: auto; }
  .sheet .sticker { width: ${SHEET_STICKER_W}mm; }
  @page { size: auto; margin: 0; }  /* no page margin: the browser prints no URL / title header */
  @page sheet { size: A4 portrait; margin: 0; }
  .sheet { page: sheet; }
  @media screen { body.sheets { background: #e2e8f0; } .sheet { margin: 6mm auto; background: #fff; box-shadow: 0 2px 10px rgba(0,0,0,.2); } }
`;


/**
 * Full HTML document for any set of stickers.
 * items: [{ reagent, batch }] (batch may be null: a reagent without batches)
 * layout: 'single' = one sticker per page (label printer),
 *         'sheet'  = A4 sheets of 2 x 4 (plain printer, cut by hand)
 */
export const buildStickersDocument = (items, { copies = 1, layout = 'single', autoPrint = false, preview = false, title = 'Stickers' } = {}) => {
  const stickers = [];
  // item.count (stickers for this batch) wins over the common `copies`
  for (const { reagent, batch, count } of items) {
    const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : copies;
    for (let i = 0; i < n; i++) stickers.push(generateLabelHTML(reagent, batch));
  }
  let body;
  if (layout === 'sheet') {
    const pages = [];
    for (let i = 0; i < Math.max(stickers.length, 1); i += STICKERS_PER_SHEET) {
      pages.push(`<div class="sheet">${stickers.slice(i, i + STICKERS_PER_SHEET).join('')}</div>`);
    }
    body = pages.join('');
  } else {
    body = stickers.map(st => `<div class="page">${st}</div>`).join('');
  }
  const printScript = autoPrint
    ? `<script>window.addEventListener('load', function () { setTimeout(function () { window.focus(); window.print(); }, 200); });</script>`
    : '';
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
    <style>${STICKER_CSS}${preview ? ' .page { padding: 0; }' : ''}</style></head>
    <body class="${layout === 'sheet' ? 'sheets' : ''}">${body}${printScript}</body></html>`;
};

const buildStickerDocument = (reagent, batchList, opts = {}) =>
  buildStickersDocument(batchList.map(batch => ({ reagent, batch })), { title: reagent?.name || 'Sticker', ...opts });

/** Opens the stickers in their own window and prints them */
export const printStickerItems = (items, { copies = 1, layout = 'single', title } = {}) => {
  if (!items.length) return;
  const w = window.open('', '_blank');
  if (!w) {
    alert('The browser blocked the print window. Allow pop-ups for this site and try again.');
    return;
  }
  w.document.open();
  w.document.write(buildStickersDocument(items, { copies, layout, autoPrint: true, title }));
  w.document.close();
};

const printStickers = (reagent, batchList, copies = 1) => {
  if (!reagent || !batchList.length) return;
  printStickerItems(batchList.map(batch => ({ reagent, batch })), { copies, title: reagent.name });
};

/** Sticker size in screen px (1 mm = 96/25.4 px), for previews */
export const STICKER_PX = { w: Math.ceil(STICKER_W * 96 / 25.4) + 2, h: Math.ceil(STICKER_H * 96 / 25.4) + 2 };

/**
 * Sticker preview: the exact HTML that is printed, in an iframe so the app's
 * own styles can't change it. 1 mm = 96/25.4 px.
 */
export const ReagentLabel = ({ reagent, batch }) => (
  <iframe
    title="Sticker preview"
    srcDoc={buildStickerDocument(reagent, [batch], { preview: true })}
    style={{ width: `${STICKER_PX.w}px`, height: `${STICKER_PX.h}px`, border: 0, display: 'block', background: '#fff' }}
  />
);

/**
 * Print Sticker Modal Component
 * Enhanced modal for printing multiple stickers with batch selection
 */
export const PrintStickerModal = ({ 
  isOpen, 
  onClose, 
  reagent, 
  batches = [], 
  preSelectedBatchId = null 
}) => {
  const [selectedBatches, setSelectedBatches] = useState(new Set());
  const [copies, setCopies] = useState(1);
  const [previewBatch, setPreviewBatch] = useState(null);

  // Initialize selection
  useEffect(() => {
    if (isOpen) {
      if (preSelectedBatchId) {
        setSelectedBatches(new Set([preSelectedBatchId]));
        const batch = batches.find(b => b.id === preSelectedBatchId);
        setPreviewBatch(batch || batches[0] || null);
      } else if (batches.length > 0) {
        setSelectedBatches(new Set([batches[0].id]));
        setPreviewBatch(batches[0]);
      }
    }
  }, [isOpen, preSelectedBatchId, batches]);

  const toggleBatch = (batchId) => {
    setSelectedBatches(prev => {
      const newSet = new Set(prev);
      if (newSet.has(batchId)) {
        newSet.delete(batchId);
      } else {
        newSet.add(batchId);
      }
      return newSet;
    });
    const batch = batches.find(b => b.id === batchId);
    if (batch) setPreviewBatch(batch);
  };

  const selectAll = () => {
    setSelectedBatches(new Set(batches.map(b => b.id)));
    if (batches.length > 0) setPreviewBatch(batches[0]);
  };

  const deselectAll = () => {
    setSelectedBatches(new Set());
  };

  const handlePrint = () => {
    printStickers(reagent, batches.filter(b => selectedBatches.has(b.id)), copies);
  };

  if (!isOpen || !reagent) return null;

  return (
    <div style={{
      position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
      backgroundColor: 'rgba(0,0,0,0.6)', display: 'flex',
      alignItems: 'center', justifyContent: 'center', zIndex: 3000
    }}>
      <div style={{
        backgroundColor: 'white', borderRadius: '16px', padding: '0',
        maxWidth: '900px', width: '95%', maxHeight: '90vh',
        boxShadow: '0 25px 50px rgba(0,0,0,0.25)', overflow: 'hidden',
        display: 'flex', flexDirection: 'column'
      }}>
        {/* Header */}
        <div style={{
          padding: '20px 24px', borderBottom: '1px solid #e2e8f0',
          background: 'linear-gradient(135deg, rgba(49, 130, 206, 0.08) 0%, rgba(56, 161, 105, 0.08) 100%)',
          display: 'flex', justifyContent: 'space-between', alignItems: 'center'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <div style={{
              width: '40px', height: '40px', borderRadius: '10px',
              background: 'linear-gradient(135deg, #3182ce, #38a169)',
              display: 'flex', alignItems: 'center', justifyContent: 'center'
            }}>
              <PrinterIcon size={20} color="white" />
            </div>
            <div>
              <h2 style={{ margin: 0, fontSize: '1.25rem', fontWeight: '700', color: '#1a365d' }}>
                Print Stickers
              </h2>
              <p style={{ margin: 0, fontSize: '0.875rem', color: '#718096' }}>
                {reagent.name}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            style={{
              border: 'none', background: '#f7fafc', width: '36px', height: '36px',
              borderRadius: '8px', cursor: 'pointer', display: 'flex',
              alignItems: 'center', justifyContent: 'center', color: '#718096',
              transition: 'all 0.2s'
            }}
            onMouseEnter={e => { 
              e.target.style.background = '#edf2f7'; 
              e.target.style.color = '#1a365d'; 
            }}
            onMouseLeave={e => { 
              e.target.style.background = '#f7fafc'; 
              e.target.style.color = '#718096'; 
            }}
          >
            <CloseIcon size={20} />
          </button>
        </div>

        {/* Content */}
        <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
          {/* Left: Batch Selection */}
          <div style={{
            width: '320px', borderRight: '1px solid #e2e8f0',
            display: 'flex', flexDirection: 'column', backgroundColor: '#f8fafc'
          }}>
            <div style={{
              padding: '16px', borderBottom: '1px solid #e2e8f0',
              display: 'flex', justifyContent: 'space-between', alignItems: 'center'
            }}>
              <span style={{ fontWeight: '600', fontSize: '0.875rem', color: '#1a365d' }}>
                Select Batches ({selectedBatches.size}/{batches.length})
              </span>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  onClick={selectAll}
                  style={{
                    padding: '4px 10px', fontSize: '0.75rem', fontWeight: '600',
                    border: '1px solid #3182ce', background: 'transparent',
                    color: '#3182ce', borderRadius: '6px', cursor: 'pointer'
                  }}
                >
                  All
                </button>
                <button
                  onClick={deselectAll}
                  style={{
                    padding: '4px 10px', fontSize: '0.75rem', fontWeight: '600',
                    border: '1px solid #e2e8f0', background: 'transparent',
                    color: '#718096', borderRadius: '6px', cursor: 'pointer'
                  }}
                >
                  None
                </button>
              </div>
            </div>
            
            <div style={{ flex: 1, overflowY: 'auto', padding: '12px' }}>
              {batches.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '40px 20px', color: '#a0aec0' }}>
                  <FlaskIcon size={32} color="#cbd5e0" />
                  <p style={{ margin: '12px 0 0' }}>No batches available</p>
                </div>
              ) : (
                batches.map(batch => {
                  const isSelected = selectedBatches.has(batch.id);
                  const expiry = getExpiryStatus(batch.expiry_date);
                  return (
                    <div
                      key={batch.id}
                      onClick={() => toggleBatch(batch.id)}
                      style={{
                        padding: '12px 14px', marginBottom: '8px',
                        borderRadius: '10px', cursor: 'pointer',
                        border: isSelected ? '2px solid #3182ce' : '1px solid #e2e8f0',
                        backgroundColor: isSelected ? '#ebf8ff' : 'white',
                        transition: 'all 0.15s ease'
                      }}
                    >
                      <div style={{ 
                        display: 'flex', 
                        justifyContent: 'space-between', 
                        alignItems: 'center' 
                      }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                          <div style={{
                            width: '20px', height: '20px', borderRadius: '4px',
                            border: isSelected ? 'none' : '2px solid #cbd5e0',
                            background: isSelected ? '#3182ce' : 'white',
                            display: 'flex', alignItems: 'center', justifyContent: 'center'
                          }}>
                            {isSelected && <CheckIcon size={14} color="white" />}
                          </div>
                          <span style={{ fontWeight: '600', color: '#1a365d' }}>
                            {batch.batch_number}
                          </span>
                        </div>
                        <span style={{
                          fontSize: '0.75rem', fontWeight: '600',
                          color: expiry.color
                        }}>
                          {expiry.text}
                        </span>
                      </div>
                      <div style={{
                        marginTop: '6px', paddingLeft: '30px',
                        fontSize: '0.8rem', color: '#718096'
                      }}>
                        {batch.quantity} {batch.unit} • {batch.storage_location || batch.location || 'No location'}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Right: Preview */}
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{
              padding: '16px 20px', borderBottom: '1px solid #e2e8f0',
              display: 'flex', justifyContent: 'space-between', alignItems: 'center'
            }}>
              <span style={{ fontWeight: '600', fontSize: '0.875rem', color: '#1a365d' }}>
                Preview
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span style={{ fontSize: '0.875rem', color: '#718096' }}>Copies:</span>
                <input
                  type="number"
                  min="1"
                  max="10"
                  value={copies}
                  onChange={(e) => setCopies(Math.max(1, Math.min(10, parseInt(e.target.value) || 1)))}
                  style={{
                    width: '60px', padding: '6px 10px', borderRadius: '8px',
                    border: '1px solid #e2e8f0', fontSize: '0.875rem',
                    textAlign: 'center'
                  }}
                />
              </div>
            </div>
            
            <div style={{
              flex: 1, overflow: 'auto', padding: '24px',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              background: 'linear-gradient(135deg, #f7fafc 0%, #edf2f7 100%)'
            }}>
              {previewBatch ? (
                <div style={{
                  padding: '20px', background: 'white', borderRadius: '12px',
                  boxShadow: '0 4px 20px rgba(0,0,0,0.1)'
                }}>
                  <ReagentLabel reagent={reagent} batch={previewBatch} />
                </div>
              ) : (
                <div style={{ textAlign: 'center', color: '#a0aec0' }}>
                  <PrinterIcon size={48} color="#cbd5e0" />
                  <p style={{ marginTop: '12px' }}>Select a batch to preview</p>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div style={{
          padding: '16px 24px', borderTop: '1px solid #e2e8f0',
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          backgroundColor: '#f8fafc'
        }}>
          <div style={{ fontSize: '0.875rem', color: '#718096' }}>
            {selectedBatches.size > 0 ? (
              <span>
                <strong style={{ color: '#1a365d' }}>{selectedBatches.size * copies}</strong> sticker(s) will be printed
              </span>
            ) : (
              <span>Select at least one batch</span>
            )}
          </div>
          <div style={{ display: 'flex', gap: '12px' }}>
            <Button variant="secondary" onClick={onClose} icon={<CloseIcon size={16} />}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={handlePrint}
              disabled={selectedBatches.size === 0}
              icon={<PrinterIcon size={16} />}
            >
              Print {selectedBatches.size > 0 ? `(${selectedBatches.size * copies})` : ''}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
};

/**
 * Legacy single-batch print modal (kept for backwards compatibility)
 */
export const PrintLabelModal = ({ isOpen, onClose, reagent, batch }) => {
  const handlePrint = () => printStickers(reagent, [batch], 1);

  if (!isOpen) return null;

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Print Label">
      <div style={{ 
        display: 'flex', 
        flexDirection: 'column', 
        alignItems: 'center', 
        gap: '2rem', 
        padding: '1rem' 
      }}>
        <div style={{ 
          padding: '20px', 
          background: '#f7fafc', 
          borderRadius: '12px', 
          border: '1px dashed #cbd5e0',
          display: 'flex',
          justifyContent: 'center'
        }}>
          <ReagentLabel reagent={reagent} batch={batch} />
        </div>

        <div style={{ 
          textAlign: 'center', 
          maxWidth: '400px', 
          fontSize: '0.9rem', 
          color: '#718096' 
        }}>
          <p>Confirm the details above. Ensure your printer is set to the correct label size.</p>
        </div>

        <div style={{ 
          display: 'flex', 
          gap: '1rem', 
          width: '100%', 
          justifyContent: 'flex-end', 
          borderTop: '1px solid #e2e8f0', 
          paddingTop: '1rem' 
        }}>
          <Button variant="secondary" onClick={onClose} icon={<CloseIcon size={16} />}>
            Cancel
          </Button>
          <Button variant="primary" onClick={handlePrint} icon={<PrinterIcon size={16} />}>
            Print Sticker
          </Button>
        </div>
      </div>
    </Modal>
  );
};

export { PrinterIcon };

export default {
  ReagentLabel,
  PrintStickerModal,
  PrintLabelModal,
  PrinterIcon
};
