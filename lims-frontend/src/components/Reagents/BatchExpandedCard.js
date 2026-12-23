// components/Reagents/BatchExpandedCard.js
// Expanded batch card: Details | Grouped Containers | Usage bar

import React, { useEffect, useState } from 'react';
import Button from '../Button';
import { UseIcon } from './icons';
import { getCompatibleUnits, convertQuantity } from '../../utils/units';
import ConfirmAction from '../ConfirmAction';
import EmptyBottleAction from '../EmptyBottleAction';
import { api } from '../../services/api';
import { DataMatrixIcon } from '../labels/LabelIcons';
import {
  EditIcon,
  TrashIcon,
  ClockIcon,
  CalendarIcon,
} from '../Icons';

/** Expired by status, or expiry date already passed (status is refreshed hourly) */
export const isBatchExpired = (batch) =>
  batch.status === 'expired' ||
  (!!batch.expiry_date && new Date(batch.expiry_date) <= new Date());

/** Within `days` of expiry (and not yet expired) */
const isBatchExpiringSoon = (batch, days = 30) =>
  !!batch.expiry_date && !isBatchExpired(batch) &&
  new Date(batch.expiry_date) <= new Date(Date.now() + days * 86400000);

// ==================== HELPERS ====================

const extractQty = (container) => {
  if (!container) return 0;
  const q = container.quantity ?? container.container_quantity;
  return typeof q === 'object' && q !== null ? Number(q.parsedValue || 0) : Number(q || 0);
};

const getStatus = (c) => c.container_status ?? c.status ?? 'full';

// ==================== DETAIL ROW ====================

// Desktop: one line, long values end with an ellipsis (full text on hover).
// Phone (wrap): long values wrap instead, nothing is cut off.
const DetailRow = ({ label, value, color, wrap = false }) => (
  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', padding: '4px 0', borderBottom: '1px solid #f7fafc' }}>
    <span style={{ color: '#718096', fontSize: '0.8rem', flexShrink: 0, whiteSpace: 'nowrap' }}>{label}</span>
    <span
      title={!wrap && typeof value === 'string' ? value : undefined}
      style={{
        color: color || '#1a365d', fontSize: '0.8rem', fontWeight: '500', textAlign: 'right', minWidth: 0,
        ...(wrap
          ? { overflowWrap: 'anywhere' }
          : { maxWidth: '60%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
      }}
    >
      {value || '—'}
    </span>
  </div>
);

// ==================== GROUPING LOGIC ====================

const groupContainers = (containers) => {
  const map = new Map();

  for (const c of containers) {
    const posId = c.position_id || '__unplaced__';
    const status = getStatus(c);
    const opened = c.is_opened ? 'opened' : 'sealed';
    const key = `${posId}|${status}|${opened}`;

    if (!map.has(key)) {
      map.set(key, {
        key,
        positionId: c.position_id || null,
        positionName: c.position_name || null,
        roomName: c.room_name || null,
        roomColor: c.room_color || null,
        zoneName: c.zone_name || null,
        status,
        isOpened: c.is_opened,
        count: 0,
        totalQty: 0,
        containers: [],
      });
    }

    const group = map.get(key);
    group.count += 1;
    group.totalQty += extractQty(c);
    group.containers.push(c);
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.positionId && !b.positionId) return -1;
    if (!a.positionId && b.positionId) return 1;
    if (a.isOpened && !b.isOpened) return -1;
    if (!a.isOpened && b.isOpened) return 1;
    return (a.roomName || '').localeCompare(b.roomName || '');
  });
};

// ==================== GROUP STATUS BADGE ====================

const GroupBadge = ({ status, isOpened }) => {
  const colors = {
    full: { bg: '#c6f6d5', text: '#22543d' },
    partial: { bg: '#fefcbf', text: '#744210' },
    empty: { bg: '#fed7d7', text: '#822727' },
    disposed: { bg: '#e2e8f0', text: '#718096' },
  };
  const c = colors[status] || colors.full;
  const label = status === 'empty' ? 'Empty' : status === 'disposed' ? 'Disposed' : isOpened ? 'Opened' : 'Sealed';
  const icon = status === 'empty' ? '∅' : status === 'disposed' ? '🗑' : isOpened ? '⊙' : '🔒';

  return (
    <span style={{
      fontSize: '11px', padding: '2px 8px', borderRadius: '4px',
      background: c.bg, color: c.text, fontWeight: '600',
      display: 'inline-flex', alignItems: 'center', gap: '4px',
    }}>
      {icon} {label}
    </span>
  );
};

