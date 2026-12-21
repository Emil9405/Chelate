// components/Modals/StickerPrintModal.js
// Reagent stickers (100 x 58 mm) for any set of reagents and batches:
// search the whole reagent list, tick batches across reagents, print them in
// one go — one sticker per page (label printer) or A4 sheets of 2 x 4.
//
// The sticker itself (layout, escaping, print window) lives in PrintComponents.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Modal from '../Modal';
import Button from '../Button';
import { api } from '../../services/api';
import { PrinterIcon } from '../Icons';
import useIsMobile from '../hooks/useIsMobile';
import {
  buildStickersDocument, printStickerItems, STICKERS_PER_SHEET, STICKER_PX,
} from './PrintComponents';

const SETTINGS_KEY = 'chelate.stickers.layout';
const A4_PX = { w: Math.ceil(210 * 96 / 25.4), h: Math.ceil(297 * 96 / 25.4) };

const loadLayout = () => {
  try { return localStorage.getItem(SETTINGS_KEY) === 'single' ? 'single' : 'sheet'; } catch { return 'sheet'; }
};
const saveLayout = (v) => { try { localStorage.setItem(SETTINGS_KEY, v); } catch { /* private mode */ } };

const checkbox = { width: '16px', height: '16px', padding: 0, margin: 0, flexShrink: 0, cursor: 'pointer' };
const label = { display: 'block', fontSize: '0.75rem', fontWeight: 600, color: '#4a5568', marginBottom: '4px' };
const input = {
  width: '100%', height: '38px', padding: '0 10px', border: '1px solid #e2e8f0',
  borderRadius: '8px', background: 'white', color: '#1a202c', boxSizing: 'border-box',
};
const smallBtn = (primary) => ({
  border: `1px solid ${primary ? '#3182ce' : '#e2e8f0'}`, color: primary ? '#3182ce' : '#718096',
  background: 'white', borderRadius: '6px', fontSize: '0.75rem', padding: '3px 8px', cursor: 'pointer',
});

const asList = (data) => (Array.isArray(data) ? data : (data?.data || []));
const MAX_PER_BATCH = 99;

/** Bottles of a batch: split bottles in use, else packs, else 1 */
const bottleCount = (b) => {
  const n = Number(b.container_count) > 0 ? Number(b.container_count) : Number(b.pack_count);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_PER_BATCH) : 1;
};
const clampCount = (v) => Math.min(MAX_PER_BATCH, Math.max(1, parseInt(v, 10) || 1));

/** − n + : stickers for one batch */
const CountStepper = ({ value, onChange, name }) => {
  const btn = {
    width: '26px', height: '26px', border: '1px solid #e2e8f0', background: 'white', borderRadius: '6px',
    cursor: 'pointer', color: '#4a5568', fontSize: '15px', lineHeight: 1, padding: 0, flexShrink: 0,
  };
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
      <button type="button" style={btn} onClick={() => onChange(clampCount(value - 1))} disabled={value <= 1}
        aria-label={`Fewer stickers for ${name}`}>−</button>
      <input type="number" min="1" max={MAX_PER_BATCH} value={value}
        onChange={e => onChange(clampCount(e.target.value))}
        aria-label={`Stickers for ${name}`}
        style={{ width: '40px', height: '26px', textAlign: 'center', border: '1px solid #e2e8f0', borderRadius: '6px', padding: 0, fontSize: '0.8rem' }} />
      <button type="button" style={btn} onClick={() => onChange(clampCount(value + 1))} disabled={value >= MAX_PER_BATCH}
        aria-label={`More stickers for ${name}`}>+</button>
    </span>
  );
};
const fmtDate = (v) => (v ? new Date(v).toLocaleDateString('ru-RU') : '');

/** Preview iframe scaled to a box width (the document is drawn at 96 dpi) */
const ScaledFrame = ({ html, w, h, maxWidth }) => {
  const scale = Math.min(1, maxWidth / w);
  return (
    <div style={{ width: `${Math.round(w * scale)}px`, height: `${Math.round(h * scale)}px`, overflow: 'hidden' }}>
      <iframe
        title="Sticker preview"
        srcDoc={html}
        style={{ width: `${w}px`, height: `${h}px`, border: 0, display: 'block', background: '#fff',
          transform: `scale(${scale})`, transformOrigin: 'top left', pointerEvents: 'none' }}
      />
    </div>
  );
};

