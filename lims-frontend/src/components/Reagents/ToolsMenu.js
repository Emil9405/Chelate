// components/Reagents/ToolsMenu.js
// "Tools" dropdown in the Reagents page header (Import, Print stickers, ...).
// Closes on outside click, Escape and after choosing an item.

import React, { useEffect, useRef, useState } from 'react';
import { ChevronDownIcon, SettingsIcon } from '../Icons';

const ToolsMenu = ({ items }) => {
  const [open, setOpen] = useState(false);
  // Open towards the side with room: on phones the button sits on the left
  const [alignLeft, setAlignLeft] = useState(false);
  const ref = useRef(null);

  const toggle = () => {
    if (!open && ref.current) {
      const r = ref.current.getBoundingClientRect();
      setAlignLeft(r.right < 240);
    }
    setOpen(o => !o);
  };

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const visible = items.filter(Boolean);
  if (visible.length === 0) return null;

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button
        type="button"
        onClick={toggle}
        aria-haspopup="menu"
        aria-expanded={open}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: '8px', height: '40px', padding: '0 14px',
          border: '1px solid #e2e8f0', borderRadius: '10px', background: open ? '#f7fafc' : 'white',
          color: '#2d3748', fontWeight: 600, fontSize: '0.875rem', cursor: 'pointer',
        }}
      >
        <SettingsIcon size={16} />
        Tools
        <ChevronDownIcon size={14} style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }} />
      </button>
      {open && (
        <div role="menu" style={{
          position: 'absolute', ...(alignLeft ? { left: 0 } : { right: 0 }), top: 'calc(100% + 6px)', zIndex: 60,
          minWidth: '220px', maxWidth: 'calc(100vw - 32px)',
          background: 'white', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '6px',
          boxShadow: '0 10px 25px -5px rgba(0,0,0,0.15)',
        }}>
          {visible.map(item => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              onClick={() => { setOpen(false); item.onClick(); }}
              style={{
                display: 'flex', alignItems: 'center', gap: '10px', width: '100%', padding: '9px 10px',
                border: 'none', background: 'none', borderRadius: '8px', cursor: 'pointer',
                textAlign: 'left', color: '#2d3748', fontSize: '0.875rem',
              }}
              onMouseEnter={e => { e.currentTarget.style.background = '#f1f5f9'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'none'; }}
            >
              <span style={{ color: '#4a5568', display: 'inline-flex' }}>{item.icon}</span>
              <span>
                {item.label}
                {item.hint && <span style={{ display: 'block', fontSize: '0.75rem', color: '#a0aec0' }}>{item.hint}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export default ToolsMenu;
