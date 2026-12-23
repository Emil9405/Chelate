// components/EmptyBottlesReport.js
// Report tab: used-up bottles one by one, also of batches that are still in use.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../services/api';
import { exportReportFile } from '../utils/exportReport';
import Button from './Button';
import ConfirmAction from './ConfirmAction';
import ErrorMessage from './ErrorMessage';
import Input from './Input';
import Loading from './Loading';
import Table from './Table';
import { canActOnStock } from './labels/permissions';

const PER_PAGE = 50;
const fmt = (q) => String(Math.round(Number(q) * 1000) / 1000);
const day = (v) => (v ? new Date(v).toLocaleDateString() : '—');
const label = { display: 'block', fontSize: '0.75rem', fontWeight: 600, color: '#718096', marginBottom: '0.25rem' };
const control = { height: '42px', padding: '0 10px', border: '1px solid #e2e8f0', borderRadius: '8px', background: '#fff', fontSize: '0.875rem', boxSizing: 'border-box' };
const panel = { backgroundColor: '#fff', padding: '1rem', borderRadius: '8px', boxShadow: '0 1px 3px rgba(0,0,0,0.1)', marginBottom: '1rem' };

/** Local midnight of a yyyy-mm-dd day, `add` days later */
const midnight = (value, add = 0) => {
  const [y, m, d] = value.split('-').map(Number);
  return new Date(y, m - 1, d + add).toISOString();
};