const StickerPrintModal = ({ isOpen, onClose }) => {
  const isMobile = useIsMobile();
  const [query, setQuery] = useState('');
  const [reagents, setReagents] = useState([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState(null);
  const [batchesByReagent, setBatchesByReagent] = useState({}); // id -> batches | 'loading'
  const [expanded, setExpanded] = useState(() => new Set());
  // batchId -> { reagent, batch, count }: survives new searches.
  // count = stickers to print for that batch, one per bottle by default
  const [selected, setSelected] = useState(() => new Map());
  const [layout, setLayout] = useState(loadLayout);
  const [previewWidth, setPreviewWidth] = useState(420);
  const previewRef = useRef(null);
  const searchSeq = useRef(0);

  // Reset when opened
  useEffect(() => {
    if (!isOpen) return;
    setQuery(''); setSelected(new Map()); setExpanded(new Set()); setError(null);
  }, [isOpen]);

  // Search (debounced); empty query lists the first reagents
  useEffect(() => {
    if (!isOpen) return undefined;
    const seq = ++searchSeq.current;
    const t = setTimeout(async () => {
      setSearching(true);
      try {
        const data = await api.getReagents({ search: query.trim(), per_page: 30, page: 1 });
        if (seq === searchSeq.current) { setReagents(asList(data)); setError(null); }
      } catch (e) {
        if (seq === searchSeq.current) setError(e.message || 'Search failed');
      } finally {
        if (seq === searchSeq.current) setSearching(false);
      }
    }, 250);
    return () => clearTimeout(t);
  }, [query, isOpen]);

  useEffect(() => {
    const el = previewRef.current;
    if (!el) return undefined;
    const update = () => setPreviewWidth(Math.max(200, el.clientWidth - 32));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isOpen]);

  const loadBatches = useCallback(async (reagent) => {
    const have = batchesByReagent[reagent.id];
    if (Array.isArray(have)) return have;
    setBatchesByReagent(prev => ({ ...prev, [reagent.id]: 'loading' }));
    try {
      const list = asList(await api.getReagentBatches(reagent.id, { per_page: 100 }));
      setBatchesByReagent(prev => ({ ...prev, [reagent.id]: list }));
      return list;
    } catch (e) {
      setBatchesByReagent(prev => ({ ...prev, [reagent.id]: [] }));
      setError(`Could not load batches of ${reagent.name}`);
      return [];
    }
  }, [batchesByReagent]);

  const toggleExpand = (reagent) => {
    const opening = !expanded.has(reagent.id);
    setExpanded(prev => {
      const next = new Set(prev);
      if (opening) next.add(reagent.id); else next.delete(reagent.id);
      return next;
    });
    if (opening) loadBatches(reagent);
  };

  const toggleBatch = (reagent, batch, on) => setSelected(prev => {
    const next = new Map(prev);
    if (on) next.set(batch.id, { reagent, batch, count: bottleCount(batch) }); else next.delete(batch.id);
    return next;
  });

  // Reagent checkbox: all of its (non-depleted) batches
  const toggleReagent = async (reagent, on) => {
    if (!on) {
      setSelected(prev => new Map([...prev].filter(([, v]) => v.reagent.id !== reagent.id)));
      return;
    }
    setExpanded(prev => new Set(prev).add(reagent.id));
    const list = await loadBatches(reagent);
    setSelected(prev => {
      const next = new Map(prev);
      list.forEach(b => { if (!next.has(b.id)) next.set(b.id, { reagent, batch: b, count: bottleCount(b) }); });
      return next;
    });
  };

  const setCount = (batchId, count) => setSelected(prev => {
    const cur = prev.get(batchId);
    if (!cur) return prev;
    const next = new Map(prev);
    next.set(batchId, { ...cur, count });
    return next;
  });

  const items = useMemo(() => Array.from(selected.values()), [selected]);
  const stickerCount = items.reduce((sum, i) => sum + i.count, 0);
  const sheetCount = layout === 'sheet' ? Math.ceil(stickerCount / STICKERS_PER_SHEET) : stickerCount;

  const previewHtml = useMemo(() => {
    if (!items.length) return '';
    if (layout === 'sheet') {
      // the first A4 sheet exactly as printed (with the per-batch counts)
      const firstSheet = [];
      for (const it of items) {
        const room = STICKERS_PER_SHEET - firstSheet.reduce((s, x) => s + x.count, 0);
        if (room <= 0) break;
        firstSheet.push({ ...it, count: Math.min(it.count, room) });
      }
      return buildStickersDocument(firstSheet, { layout: 'sheet' })
        .replace('</style>', ' body.sheets { background: #fff; } .sheet { margin: 0 !important; box-shadow: none !important; }</style>');
    }
    return buildStickersDocument(items.slice(-1), { preview: true });
  }, [items, layout]);

  const handlePrint = () => {
    printStickerItems(items, { layout, title: `Stickers (${stickerCount})` });
  };

  const setLayoutSaved = (v) => { setLayout(v); saveLayout(v); };

  if (!isOpen) return null;

  const reagentState = (r) => {
    const list = batchesByReagent[r.id];
    const n = items.filter(i => i.reagent.id === r.id).length;
    if (!Array.isArray(list)) return n > 0 ? 'some' : 'none';
    if (n === 0) return 'none';
    return n >= list.length ? 'all' : 'some';
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      size="xlarge"
      title={(
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '10px' }}>
          <PrinterIcon size={20} color="#3182ce" />
          <span>
            Print stickers
            <span style={{ display: 'block', fontSize: '0.8rem', fontWeight: 500, color: '#718096' }}>
              Any reagents and batches · 100 × 58 mm
            </span>
          </span>
        </span>
      )}
      footer={(
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap', width: '100%' }}>
          <span style={{ fontSize: '0.85rem', color: '#4a5568' }}>
            {stickerCount} sticker{stickerCount !== 1 ? 's' : ''}
            {layout === 'sheet' && stickerCount > 0 ? ` · ${sheetCount} A4 sheet${sheetCount !== 1 ? 's' : ''}` : ''}
          </span>
          <div style={{ display: 'flex', gap: '8px' }}>
            <Button variant="secondary" onClick={onClose}>Close</Button>
            <Button variant="primary" onClick={handlePrint} disabled={stickerCount === 0} icon={<PrinterIcon size={16} />}>
              Print
            </Button>
          </div>
        </div>
      )}
    >
      <div style={{
        display: 'grid', gap: '20px', alignItems: 'start',
        gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'minmax(300px, 380px) minmax(0, 1fr)',
      }}>
        {/* Search + selection */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 }}>
          <input
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Search by name, CAS, formula…"
            aria-label="Search reagents"
            style={input}
            autoFocus={!isMobile}
          />

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ ...label, marginBottom: 0 }}>
              Selected: {selected.size} batch{selected.size !== 1 ? 'es' : ''}
            </span>
            <button type="button" style={smallBtn(false)} onClick={() => setSelected(new Map())} disabled={!selected.size}>
              Clear
            </button>
          </div>

          <div style={{ maxHeight: isMobile ? '45vh' : '440px', overflowY: 'auto', border: '1px solid #e2e8f0', borderRadius: '8px' }}>
            {error && <div style={{ padding: '10px 12px', color: '#c53030', fontSize: '0.8rem' }}>{error}</div>}
            {searching && reagents.length === 0 && (
              <div style={{ padding: '12px', color: '#a0aec0', fontSize: '0.85rem' }}>Searching…</div>
            )}
            {!searching && reagents.length === 0 && !error && (
              <div style={{ padding: '12px', color: '#718096', fontSize: '0.85rem' }}>No reagents found.</div>
            )}
            {reagents.map(r => {
              const st = reagentState(r);
              const open = expanded.has(r.id);
              const list = batchesByReagent[r.id];
              return (
                <div key={r.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '8px 10px' }}>
                    <input
                      type="checkbox"
                      style={checkbox}
                      checked={st === 'all'}
                      ref={el => { if (el) el.indeterminate = st === 'some'; }}
                      onChange={e => toggleReagent(r, e.target.checked)}
                      aria-label={`All batches of ${r.name}`}
                    />
                    <button type="button" onClick={() => toggleExpand(r)}
                      style={{ flex: 1, minWidth: 0, textAlign: 'left', background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>
                      <div style={{ fontSize: '0.875rem', fontWeight: 600, color: '#1a202c', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {r.name}
                      </div>
                      <div style={{ fontSize: '0.75rem', color: '#718096' }}>
                        {[r.cas_number, r.formula].filter(Boolean).join(' · ') || '—'}
                      </div>
                    </button>
                    <span style={{ color: '#a0aec0', fontSize: '0.75rem', transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }}>▶</span>
                  </div>
                  {open && (
                    <div style={{ padding: '0 10px 8px 36px', display: 'flex', flexDirection: 'column', gap: '2px' }}>
                      {list === 'loading' && <div style={{ fontSize: '0.8rem', color: '#a0aec0' }}>Loading batches…</div>}
                      {Array.isArray(list) && list.length === 0 && (
                        <div style={{ fontSize: '0.8rem', color: '#a0aec0' }}>No batches in stock.</div>
                      )}
                      {Array.isArray(list) && list.map(b => {
                        const sel = selected.get(b.id);
                        const bottles = bottleCount(b);
                        return (
                          <div key={b.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.8rem', color: '#2d3748', padding: '3px 0', minHeight: '30px' }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: 1, minWidth: 0, cursor: 'pointer' }}>
                              <input type="checkbox" style={checkbox} checked={!!sel}
                                onChange={e => toggleBatch(r, b, e.target.checked)} />
                              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                <b>{b.batch_number || '—'}</b>
                                <span style={{ color: '#718096' }}>
                                  {' · '}{b.quantity} {b.unit}
                                  {' · '}{bottles} bottle{bottles !== 1 ? 's' : ''}
                                  {b.expiry_date ? ` · exp ${fmtDate(b.expiry_date)}` : ''}
                                </span>
                              </span>
                            </label>
                            {sel && (
                              <CountStepper value={sel.count} onChange={c => setCount(b.id, c)} name={b.batch_number || r.name} />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Everything ticked, whatever the current search shows */}
          {items.length > 0 && (
            <div style={{ border: '1px solid #e2e8f0', borderRadius: '8px', padding: '6px 10px' }}>
              <div style={{ ...label, marginBottom: '4px' }}>
                To print · {stickerCount} sticker{stickerCount !== 1 ? 's' : ''}
              </div>
              <div style={{ maxHeight: '180px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '2px' }}>
                {items.map(({ reagent, batch, count }) => (
                  <div key={batch.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.8rem', minHeight: '30px' }}>
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      <b>{reagent.name}</b>
                      <span style={{ color: '#718096' }}> · {batch.batch_number || '—'}</span>
                    </span>
                    <CountStepper value={count} onChange={c => setCount(batch.id, c)} name={batch.batch_number || reagent.name} />
                    <button type="button" onClick={() => toggleBatch(reagent, batch, false)}
                      aria-label={`Remove ${batch.batch_number || reagent.name}`}
                      style={{ border: 'none', background: 'none', color: '#a0aec0', cursor: 'pointer', fontSize: '16px', padding: '0 2px' }}>×</button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div>
            <div>
              <label style={label} htmlFor="sticker-layout">Layout</label>
              <select id="sticker-layout" value={layout} onChange={e => setLayoutSaved(e.target.value)} style={input}>
                <option value="sheet">A4 sheet · {STICKERS_PER_SHEET} per page</option>
                <option value="single">One per page (label printer)</option>
              </select>
            </div>
          </div>

          <div style={{ fontSize: '0.75rem', color: '#718096', background: '#f7fafc', borderRadius: '8px', padding: '8px 10px', lineHeight: 1.45 }}>
            In the print dialog: scale <b>100%</b> (Actual size), margins <b>None</b>
            {layout === 'single' ? ', paper size = your sticker size.' : '.'}
          </div>
        </div>

        {/* Preview */}
        <div ref={previewRef} style={{
          background: 'linear-gradient(135deg, #f7fafc 0%, #edf2f7 100%)', borderRadius: '12px',
          padding: '16px', minHeight: isMobile ? 'auto' : '300px',
          display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px',
        }}>
          {items.length === 0 ? (
            <div style={{ color: '#a0aec0', fontSize: '0.9rem', textAlign: 'center', padding: '40px 0' }}>
              <PrinterIcon size={40} color="#cbd5e0" />
              <div style={{ marginTop: '10px' }}>Tick batches to preview their stickers</div>
            </div>
          ) : (
            <>
              <span style={{ fontSize: '0.75rem', color: '#718096' }}>
                {layout === 'sheet'
                  ? `First sheet (${Math.min(stickerCount, STICKERS_PER_SHEET)} of ${stickerCount} stickers)`
                  : 'Last ticked batch'}
              </span>
              <ScaledFrame
                html={previewHtml}
                w={layout === 'sheet' ? A4_PX.w : STICKER_PX.w}
                h={layout === 'sheet' ? A4_PX.h : STICKER_PX.h}
                maxWidth={previewWidth}
              />
            </>
          )}
        </div>
      </div>
    </Modal>
  );
};

export default StickerPrintModal;
