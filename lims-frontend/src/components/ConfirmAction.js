// components/ConfirmAction.js
// A button that asks once more in place before doing something that cannot be undone.

import React, { useState } from 'react';
import Button from './Button';

const ConfirmAction = ({ label, question, confirmLabel, onConfirm, variant = 'secondary', size = 'medium', style, disabled, ariaLabel }) => {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async () => {
    setBusy(true);
    setError('');
    try {
      await onConfirm();
      setAsking(false);
    } catch (e) {
      setError((e.message || 'It did not work').replace(/^Bad Request: /, ''));
    } finally {
      setBusy(false);
    }
  };

  if (!asking) {
    return (
      <Button variant={variant} size={size} style={style} disabled={disabled} aria-label={ariaLabel} onClick={() => { setError(''); setAsking(true); }}>
        {label}
      </Button>
    );
  }
  return (
    <div role="group" aria-label="Confirm" style={{ padding: '10px 12px', borderRadius: '10px', background: '#fffaf0', border: '1px solid #fbd38d', fontSize: '0.85rem', color: '#744210', whiteSpace: 'normal', minWidth: 0 }}>
      <div style={{ marginBottom: '8px' }}>{question}</div>
      {error && <div role="alert" style={{ color: '#c53030', marginBottom: '8px' }}>{error}</div>}
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
        <Button variant="danger" size={size} onClick={run} disabled={busy} loading={busy}>{confirmLabel}</Button>
        <Button variant="secondary" size={size} onClick={() => setAsking(false)} disabled={busy}>Cancel</Button>
      </div>
    </div>
  );
};

export default ConfirmAction;