const EmptyBottlesReport = ({ user }) => {
  const [state, setState] = useState('empty');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState(null);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [exporting, setExporting] = useState(false);
  const seq = useRef(0);
  const canAct = canActOnStock(user);

  useEffect(() => {
    const t = setTimeout(() => { setSearch(searchInput); setPage(1); }, 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  const request = useCallback(() => ({
    preset: 'empty_bottles',
    preset_params: {
      state,
      ...(from ? { from: midnight(from) } : {}),
      ...(to ? { to: midnight(to, 1) } : {}),
    },
    search: search || undefined,
  }), [state, from, to, search]);

  const load = useCallback(async () => {
    seq.current += 1;
    const mine = seq.current;
    try {
      const r = await api.generateReport({ ...request(), page, per_page: PER_PAGE });
      if (mine !== seq.current) return;
      setError('');
      setRows(r.data || []);
      setTotal(r.pagination?.total || 0);
      const n = Math.max(1, r.pagination?.total_pages || 1);
      setPages(n);
      if (page > n) setPage(n);
    } catch (e) {
      if (mine !== seq.current) return;
      setError(e.message || 'Failed to load the report');
      setRows([]);
    }
  }, [request, page]);

  useEffect(() => { load(); return () => { seq.current += 1; }; }, [load]);

  const change = (set) => (e) => { set(e.target.value); setPage(1); setNotice(''); };

  const save = async (format) => {
    setExporting(true);
    try { await exportReportFile({ ...request(), format }); } catch (e) { setError(e.message || 'Export failed'); } finally { setExporting(false); }
  };

  const dispose = async (ids) => {
    const r = await api.disposeContainersBulk(ids);
    setNotice(`✓ ${r.disposed} bottle${r.disposed === 1 ? '' : 's'} disposed${r.skipped ? `, ${r.skipped} skipped: already changed` : ''}`);
    await load();
  };

  const onHand = (rows || []).filter(r => r.bottle_status === 'empty');

  const columns = [
    { key: 'reagent_name', label: 'Reagent', render: r => <b style={{ fontWeight: 600 }}>{r.reagent_name}</b> },
    { key: 'batch_number', label: 'Batch #', render: r => <span style={{ whiteSpace: 'nowrap' }}>{r.batch_number} · #{r.sequence_number}</span> },
    { key: 'size', label: 'Bottle', render: r => <span style={{ whiteSpace: 'nowrap' }}>{fmt(r.original_quantity)} {r.unit}</span> },
    { key: 'emptied_at', label: 'Emptied', render: r => <div>{day(r.emptied_at)}{r.emptied_by && <><br /><small style={{ color: '#718096' }}>{r.emptied_by}</small></>}</div> },
    { key: 'written_off', label: 'Written off', render: r => (r.written_off > 0
      ? <span style={{ whiteSpace: 'nowrap', color: '#c05621' }}>{fmt(r.written_off)} {r.unit}</span>
      : <span style={{ color: '#a0aec0' }}>—</span>) },
    { key: 'location', label: state === 'empty' ? 'Location' : 'Last location', render: r => r.location || <span style={{ color: '#a0aec0' }}>—</span> },
    { key: 'batch', label: 'Left in batch', render: r => (r.batch_status === 'depleted'
      ? <span style={{ color: '#718096' }}>batch finished</span>
      : <span style={{ whiteSpace: 'nowrap' }}>{fmt(r.batch_quantity)} {r.unit}</span>) },
    ...(state !== 'empty' ? [{ key: 'disposed_at', label: 'Disposed', render: r => day(r.disposed_at) }] : []),
    ...(canAct && state !== 'disposed' ? [{
      key: '_dispose', label: '', pinned: true,
      render: r => (r.bottle_status === 'empty' ? (
        <ConfirmAction size="small" label="Dispose" ariaLabel={`Dispose ${r.reagent_name}, batch ${r.batch_number}, bottle ${r.sequence_number}`}
          question={`Bottle #${r.sequence_number} is thrown away?`} confirmLabel="Dispose" onConfirm={() => dispose([r.id])} />
      ) : null),
    }] : []),
  ];

  return (
    <>
      <div style={{ ...panel, display: 'flex', gap: '1rem', flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <div style={{ flex: 1, minWidth: '200px' }}>
          <label style={label}>Search</label>
          <Input type="text" placeholder="Reagent, batch, CAS, place…" value={searchInput} onChange={e => setSearchInput(e.target.value)} />
        </div>
        <label style={{ ...label, marginBottom: 0 }}>Bottles
          <select value={state} onChange={change(setState)} style={{ ...control, display: 'block', marginTop: '0.25rem' }}>
            <option value="empty">Empty, still here</option>
            <option value="disposed">Disposed</option>
            <option value="all">All used up</option>
          </select>
        </label>
        <label style={{ ...label, marginBottom: 0 }}>Emptied from
          <input type="date" value={from} max={to || undefined} onChange={change(setFrom)} style={{ ...control, display: 'block', marginTop: '0.25rem' }} />
        </label>
        <label style={{ ...label, marginBottom: 0 }}>to
          <input type="date" value={to} min={from || undefined} onChange={change(setTo)} style={{ ...control, display: 'block', marginTop: '0.25rem' }} />
        </label>
        <Button onClick={() => save('csv')} disabled={exporting || !total}>📥 CSV</Button>
        <Button onClick={() => save('xlsx')} disabled={exporting || !total}>📊 XLSX</Button>
      </div>

      {error && <ErrorMessage message={error} onDismiss={() => setError('')} />}
      {notice && (
        <div role="status" style={{ background: '#f0fff4', border: '1px solid #9ae6b4', color: '#276749', padding: '0.75rem 1rem', borderRadius: '8px', marginBottom: '1rem', fontSize: '0.875rem' }}>{notice}</div>
      )}

      <div style={{ backgroundColor: '#edf2f7', padding: '0.75rem 1rem', borderRadius: '8px', marginBottom: '1rem', fontSize: '0.875rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
        <strong>Empty Bottles Report</strong>
        <span style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 600, color: '#4a5568' }}>{total} bottle{total === 1 ? '' : 's'}</span>
          {canAct && onHand.length > 1 && (
            <ConfirmAction size="small" label={`Dispose all on this page (${onHand.length})`}
              question={`All ${onHand.length} empty bottles on this page are thrown away?`}
              confirmLabel={`Dispose ${onHand.length}`} onConfirm={() => dispose(onHand.map(r => r.id))} />
          )}
        </span>
      </div>

      {rows === null ? <Loading message="Loading report..." /> : (
        <div style={{ backgroundColor: '#fff', borderRadius: '8px', boxShadow: '0 1px 3px rgba(0,0,0,0.1)', overflow: 'hidden' }}>
          <Table data={rows} columns={columns} emptyMessage="No empty bottles found" />
        </div>
      )}

      {pages > 1 && (
        <div style={{ ...panel, marginTop: '1rem', display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '0.5rem' }}>
          <Button variant="secondary" onClick={() => setPage(p => p - 1)} disabled={page <= 1}>◀️</Button>
          <span style={{ padding: '0 1rem', fontWeight: 500 }}>Page {page} of {pages}</span>
          <Button variant="secondary" onClick={() => setPage(p => p + 1)} disabled={page >= pages}>▶️</Button>
        </div>
      )}
    </>
  );
};

export default EmptyBottlesReport;