// ==================== GROUPED CONTAINER LIST ====================

const GroupedContainerList = ({ batch, containers, loading, onSplit, onRefresh, onPlaceContainer, onMoveContainer, canStock = false, onChanged, isMobile = false }) => {
  if (loading) {
    return <div style={{ fontSize: '0.8rem', color: '#a0aec0', padding: '8px 0' }}>Loading containers...</div>;
  }

  if (!containers || containers.length === 0) {
    return (
      <div style={{ padding: '8px 0' }}>
        <div style={{ fontSize: '0.8rem', color: '#a0aec0', marginBottom: '8px' }}>
          No containers yet.
        </div>
        {batch.pack_size && batch.pack_size > 0 && (
          <Button
            size="small"
            variant="secondary"
            onClick={() => onSplit(batch.id, batch.pack_size)}
            style={{ fontSize: '11px' }}
          >
            Split into {Math.ceil(batch.quantity / batch.pack_size)} containers ({batch.pack_size} {batch.unit} each)
          </Button>
        )}
      </div>
    );
  }

  const activeContainers = containers.filter(c => getStatus(c) !== 'empty' && getStatus(c) !== 'disposed');
  const empties = containers.filter(c => getStatus(c) === 'empty');
  const emptyCount = empties.length;
  const disposedCount = containers.filter(c => getStatus(c) === 'disposed').length;

  const groups = groupContainers(activeContainers);
  const allUnplaced = activeContainers.filter(c => !c.position_id && !c.placement_id);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
      {/* Place All Unplaced button */}
      {allUnplaced.length > 1 && onPlaceContainer && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          gap: '6px', flexWrap: 'wrap',
          padding: '6px 10px', borderRadius: '8px',
          background: '#fffff0', border: '1px solid #ecc94b',
          fontSize: '0.8rem',
        }}>
          <span style={{ color: '#744210', fontWeight: '500' }}>
            ⚠ {allUnplaced.length} containers not placed
          </span>
          <Button
            size="small" variant="primary"
            onClick={() => onPlaceContainer(batch.id, allUnplaced)}
            style={{ fontSize: '11px', padding: '3px 10px', height: 'auto' }}
          >
            Place all ({allUnplaced.length})
          </Button>
        </div>
      )}

      {groups.map((g) => {
        // Формируем полный путь: Комната / Зона / Полка
        const fullLocation = [g.roomName, g.zoneName, g.positionName]
          .filter(part => part && String(part).trim().length > 0)
          .join(' / ');

        return (
          <div
            key={g.key}
            style={{
              display: 'flex', alignItems: 'center', gap: isMobile ? '6px 8px' : '8px',
              flexWrap: isMobile ? 'wrap' : 'nowrap', minWidth: 0,
              padding: '6px 10px', borderRadius: '8px',
              background: g.status === 'empty' ? '#fafafa' : g.isOpened ? '#fffaf0' : '#f7fafc',
              border: g.isOpened ? '1px solid #fbd38d' : '1px solid #e2e8f0',
              fontSize: '0.8rem',
            }}
          >
            {/* Count */}
            <span style={{
              fontWeight: '700', fontSize: '0.85rem', color: '#2d3748',
              minWidth: '32px', display: 'flex', alignItems: 'center', gap: '2px',
            }}>
              📦 {g.count}
            </span>

            {/* Total quantity */}
            <span style={{ fontWeight: '500', minWidth: isMobile ? 0 : '70px', color: '#1a365d', whiteSpace: 'nowrap' }}>
              {g.totalQty.toFixed(1)} {batch.unit}
            </span>

            {/* Status badge */}
            <GroupBadge status={g.status} isOpened={g.isOpened} />

            {/* Location & Actions — on phones a full-width second line */}
            <div style={{
              display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0,
              ...(isMobile ? { flexBasis: '100%' } : { marginLeft: 'auto' }),
            }}>
              {g.positionId ? (
                <>
                  <span 
                    title={fullLocation} // Подсказка при наведении
                    style={{
                      fontSize: '11px', color: '#4a5568', background: '#edf2f7',
                      padding: '2px 8px', borderRadius: '4px',
                      display: 'inline-flex', alignItems: 'center', gap: '4px',
                      minWidth: 0, maxWidth: isMobile ? '100%' : '300px',
                      overflow: 'hidden',
                    }}
                  >
                    <span style={{
                      width: 7, height: 7, borderRadius: '50%',
                      background: g.roomColor || '#a0aec0', flexShrink: 0,
                    }} />
                    <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {fullLocation}
                    </span>
                  </span>
                  {onMoveContainer && (
                    <Button
                      size="small" variant="ghost"
                      onClick={() => onMoveContainer(batch.id, g.containers)}
                      style={{ fontSize: isMobile ? '12px' : '10px', padding: isMobile ? '4px 10px' : '2px 6px', height: 'auto', flexShrink: 0, whiteSpace: 'nowrap', marginLeft: isMobile ? 'auto' : undefined }}
                    >
                      Move {g.count > 1 ? `(${g.count})` : ''}
                    </Button>
                  )}
                </>
              ) : (
                <>
                  <span style={{ fontSize: '11px', color: '#cbd5e0', fontStyle: 'italic', whiteSpace: 'nowrap' }}>
                    not placed
                  </span>
                  {onPlaceContainer && (
                    <Button
                      size="small" variant="secondary"
                      onClick={() => onPlaceContainer(batch.id, g.containers)}
                      style={{ fontSize: isMobile ? '12px' : '10px', padding: isMobile ? '4px 10px' : '2px 6px', height: 'auto', flexShrink: 0, whiteSpace: 'nowrap', marginLeft: isMobile ? 'auto' : undefined }}
                    >
                      Place {g.count > 1 ? `(${g.count})` : ''}
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        );
      })}

      {/* Empty / disposed summary */}
      {(emptyCount > 0 || disposedCount > 0) && (
        <div style={{
          fontSize: '11px', color: '#a0aec0', padding: '4px 10px',
          display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap',
        }}>
          {emptyCount > 0 && <span>∅ {emptyCount} empty</span>}
          {emptyCount > 0 && canStock && (
            <ConfirmAction size="small" label="Dispose empty" confirmLabel="Dispose"
              question={`${emptyCount === 1 ? `Empty bottle #${empties[0].sequence_number} is` : `${emptyCount} empty bottles are`} thrown away?`}
              onConfirm={async () => { await api.disposeContainersBulk(empties.map(c => c.id)); onChanged?.(); }} />
          )}
          {disposedCount > 0 && <span>🗑 {disposedCount} disposed</span>}
        </div>
      )}
    </div>
  );
};
// ==================== USAGE BAR ====================

const UsageBar = ({
  batch,
  containers,
  getUsageInput,
  setUsageQuantity,
  handleQuantityUse,
  adjustQuantityByPack,
  usageLoading,
  usageSuccess,
  usageError,
  usageContainer,
  setUsageContainer,
  // Selected dispense unit (defaults to batch.unit, can be a compatible alternative)
  getUsageUnit,
  setUsageUnit,
  canStock = false,
  onBottleEmptied,
  isMobile = false,
}) => {
  // Phone: 40px controls (finger-sized), full-width rows
  const ctlH = isMobile ? '40px' : '30px';
  const available = batch.quantity - (batch.reserved_quantity || 0);
  const hasPackSize = batch.pack_size && batch.pack_size > 0;
  const input = getUsageInput(batch.id);
  const expired = isBatchExpired(batch);
  const [expiredReason, setExpiredReason] = useState('');
  const expiredReasonMissing = expired && expiredReason.trim().length === 0;
  const submitUse = () => {
    if (expiredReasonMissing) return;
    handleQuantityUse(batch, expired ? { expired_reason: expiredReason.trim() } : null);
  };

  // Countable units (pcs / шт / units …) only allow integer dispensing.
  // Avoids "2.01" when the unit is whole items.
  const isCountableUnit = batch.unit
    && ['pcs', 'шт', 'штук', 'units', 'unit', 'count', 'item', 'items']
        .includes(String(batch.unit).toLowerCase().trim());
  const isLoading = usageLoading[batch.id];
  const success = usageSuccess[batch.id];
  const error = usageError[batch.id];

  // Dispense unit: defaults to batch.unit. If it's a mass/volume unit,
  // user can pick a compatible alternative (e.g. 500 mL for a 1 L batch).
  const selectedUnit = getUsageUnit ? getUsageUnit(batch) : batch.unit;
  const compatibleUnits = getCompatibleUnits(batch.unit);
  const hasUnitChoice = compatibleUnits.length > 1 && setUsageUnit;

  // Max quantity displayed in the currently-selected unit
  const maxInSelectedUnit = selectedUnit !== batch.unit
    ? (convertQuantity(available, batch.unit, selectedUnit) ?? available)
    : available;

  const usableContainers = (containers || []).filter(
    c => getStatus(c) !== 'empty' && getStatus(c) !== 'disposed'
  );
  const hasMultipleContainers = usableContainers.length > 1;
  // Bottles of this batch stand in more than one place: the user has to say
  // which one is taken (same rule as in useBatchLogic.handleQuantityUse)
  const placeCount = new Set(
    usableContainers.map(c => c.position_id || c.placement_id || 'unplaced')
  ).size;
  const mustChooseContainer = hasMultipleContainers && placeCount > 1;

 
  // Selection can be empty, a single ID, or comma-separated IDs (sealed group).
  const selectedValue = usageContainer[batch.id];
  const selectedIds = selectedValue
    ? String(selectedValue).split(',').filter(Boolean)
    : [];
  const isGroupSelection = selectedIds.length > 1;

  const selectedContainer = selectedIds.length === 1
    ? usableContainers.find(c => c.id === selectedIds[0])
    : null;

  // Max for the input:
  //   single container → that container's qty
  //   group selection  → sum of group's container qtys
  //   no selection     → batch-wide available
  const maxQty = isGroupSelection
    ? usableContainers
        .filter(c => selectedIds.includes(c.id))
        .reduce((sum, c) => sum + extractQty(c), 0)
    : (selectedContainer ? extractQty(selectedContainer) : available);

  // The one bottle meant by the form, if it is clear which
  const oneBottle = selectedContainer || (usableContainers.length === 1 ? usableContainers[0] : null);

  // Backward-compat alias used in existing JSX below:
  const selectedId = selectedValue;

  const getFullLocation = (c) => {
    if (!c.room_name) return 'Not placed';
    return [c.room_name, c.zone_name, c.position_name]
      .filter(part => part && String(part).trim().length > 0)
      .join(' / ');
  };

  // Expired stock may still be fit for use: allowed with a mandatory reason.
  // Blocked only when depleted or nothing is left.
  const canDispense =
    ['available', 'low_stock', 'in_use', 'expired'].includes(batch.status) && available > 0;

  if (!canDispense) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: 1 }}>
        <span style={{ fontSize: '0.8rem', color: '#a0aec0' }}>
          {batch.status === 'depleted' ? 'Depleted' : 'Not available for use'}
        </span>
      </div>
    );
  }
