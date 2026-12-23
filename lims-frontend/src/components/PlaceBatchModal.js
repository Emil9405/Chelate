// components/PlaceBatchModal.js
// Puts the bottles of one batch that have no shelf on a shelf, straight from a list
// of batches (Unplaced report).
//
// A batch that was never split into bottles is split first, because only bottles have
// a shelf. That happens on "Place", not on opening: Cancel must leave no trace.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import PlacementModal from './Reagents/PlacementModal';
import { api } from '../services/api';

const MAX_BOTTLES = 1000; // server limit for one split

// The server calls the field container_status. Emptied bottles stay where they were and need no shelf.
const needsShelf = (c) => {
  const status = c.container_status ?? c.status;
  return status !== 'empty' && status !== 'disposed' && !c.position_id && !c.placement_id;
};

/** Same rounding as the server: a rest smaller than the arithmetic error is no bottle */
export const bottleCount = (quantity, size) => (
  quantity > 0 && size > 0 ? Math.max(1, Math.ceil(quantity / size - 1e-9)) : 0
);

const PlaceBatchModal = ({ row, onPlaced, onClose, onError }) => {
  const [bottles, setBottles] = useState(null); // existing bottles without a shelf
  const [batch, setBatch] = useState(null);     // set only when the batch has to be split
  const [size, setSize] = useState('');
  const createdRef = useRef(null);              // bottles made by the split, kept for a retry
  const changedRef = useRef(false);
  const callbacks = useRef({});
  callbacks.current = { onError };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await api.getContainers(row.id);
        const all = data.containers || data || [];
        if (cancelled) return;
        if (all.length > 0) {
          const free = all.filter(needsShelf);
          if (free.length === 0) {
            callbacks.current.onError(`${row.reagent_name}, batch ${row.batch_number}: no bottles left to place.`);
            return;
          }
          setBottles(free);
          return;
        }
        const b = await api.getBatch(row.reagent_id, row.id);
        if (cancelled) return;
        // Without a pack size the whole batch is taken for one bottle, which can be corrected
        setSize(String(b.pack_size > 0 ? b.pack_size : Math.max(b.original_quantity || 0, b.quantity)));
        setBatch(b);
      } catch (e) {
        if (!cancelled) callbacks.current.onError(e.message || 'Could not load the bottles');
      }
    })();
    return () => { cancelled = true; };
  }, [row]);

  const packSize = parseFloat(size);
  const count = batch ? bottleCount(batch.quantity, packSize) : 0;
  const tooMany = count > MAX_BOTTLES;

  const containers = useMemo(() => {
    if (bottles) return bottles;
    if (!batch || tooMany) return [];
    return Array.from({ length: count }, (_, i) => ({
      id: `new-${i}`,
      quantity: Math.min(packSize, Math.max(0, batch.quantity - i * packSize)),
    }));
  }, [bottles, batch, count, packSize, tooMany]);

  const confirm = async (assignments) => {
    if (batch && !createdRef.current) {
      const r = await api.splitBatchIntoContainers(batch.id, packSize);
      changedRef.current = true;
      createdRef.current = ((r.data || r).containers || []).map(c => c.id);
    }
    const realId = (id) => (batch ? createdRef.current[Number(id.slice(4))] : id);
    for (const { containerIds, positionId } of assignments) {
      // Bottles already placed are skipped by the server, so a retry is safe
      await api.placeContainersBulk(containerIds.map(realId).filter(Boolean), positionId);
      changedRef.current = true;
    }
    onPlaced(containers.length);
  };

  if (!bottles && !batch) return null;
  const known = batch && batch.pack_size > 0;

  return (
    <PlacementModal
      isOpen
      containers={containers}
      action="place"
      batchId={row.id}
      subtitle={`${row.reagent_name} · batch ${row.batch_number}`}
      onConfirm={confirm}
      onClose={() => onClose(changedRef.current)}
    >
      {batch && (
        <div style={{ marginTop: '14px', padding: '12px 14px', borderRadius: '10px', background: '#fffff0', border: '1px solid #ecc94b', fontSize: '13px', color: '#744210' }}>
          <div>This batch is not split into bottles yet. It will be split when you press Place.</div>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '8px', fontWeight: 600 }}>
            One bottle holds
            <input type="number" min="0" step="any" value={size} onChange={e => setSize(e.target.value)}
              disabled={known || !!createdRef.current} aria-label="Quantity in one bottle"
              style={{ width: '110px', height: '36px', padding: '0 8px', fontSize: '16px', border: '1px solid #cbd5e0', borderRadius: '8px', boxSizing: 'border-box' }} />
            {batch.unit}
            <span style={{ fontWeight: 400 }}>
              {tooMany ? `makes more than ${MAX_BOTTLES} bottles` : `${batch.quantity} ${batch.unit} = ${count} bottle${count === 1 ? '' : 's'}`}
            </span>
          </label>
          {!known && <div style={{ marginTop: '6px' }}>The size is not recorded. If there are several bottles, enter the size of one.</div>}
        </div>
      )}
    </PlacementModal>
  );
};

export default PlaceBatchModal;
