// components/labels/LabelPhotoReview.js
// Demo: what was read from the photo of a label, next to the piece of the photo it
// came from. Nothing is used until the person has looked at it and pressed "Add".

import React, { useEffect, useRef, useState } from 'react';
import Button from '../Button';
import { casOk } from './codes';
import { MAKERS } from './labelPhoto';

export const DemoBadge = () => (
  <span style={{ background: '#6b46c1', color: 'white', borderRadius: '999px', padding: '2px 8px', fontSize: '0.65rem', fontWeight: 800, letterSpacing: '0.06em' }}>
    DEMO
  </span>
);

const ROWS = [
  ['article', 'Article number', 'e.g. 1.00014.2500 or 244023-100G'],
  ['batch', 'Batch number', 'printed as Lot or Batch'],
  ['cas', 'CAS number', 'e.g. 67-64-1'],
  ['name', 'Name', ''],
  ['expiry', 'Expiry date', ''],
];

const LabelPhotoReview = ({ reading, busy, error, onAdd, onCancel }) => {
  const topRef = useRef(null);
  // It opens below the camera, off the screen of a phone
  useEffect(() => { if (topRef.current) topRef.current.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, []);

  const [maker, setMaker] = useState(reading.maker);
  const [values, setValues] = useState(() => Object.fromEntries(ROWS.map(([k]) => [k, (reading.fields[k] && reading.fields[k].value) || ''])));
  const [edited, setEdited] = useState({});
  const set = (k, v) => { setValues(prev => ({ ...prev, [k]: v })); setEdited(prev => ({ ...prev, [k]: true })); };

  const casBad = values.cas.trim() && !casOk(values.cas);
  const empty = !values.article.trim() && !values.batch.trim() && !values.cas.trim();
  const sureOf = (k) => !!edited[k] || !!(reading.fields[k] && reading.fields[k].sure);

  const add = () => onAdd({
    article: values.article.trim(),
    batch: values.batch.trim(),
    cas: values.cas.trim(),
    name: values.name.trim(),
    expiry: values.expiry,
    // an edited label may no longer belong to the pcode that was read with it
    pcode: (reading.fields.pcode && reading.fields.pcode.sure && reading.fields.pcode.value) || '',
    maker,
    articleSure: sureOf('article'),
  });

  return (
    <section ref={topRef} aria-label="Check the label" style={{ scrollMarginTop: '76px', background: '#faf5ff', border: '2px solid #805ad5', borderRadius: '12px', padding: '12px', marginTop: '10px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        <DemoBadge />
        <span style={{ fontWeight: 800, color: '#44337a' }}>Compare with the bottle</span>
      </div>
      <div style={{ fontSize: '0.78rem', color: '#4a5568', marginTop: '4px' }}>
        Reading can be wrong. Correct what differs, then add the bottle.
      </div>

      <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 700, color: '#4a5568', marginTop: '10px' }}>Maker
        <select value={maker} onChange={e => setMaker(e.target.value)} style={field}>
          <option value="">Not recognised</option>
          {Object.entries(MAKERS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </label>

      {ROWS.map(([k, title, placeholder]) => {
        const read = reading.fields[k];
        const check = read && !sureOf(k);
        return (
          <div key={k} style={{ marginTop: '10px' }}>
            <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 700, color: '#4a5568' }}>
              {title}
              {check && <span style={{ color: '#975a16' }}> · check</span>}
              {!read && !values[k] && <span style={{ color: '#718096', fontWeight: 400 }}> · not found</span>}
              <input type={k === 'expiry' ? 'date' : 'text'} value={values[k]} onChange={e => set(k, e.target.value)}
                placeholder={placeholder} autoComplete="off" spellCheck={false}
                style={{ ...field, borderColor: (k === 'cas' && casBad) ? '#fc8181' : check ? '#f6ad55' : '#e2e8f0' }} />
            </label>
            {read && read.crop && (
              <img src={read.crop} alt={`${title} as printed`}
                style={{ display: 'block', maxWidth: '100%', maxHeight: '36px', borderRadius: '6px', marginTop: '4px' }} />
            )}
            {k === 'cas' && casBad && <div style={{ fontSize: '0.75rem', color: '#c53030', marginTop: '3px' }}>The check digit does not match. Recheck the number.</div>}
          </div>
        );
      })}

      {error && <div role="alert" style={{ marginTop: '10px', color: '#c53030', fontSize: '0.85rem' }}>{error}</div>}
      <div style={{ display: 'flex', gap: '8px', marginTop: '12px' }}>
        <Button variant="primary" onClick={add} disabled={busy || empty || !!casBad} loading={busy} style={{ flex: 1, height: '46px' }}>Add bottle</Button>
        <Button variant="secondary" onClick={onCancel} disabled={busy} style={{ height: '46px' }}>Cancel</Button>
      </div>
    </section>
  );
};

const field = {
  display: 'block', width: '100%', height: '42px', padding: '0 10px', marginTop: '3px', border: '1px solid #e2e8f0',
  borderRadius: '8px', boxSizing: 'border-box', fontSize: '1rem', background: 'white', color: '#1a202c',
};

export default LabelPhotoReview;