const groupedOptions = usableContainers.reduce((acc, c) => {
    const loc = getFullLocation(c);
    if (!acc[loc]) acc[loc] = { opened: [], sealed: {} };

    const isOpened =
      c.is_opened === true || c.is_opened === 1 ||
      String(c.is_opened).toLowerCase() === 'true' ||
      c.container_status === 'partial';

    if (isOpened) {
      acc[loc].opened.push(c);
    } else {
      const qty = extractQty(c);
      const key = String(qty);
      if (!acc[loc].sealed[key]) {
        acc[loc].sealed[key] = {
          count: 0, firstId: c.id, firstSeq: c.sequence_number,
          qty: qty, unit: batch.unit,
          containerIds: [],   // NEW: track all IDs in this sealed-group
        };
      }
      acc[loc].sealed[key].count += 1;
      acc[loc].sealed[key].containerIds.push(c.id);   // NEW
    }
    return acc;
  }, {});

  return (
    // КЛЮЧЕВОЕ ИЗМЕНЕНИЕ: Убрали width: 100%, добавили flex: 1
    // Теперь UsageBar делит строку с кнопками Action, прижимая их вправо
    <div style={{ display: 'flex', flexDirection: 'column', gap: isMobile ? '8px' : '4px', flex: 1, minWidth: isMobile ? 0 : '300px', width: isMobile ? '100%' : undefined }}>
      
      {/* Expired batch: explicit reason required, recorded in usage log and audit */}
      {expired && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
          padding: '6px 8px', borderRadius: '6px',
          background: '#fffaf0', border: '1px solid #fbd38d',
        }}>
          <span style={{ fontSize: '12px', color: '#c05621', fontWeight: 600, whiteSpace: 'nowrap' }}>
            ⚠ Expired{batch.expiry_date ? ` ${new Date(batch.expiry_date).toLocaleDateString()}` : ''}
          </span>
          <input
            type="text"
            maxLength={500}
            value={expiredReason}
            onChange={(e) => setExpiredReason(e.target.value)}
            placeholder={isMobile ? 'Reason (required)' : 'Reason for using expired stock (required)'}
            style={{
              flex: 1, minWidth: '220px', height: '28px', padding: '0 8px', fontSize: '12px',
              border: '1px solid #fbd38d', borderRadius: '6px', background: 'white',
            }}
          />
        </div>
      )}

      {/* Строка с элементами управления */}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'flex-start', // Прижали всё влево
        gap: '12px', flexWrap: 'wrap'
      }}>
        
        {/* Выбор контейнера */}
        <div style={{ width: isMobile ? '100%' : '320px', maxWidth: '100%', flexShrink: 1 }}>
          {hasMultipleContainers && (
            <select
              value={selectedId || ''}
              onChange={(e) => setUsageContainer(prev => ({ ...prev, [batch.id]: e.target.value || null }))}
              style={{
                height: ctlH, fontSize: '12px', padding: '0 6px',
                border: '1px solid #e2e8f0', borderRadius: '6px',
                background: 'white', color: '#2d3748', textOverflow: 'ellipsis',
                width: '100%',
              }}
            >
              <option value="">{mustChooseContainer ? 'Select container (required)…' : 'Select container...'}</option>
              {Object.entries(groupedOptions).map(([location, data]) => (
                <optgroup key={location} label={location} style={{ fontStyle: 'normal', fontWeight: '700', color: '#1a202c' }}>
                  {data.opened.map(c => (
                    <option key={c.id} value={c.id} style={{ fontWeight: '400', paddingLeft: '10px' }}>
                      #{c.sequence_number} — {extractQty(c).toFixed(1)} {batch.unit} (opened) · {location}
                    </option>
                  ))}
                 {Object.values(data.sealed).map(g => (
                    <option
                      key={g.firstId}
                      // Group selection: comma-separated container IDs.
                      // For groups of 1, this is just the single ID (backward compatible).
                      value={g.containerIds.join(',')}
                      style={{ fontWeight: '400', paddingLeft: '10px' }}
                    >
                      {g.count > 1
                        ? `${g.count} × ${g.qty.toFixed(1)} ${g.unit} (sealed) — pool of ${(g.count * g.qty).toFixed(1)} ${g.unit} · ${location}`
                        : `#${g.firstSeq} — ${g.qty.toFixed(1)} ${g.unit} (sealed) · ${location}`}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          )}

          {usableContainers.length === 1 && (
            <span style={{
              fontSize: '11px', color: '#4a5568', background: '#edf2f7',
              padding: '4px 8px', borderRadius: '6px', whiteSpace: 'nowrap',
              display: 'inline-flex', alignItems: 'center', gap: '5px',
              maxWidth: '100%', overflow: 'hidden',
            }}>
              #{usableContainers[0].sequence_number}
              {usableContainers[0].room_name && (
                <>
                  <span style={{
                    width: 7, height: 7, borderRadius: '50%', flexShrink: 0,
                    background: usableContainers[0].room_color || '#a0aec0',
                  }} />
                  <span style={{ fontWeight: '500', color: '#2d3748', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {getFullLocation(usableContainers[0])}
                  </span>
                </>
              )}
              <span style={{ color: '#718096', flexShrink: 0 }}>
                ({extractQty(usableContainers[0]).toFixed(1)} {batch.unit})
              </span>
            </span>
          )}
        </div>

        {/* Группа: Степпер + Ввод + Кнопка */}
        {/* Phone: one full-width row; if the pack stepper does not fit, it
            wraps as a whole and the amount field stays with the Use button */}
        <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? '6px' : '4px', flexShrink: 0, ...(isMobile ? { width: '100%', flexWrap: 'wrap' } : {}) }}>
          
          {hasPackSize && (
            <div style={{
              display: 'flex', alignItems: 'center', border: '1px solid #e2e8f0',
              borderRadius: '6px', overflow: 'hidden', height: ctlH, background: 'white',
            }}>
              <button
                type="button"
                onClick={() => adjustQuantityByPack(batch.id, batch.pack_size, 'down', maxQty)}
                disabled={isLoading || (parseFloat(input.quantity) || 0) <= 0}
                style={{
                  width: isMobile ? '36px' : '26px', height: '100%', border: 'none', background: '#edf2f7',
                  cursor: 'pointer', fontSize: '14px', color: '#4a5568',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  borderRight: '1px solid #e2e8f0',
                }}
              >−</button>
              <span style={{ padding: isMobile ? '0 6px' : '0 8px', fontSize: '12px', color: '#2d3748', fontWeight: '600', whiteSpace: 'nowrap' }}>
                {Math.floor((parseFloat(input.quantity) || 0) / batch.pack_size)} pcs
              </span>
              <button
                type="button"
                onClick={() => adjustQuantityByPack(batch.id, batch.pack_size, 'up', maxQty)}
                disabled={isLoading || (parseFloat(input.quantity) || 0) >= maxQty}
                style={{
                  width: isMobile ? '36px' : '26px', height: '100%', border: 'none', background: '#edf2f7',
                  cursor: 'pointer', fontSize: '14px', color: '#4a5568',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  borderLeft: '1px solid #e2e8f0',
                }}
              >+</button>
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? '6px' : '3px', ...(isMobile ? { flex: '1 1 190px', minWidth: 0 } : {}) }}>
            <div style={{ display: 'flex', alignItems: 'center', position: 'relative', ...(isMobile ? { flex: 1, minWidth: 0 } : {}) }}>
             <input
                type="number"
                // Countable units take whole numbers; any other amount may be
                // fractional (step="any", otherwise the browser rejects 0.005 g).
                step={isCountableUnit ? '1' : 'any'}
                min={isCountableUnit ? '1' : '0'}
                value={input.quantity}
                onChange={(e) => setUsageQuantity(batch.id, e.target.value)}
                onBlur={(e) => {
                  // Defensive: if user typed a fractional value for a countable unit,
                  // round it down to an integer on blur (HTML step="1" only governs
                  // the spinner, not manual typing).
                  if (isCountableUnit && e.target.value !== '') {
                    const n = parseFloat(e.target.value);
                    if (Number.isFinite(n)) {
                      const rounded = Math.max(1, Math.floor(n));
                      if (String(rounded) !== e.target.value) {
                        setUsageQuantity(batch.id, String(rounded));
                      }
                    }
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') { e.preventDefault(); submitUse(); }
                }}
                placeholder={`${Number(maxInSelectedUnit).toFixed(Number.isInteger(maxInSelectedUnit) ? 0 : 2)}`}
                disabled={isLoading}
                style={{
                  width: isMobile ? '100%' : '95px', minWidth: isMobile ? '64px' : undefined, height: ctlH,
                  boxSizing: 'border-box',
                  padding: hasUnitChoice ? '0 8px' : '0 24px 0 8px',
                  border: error ? '1px solid #e53e3e' : '1px solid #e2e8f0',
                  borderRadius: '6px', fontSize: '13px', textAlign: 'right', fontWeight: '500',
                }}
              /> 
              {!hasUnitChoice && (
                <span style={{
                  fontSize: '11px', color: '#718096', position: 'absolute', right: '6px',
                  fontWeight: '600', pointerEvents: 'none'
                }}>
                  {batch.unit}
                </span>
              )}
            </div>

            {/* Unit selector — shown only for convertible (mass/volume) batches */}
            {hasUnitChoice && (
              <select
                value={selectedUnit}
                onChange={(e) => setUsageUnit(batch.id, e.target.value)}
                disabled={isLoading}
                title="Dispense unit"
                style={{
                  height: ctlH, padding: '0 4px', fontSize: '12px',
                  border: '1px solid #e2e8f0', borderRadius: '6px',
                  background: 'white', color: '#4a5568',
                  cursor: isLoading ? 'not-allowed' : 'pointer',
                }}
              >
                {compatibleUnits.map(u => (
                  <option key={u} value={u}>{u}</option>
                ))}
              </select>
            )}

           <Button
              size="small"
              variant="primary"
              onClick={submitUse}
              // Enabled whenever a positive quantity is entered (and, for an
              // expired batch, a reason is given). With no container selected the
              // server auto-distributes across containers (opened first).
              disabled={isLoading || !input.quantity || expiredReasonMissing || (mustChooseContainer && !selectedId)}
              icon={<UseIcon size={14} />}
              style={{ backgroundColor: expired ? '#dd6b20' : '#38a169', height: ctlH, padding: '0 12px', flexShrink: 0 }}
              title={expiredReasonMissing
                ? 'Enter a reason to use expired stock'
                : (mustChooseContainer && !selectedId
                  ? 'Select the container first'
                  : (hasMultipleContainers && !selectedId
                    ? 'No container selected: opened bottles are used first'
                    : undefined))}
            >
              {isLoading ? '...' : 'Use'}
            </Button> 
          </div>
        </div>
      </div>

      {canStock && oneBottle && (
        <div>
          <EmptyBottleAction key={oneBottle.id} id={oneBottle.id} number={oneBottle.sequence_number} quantity={extractQty(oneBottle)} unit={batch.unit}
            size="small" onDone={(text) => onBottleEmptied?.(batch.id, text)} />
        </div>
      )}

      {/* Visible text, not a tooltip: phones have no hover */}
      {hasMultipleContainers && !success && !error && (
        <div style={{ paddingLeft: '4px', fontSize: '12px', color: mustChooseContainer && !selectedId ? '#c05621' : '#718096' }}>
          {selectedId
            ? `From: ${[...new Set(usableContainers.filter(c => selectedIds.includes(c.id)).map(getFullLocation))].join('; ')}`
            : (mustChooseContainer
              ? `This batch is stored in ${placeCount} places. Select the container you are taking from.`
              : 'No container selected: opened bottles are used first.')}
        </div>
      )}

      {/* Уведомления */}
      {(success || error) && (
        <div style={{ paddingLeft: '4px' }}>
          {success && <span style={{ color: '#38a169', fontSize: '12px', fontWeight: '600' }}>✓ {success}</span>}
          {error && <span style={{ color: '#e53e3e', fontSize: '12px' }} title={error}>⚠ {error}</span>}
        </div>
      )}
    </div>
  );
};

// ==================== BATCH EXPANDED CARD ====================

const BatchExpandedCard = ({
  batch, reagent, rooms, canEdit, canDeleteBatch, canStock, onBottleEmptied,
  containers, containersLoading, loadContainers, splitBatch,
  onPlaceContainer, onMoveContainer,
  getUsageInput, setUsageQuantity, handleQuantityUse, adjustQuantityByPack,
  usageLoading, usageSuccess, usageError, usageContainer, setUsageContainer,
  getUsageUnit, setUsageUnit,
  onEdit, onDelete, onHistory, onRefresh, onRequalify, onLabels,
  isMobile = false,
}) => {
  const available = batch.quantity - (batch.reserved_quantity || 0);
  const hasPackSize = batch.pack_size && batch.pack_size > 0;

  useEffect(() => {
    if (loadContainers) loadContainers(batch.id);
  }, [batch.id, loadContainers]);

  const bottlesChanged = () => { if (loadContainers) loadContainers(batch.id); if (onRefresh) onRefresh(); };

  const batchContainers = containers || [];
  // Bottles in use: used-up and thrown-away ones were opened too, but do not count
  const inUse = batchContainers.filter(c => getStatus(c) !== 'empty' && getStatus(c) !== 'disposed');
  const containerCount = batch.container_count ?? inUse.length;
  const openedCount = batch.opened_count ?? inUse.filter(c => c.is_opened).length;

  return (
    <div style={{
      margin: '0 0 8px 0', padding: isMobile ? '12px' : '16px', backgroundColor: '#fff',
      borderRadius: '0 0 10px 10px', border: '1px solid #d0d8e4',
      borderTop: '2px solid #3182ce', animation: 'slideDown 0.15s ease-out',
    }}>
      {/* minmax(0, 1fr): a long container row must not widen the column
          past the screen (that clipped the Details values on phones) */}
      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(2, minmax(0, 1fr))', gap: isMobile ? '14px' : '20px', marginBottom: '16px' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: '0.75rem', fontWeight: '700', color: '#718096', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '8px' }}>
            Details
          </div>
          <DetailRow wrap={isMobile} label="Supplier" value={batch.supplier} />
          <DetailRow wrap={isMobile} label="Manufacturer" value={batch.manufacturer || reagent.manufacturer} />
          <DetailRow wrap={isMobile} label="Catalog #" value={batch.cat_number} />
          <DetailRow wrap={isMobile} label="Pack Size" value={hasPackSize ? `${batch.pack_size} ${batch.unit}` : null} />
          <DetailRow wrap={isMobile} label="Containers" value={containerCount > 0 ? `${containerCount} (${openedCount} opened)` : null} />
          <DetailRow wrap={isMobile} label="Reserved" value={(batch.reserved_quantity || 0) > 0 ? `${batch.reserved_quantity} ${batch.unit}` : null} color={(batch.reserved_quantity || 0) > 0 ? '#dd6b20' : undefined} />
          <DetailRow wrap={isMobile} label="Available" value={`${available} ${batch.unit}`} color={available > 0 ? '#38a169' : '#e53e3e'} />
          <DetailRow wrap={isMobile} label="Received" value={batch.received_date ? new Date(batch.received_date).toLocaleDateString() : null} />
          {batch.notes && <DetailRow wrap={isMobile} label="Notes" value={batch.notes} />}
        </div>

        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: '0.75rem', fontWeight: '700', color: '#718096', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '8px' }}>
            Containers
          </div>
          <GroupedContainerList
            batch={batch} containers={batchContainers} loading={containersLoading}
            onSplit={splitBatch} onRefresh={onRefresh}
            onPlaceContainer={onPlaceContainer} onMoveContainer={onMoveContainer}
            canStock={canStock} onChanged={bottlesChanged}
            isMobile={isMobile}
          />
        </div>
      </div>

      {/* КЛЮЧЕВОЕ ИЗМЕНЕНИЕ: alignItems: 'flex-start' чтобы элементы не растягивались по вертикали */}
      <div style={{
        display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start',
        paddingTop: '12px', borderTop: '1px solid #e2e8f0', flexWrap: 'wrap', gap: '16px',
      }}>
        <UsageBar
          batch={batch} containers={batchContainers}
          getUsageInput={getUsageInput} setUsageQuantity={setUsageQuantity}
          handleQuantityUse={handleQuantityUse} adjustQuantityByPack={adjustQuantityByPack}
          usageLoading={usageLoading} usageSuccess={usageSuccess} usageError={usageError}
          usageContainer={usageContainer} setUsageContainer={setUsageContainer}
          getUsageUnit={getUsageUnit} setUsageUnit={setUsageUnit}
          canStock={canStock} onBottleEmptied={onBottleEmptied}
          isMobile={isMobile}
        />
        <div style={{ display: 'flex', gap: '6px', flexShrink: 0, flexWrap: 'wrap', ...(isMobile ? { width: '100%' } : {}) }}>
          <Button size="small" variant="ghost" onClick={() => onHistory(batch)} icon={<ClockIcon size={14} />}>History</Button>
          {onLabels && batch.status !== 'depleted' && (
            <Button size="small" variant="secondary" onClick={() => onLabels(batch)} icon={<DataMatrixIcon size={14} />}
              title="Print Data Matrix labels for the bottles of this batch">
              Labels
            </Button>
          )}
          {canEdit && onRequalify && batch.status !== 'depleted' && (isBatchExpired(batch) || isBatchExpiringSoon(batch)) && (
            <Button
              size="small"
              variant="secondary"
              onClick={() => onRequalify(batch)}
              icon={<CalendarIcon size={14} />}
              title="Batch was checked and is fit for use: set a new expiry/retest date"
            >
              Extend expiry
            </Button>
          )}
          {canEdit && <Button size="small" variant="secondary" onClick={() => onEdit(batch)} icon={<EditIcon size={14} />}>Edit</Button>}
          {canDeleteBatch && <Button size="small" variant="danger" onClick={() => onDelete(batch)} icon={<TrashIcon size={14} />}>Delete</Button>}
        </div>
      </div>
    </div>
  );
};

export default BatchExpandedCard;