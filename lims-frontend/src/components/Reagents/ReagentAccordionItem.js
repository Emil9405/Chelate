// components/Reagents/ReagentAccordionItem.js
// Compact batch rows → click → BatchExpandedCard with containers
// v2: использует PlacementModal для размещения контейнеров

import React, { useState } from 'react';
import Loading from '../Loading';
import Badge from '../Badge';
import Button from '../Button';
import { useRooms } from '../hooks/useRooms';
import { formatQuantity } from '../../utils/units';
import { accordionStyles } from './styles';
import { PrinterIcon } from './icons';
import useBatchLogic from './useBatchLogic';
import PlacementModal from './PlacementModal';
import BatchExpandedCard from './BatchExpandedCard';
import LabelPrintModal from '../labels/LabelPrintModal';

import {
  CreateBatchModal,
  EditBatchModal,
  UsageHistoryModal,
  PrintStickerModal,
  RequalifyBatchModal
} from '../Modals';

import {
  ChevronRightIcon,
  EyeIcon,
  EditIcon,
  TrashIcon,
  PlusIcon,
  FlaskIcon,
  ClockIcon,
  DatabaseIcon
} from '../Icons';

// Sticker printing moved to Reagents → Tools → Print stickers (any reagents at
// once). The per-row buttons are switched off, not removed: set to true to
// bring them back.
const ROW_STICKER_PRINT = false;

// ==================== HELPERS ====================

const getExpiryStatus = (expiryDate) => {
  if (!expiryDate) return { style: {}, text: 'N/A' };
  const expiry = new Date(expiryDate);
  const now = new Date();
  const daysUntilExpiry = Math.ceil((expiry - now) / (1000 * 60 * 60 * 24));

  if (daysUntilExpiry < 0) {
    return { style: accordionStyles.expiryDanger, text: `Expired ${Math.abs(daysUntilExpiry)}d ago` };
  } else if (daysUntilExpiry <= 30) {
    return { style: accordionStyles.expiryWarning, text: `${daysUntilExpiry}d left` };
  } else {
    return { style: accordionStyles.expiryOk, text: expiry.toLocaleDateString() };
  }
};

const getStatusBadge = (status) => {
  const variants = {
    'available': 'success',
    'reserved': 'warning',
    'depleted': 'danger',
    'expired': 'danger',
    'low_stock': 'warning',
  };
  return <Badge variant={variants[status] || 'default'}>{status}</Badge>;
};

// Безопасное извлечение значения (на случай, если бэкенд отдает объект { parsedValue: 123 })
const getSafeValue = (val) => {
  if (typeof val === 'object' && val !== null) {
    return val.parsedValue !== undefined ? val.parsedValue : '';
  }
  return val;
};

// ==================== COMPACT CONTAINERS INDICATOR ====================

const CompactContainers = ({ batch }) => {
  const count = batch.container_count || batch.pack_count || 0;
  const opened = batch.opened_count || 0;
  const placed = batch.placed_count || 0;

  if (count === 0) {
    return <span style={{ fontSize: '11px', color: '#cbd5e0' }}>—</span>;
  }

  return (
    <span style={{
      fontSize: '11px', color: '#4a5568', display: 'inline-flex',
      alignItems: 'center', gap: '4px',
    }}>
      <span style={{ fontWeight: '600' }}>{count}</span>
      <span style={{ color: '#a0aec0' }}>
        ({opened > 0 ? `${opened}⊙` : 'sealed'})
      </span>
      {placed < count && (
        <span style={{ color: '#e53e3e', fontSize: '10px' }}>
          {count - placed} unplaced
        </span>
      )}
    </span>
  );
};

// ==================== COMPACT ROOMS INDICATOR ====================

// Парсит location_summary вида "Room1 → Zone1 → Pos1, Room2 → Zone2 → Pos2"
// и возвращает уникальные имена комнат
const extractRoomNames = (locationSummary) => {
  if (!locationSummary || typeof locationSummary !== 'string') return [];
  const names = locationSummary
    .split(',')
    .map(entry => entry.trim().split('→')[0].trim())
    .filter(Boolean);
  return Array.from(new Set(names));
};

const CompactRooms = ({ batch, rooms }) => {
  const roomNames = extractRoomNames(batch.location_summary);

  if (roomNames.length === 0) {
    return <span style={{ fontSize: '11px', color: '#cbd5e0' }}>—</span>;
  }

  const roomMap = new Map((rooms || []).map(r => [r.name, r]));

  return (
    <div style={{
      display: 'flex', flexWrap: 'wrap', gap: '4px',
      alignItems: 'center', minWidth: 0,
    }}>
      {roomNames.map(name => {
        const room = roomMap.get(name);
        const color = room?.color || '#718096';
        return (
          <span
            key={name}
            title={name}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              padding: '2px 8px',
              fontSize: '11px',
              fontWeight: '600',
              color: '#2d3748',
              backgroundColor: `${color}1a`,
              border: `1px solid ${color}66`,
              borderRadius: '10px',
              maxWidth: '140px',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            <span style={{
              width: '6px', height: '6px', borderRadius: '50%',
              backgroundColor: color, flexShrink: 0,
            }} />
            {name}
          </span>
        );
      })}
    </div>
  );
};

// ==================== COMPACT BATCH ROW ====================

const CompactBatchRow = ({ batch, isActive, onClick, rooms, isMobile }) => {
  const [isHovered, setIsHovered] = useState(false);
  const expiryStatus = getExpiryStatus(batch.expiry_date);
  
  // Защита от объекта quantity
  const displayQuantity = getSafeValue(batch.quantity);
  // A depleted batch has 0 left: show how much of it was used instead
  const isDepleted = batch.status === 'depleted';
  const usedQty = isDepleted
    ? (batch.used_quantity ?? Math.max((Number(batch.original_quantity) || 0) - (Number(displayQuantity) || 0), 0))
    : null;
  const fmtUsed = (n) => Math.round(Number(n) * 1000) / 1000;
  const quantityCell = isDepleted
    ? <span title="Depleted: total amount used">used {fmtUsed(usedQty)} {batch.unit}</span>
    : <>{displayQuantity} {batch.unit}</>;

  if (isMobile) {
    // Phone: two-line card instead of an 8-column grid row
    return (
      <div
        onClick={onClick}
        style={{
          ...accordionStyles.batchRow,
          ...(isActive ? accordionStyles.batchRowActive : {}),
          display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: '6px',
          padding: '12px', minHeight: '56px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
          <span style={{ ...accordionStyles.batchValue, fontWeight: 700, flex: 1, minWidth: 0 }}>{batch.batch_number}</span>
          {getStatusBadge(batch.status)}
          <span style={{ ...accordionStyles.batchChevron, transform: isActive ? 'rotate(180deg)' : 'rotate(0deg)', width: '20px' }}>▼</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '0.8rem' }}>
          <span style={{ ...accordionStyles.batchValue, fontWeight: 600 }}>{quantityCell}</span>
          <CompactContainers batch={batch} />
          <span style={{ ...expiryStatus.style, marginLeft: 'auto' }}>{expiryStatus.text}</span>
        </div>
        {batch.location_summary && <CompactRooms batch={batch} rooms={rooms} />}
      </div>
    );
  }

  return (
    <div
      style={{
        ...accordionStyles.batchRow,
        ...(isActive ? accordionStyles.batchRowActive : {}),
        ...(isHovered && !isActive ? accordionStyles.batchRowHover : {}),
      }}
      onClick={onClick}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      {/* Batch # */}
      <div style={{ ...accordionStyles.batchValue, fontWeight: '600' }}>
        {batch.batch_number}
      </div>

      {/* Quantity */}
      <div style={{ ...accordionStyles.batchValue, ...(isDepleted ? { color: '#718096' } : null) }}>
        {quantityCell}
      </div>

      {/* Status */}
      <div>{getStatusBadge(batch.status)}</div>

      {/* Manufacturer */}
      <div style={{ ...accordionStyles.batchValue, color: '#718096', fontSize: '0.8rem' }}>
        {batch.manufacturer || '—'}
      </div>

      {/* Containers (replaced Location) */}
      <div><CompactContainers batch={batch} /></div>

      {/* Rooms — где находится этот батч */}
      <div style={{ minWidth: 0, overflow: 'hidden' }}>
        <CompactRooms batch={batch} rooms={rooms} />
      </div>

      {/* Expiry */}
      <div style={{ ...expiryStatus.style, fontSize: '0.8rem' }}>{expiryStatus.text}</div>

      {/* Chevron */}
      <div style={{
        ...accordionStyles.batchChevron,
        transform: isActive ? 'rotate(180deg)' : 'rotate(0deg)',
      }}>
        ▼
      </div>
    </div>
  );
};

// ==================== MAIN COMPONENT ====================

const ReagentAccordionItem = ({
  reagent,
  isExpanded,
  onToggle,
  onAction,
  onReagentsRefresh,
  canEdit,
  canDelete,
  canDeleteBatch,
  canStock = false, // write-offs, placing, empty bottles (edit_batch)
  isMobile = false,
}) => {
  const [isHovered, setIsHovered] = useState(false);
  const [expandedBatchId, setExpandedBatchId] = useState(null);
  const [labelBatch, setLabelBatch] = useState(null);
  const { rooms } = useRooms();

  const logic = useBatchLogic(reagent.id, isExpanded, onReagentsRefresh);

  const toggleBatch = (batchId) => {
    setExpandedBatchId(prev => prev === batchId ? null : batchId);
  };

  const handlePrintClick = async (e) => {
    e.stopPropagation();
    if (logic.batches.length === 0) {
      await logic.loadBatches();
    }
    logic.setShowPrintModal(true);
  };

  const stockText = reagent.total_display || formatQuantity(reagent.total_quantity, reagent.primary_unit) || '—';
  const stockColor = reagent.total_display === 'No stock' ? '#e53e3e' : '#38a169';

  // Phone: card with name + stock on top, formula/CAS/status below, icon actions
  const iconAction = { minWidth: '40px', height: '40px', padding: '0 10px', justifyContent: 'center' };
  const mobileHeader = (
    <div onClick={onToggle} style={{ padding: '12px', cursor: 'pointer', userSelect: 'none' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
        <div style={{
          ...accordionStyles.expandIcon, width: '32px', height: '32px', marginTop: '1px',
          transform: isExpanded ? 'rotate(90deg)' : 'rotate(0deg)'
        }}>
          <ChevronRightIcon size={16} color="#3182ce" />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px' }}>
            <div style={{ fontWeight: 700, color: '#1a365d', fontSize: '1rem', flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
              {reagent.name}
            </div>
            <div style={{ fontWeight: 700, color: stockColor, fontSize: '0.9rem', whiteSpace: 'nowrap' }}>{stockText}</div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '4px', fontSize: '0.8rem', color: '#718096' }}>
            {reagent.formula && <span>{reagent.formula}</span>}
            {reagent.cas_number && <span>CAS {reagent.cas_number}</span>}
            <Badge variant={reagent.status === 'active' ? 'success' : 'warning'}>{reagent.status || 'Unknown'}</Badge>
            {reagent.visibility === 'hidden' && <span style={{ fontSize: '10px', fontWeight: 700, color: '#4a5568' }}>HIDDEN</span>}
          </div>
        </div>
      </div>
      <div style={{ display: 'flex', gap: '6px', marginTop: '10px', paddingLeft: '42px', flexWrap: 'wrap' }} onClick={e => e.stopPropagation()}>
        <Button size="small" variant="ghost" onClick={() => onAction('view', reagent)} icon={<EyeIcon size={16} />} style={iconAction}>View</Button>
        {ROW_STICKER_PRINT && <Button size="small" variant="secondary" onClick={handlePrintClick} icon={<PrinterIcon size={16} />} style={iconAction} title="Print Stickers" aria-label="Print Stickers" />}
        {canEdit && <Button size="small" variant="primary" onClick={() => onAction('edit', reagent)} icon={<EditIcon size={16} />} style={iconAction} title="Edit" aria-label="Edit" />}
        {canDelete && <Button size="small" variant="danger" onClick={() => onAction('delete', reagent)} icon={<TrashIcon size={16} />} style={iconAction} title="Delete" aria-label="Delete" />}
      </div>
    </div>
  );

  return (
    <div style={accordionStyles.container}>
      {/* ===== Reagent Header ===== */}
      {isMobile ? mobileHeader : (
      <div
        style={{ ...accordionStyles.header, ...(isHovered ? accordionStyles.headerHover : {}) }}
        onClick={onToggle}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
      >
        <div style={{
          ...accordionStyles.expandIcon,
          transform: isExpanded ? 'rotate(90deg)' : 'rotate(0deg)'
        }}>
          <ChevronRightIcon size={16} color="#3182ce" />
        </div>

        <div style={accordionStyles.reagentInfo}>
          <div style={accordionStyles.reagentName} title={reagent.name}>{reagent.name}</div>
          <div style={accordionStyles.reagentField} title={reagent.formula}>{reagent.formula || '—'}</div>
          <div style={accordionStyles.reagentField}>{reagent.molecular_weight || '—'}</div>
          <div style={accordionStyles.reagentField} title={reagent.cas_number}>{reagent.cas_number || '—'}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
            <Badge variant={reagent.status === 'active' ? 'success' : 'warning'}>
              {reagent.status || 'Unknown'}
            </Badge>
            {reagent.visibility === 'hidden' && (
              <span
                title="This reagent is hidden from the default list"
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: '3px',
                  padding: '2px 6px', fontSize: '10px', fontWeight: 700,
                  color: '#4a5568', backgroundColor: '#edf2f7',
                  border: '1px solid #cbd5e0', borderRadius: '6px',
                  textTransform: 'uppercase', letterSpacing: '0.03em',
                }}
              >
                👁︎ Hidden
              </span>
            )}
          </div>
          <div style={{
            ...accordionStyles.reagentField,
            color: reagent.total_display === 'No stock' ? '#e53e3e' : '#38a169',
            fontWeight: '600'
          }}>
            {reagent.total_display || formatQuantity(reagent.total_quantity, reagent.primary_unit) || '—'}
          </div>
        </div>

        <div style={accordionStyles.actionsColumn} onClick={e => e.stopPropagation()}>
          <Button size="small" variant="ghost" onClick={() => onAction('view', reagent)} icon={<EyeIcon size={14} />}>View</Button>
          {ROW_STICKER_PRINT && <Button size="small" variant="secondary" onClick={handlePrintClick} icon={<PrinterIcon size={14} />} title="Print Stickers">Print</Button>}
          {canEdit && <Button size="small" variant="primary" onClick={() => onAction('edit', reagent)} icon={<EditIcon size={14} />}>Edit</Button>}
          {canDelete && <Button size="small" variant="danger" onClick={() => onAction('delete', reagent)} icon={<TrashIcon size={14} />}>Delete</Button>}
        </div>
      </div>
      )}

      {/* ===== Batches Section ===== */}
      {isExpanded && (
        <div style={{ ...accordionStyles.batchesContainer, ...(isMobile ? { padding: '10px' } : {}) }}>
          <div style={{ ...accordionStyles.batchesHeader, flexWrap: 'wrap', gap: '8px' }}>
            <span style={accordionStyles.batchesTitle}>
              <DatabaseIcon size={16} color="#3182ce" /> Batches ({logic.batches.length})
            </span>
            <div style={{ display: 'flex', gap: '8px' }}>
              {ROW_STICKER_PRINT && logic.batches.length > 0 && (
                <Button size="small" variant="secondary" onClick={() => logic.setShowPrintModal(true)} icon={<PrinterIcon size={14} />}>Print All</Button>
              )}
              <Button size="small" variant="primary" onClick={() => logic.setShowCreateBatch(true)} icon={<PlusIcon size={14} />}>Add Batch</Button>
            </div>
          </div>

          {logic.loadingBatches ? (
            <div style={{ textAlign: 'center', padding: '20px' }}><Loading /></div>
          ) : logic.batches.length === 0 ? (
            <div style={accordionStyles.noBatches}>
              <FlaskIcon size={24} color="#a0aec0" style={{ marginBottom: '8px' }} />
              <p style={{ margin: 0 }}>No batches found.</p>
            </div>
          ) : (
            <div>
              {/* Column headers */}
              {!isMobile && (
              <div style={accordionStyles.batchRowHeader}>
                <div>Batch #</div>
                <div>Qty</div>
                <div>Status</div>
                <div>Manufacturer</div>
                <div>Containers</div>
                <div>Rooms</div>
                <div>Expiry</div>
                <div></div>
              </div>
              )}

              {/* Batch rows */}
              {logic.batches.map(batch => (
                <React.Fragment key={batch.id}>
                  <CompactBatchRow
                    batch={batch}
                    isActive={expandedBatchId === batch.id}
                    onClick={() => toggleBatch(batch.id)}
                    rooms={rooms}
                    isMobile={isMobile}
                  />

                  {/* Expanded card */}
                  {expandedBatchId === batch.id && (
                    <BatchExpandedCard
                      batch={batch}
                      reagent={reagent}
                      rooms={rooms}
                      canEdit={canEdit}
                      canDeleteBatch={canDeleteBatch}
                      canStock={canStock}
                      onBottleEmptied={logic.bottleEmptied}
                      
                      // Container data
                      containers={logic.containersMap[batch.id] || []}
                      containersLoading={logic.containersLoading[batch.id]}
                      loadContainers={logic.loadContainers}
                      splitBatch={logic.splitBatch}
                      onPlaceContainer={logic.placeContainer} 
                      onMoveContainer={logic.moveContainer}   

                      // Usage logic
                      getUsageInput={logic.getUsageInput}
                      setUsageQuantity={logic.setUsageQuantity}
                      handleQuantityUse={logic.handleQuantityUse}
                      adjustQuantityByPack={logic.adjustQuantityByPack}
                      usageLoading={logic.usageLoading}
                      usageSuccess={logic.usageSuccess}
                      usageError={logic.usageError}
                      usageContainer={logic.usageContainer}
                      setUsageContainer={logic.setUsageContainer}
                      getUsageUnit={logic.getUsageUnit}
                      setUsageUnit={logic.setUsageUnit}
                      
                      // Actions
                      onEdit={(b) => { logic.setSelectedBatch(b); logic.setShowEditBatch(true); }}
                      onDelete={logic.handleDeleteBatch}
                      onHistory={(b) => { logic.setSelectedBatch(b); logic.setShowUsageHistory(true); }}
                      onRequalify={(b) => { logic.setSelectedBatch(b); logic.setShowRequalify(true); }}
                      onLabels={(b) => setLabelBatch(b)}
                      onRefresh={logic.loadBatches}
                      isMobile={isMobile}
                    />
                  )}
                </React.Fragment>
              ))}
            </div>
          )}

          {/* Modals */}
          {logic.showCreateBatch && (
            <CreateBatchModal
              isOpen={logic.showCreateBatch}
              reagentId={reagent.id}
              reagentName={reagent.name}
              onClose={() => logic.setShowCreateBatch(false)}
              onSave={logic.handleBatchCreated}
            />
          )}
          {logic.showEditBatch && logic.selectedBatch && (
            <EditBatchModal
              isOpen={logic.showEditBatch}
              batch={logic.selectedBatch}
              onClose={() => { logic.setShowEditBatch(false); logic.setSelectedBatch(null); }}
              onSave={logic.handleBatchUpdated}
            />
          )}
          {logic.showRequalify && logic.selectedBatch && (
            <RequalifyBatchModal
              isOpen={logic.showRequalify}
              batch={logic.selectedBatch}
              onClose={() => { logic.setShowRequalify(false); logic.setSelectedBatch(null); }}
              onSave={logic.handleBatchUpdated}
            />
          )}
          {logic.showUsageHistory && logic.selectedBatch && (
            <UsageHistoryModal
              isOpen={logic.showUsageHistory}
              reagentId={reagent.id}
              batchId={logic.selectedBatch.id}
              batch={logic.selectedBatch}
              onClose={() => { logic.setShowUsageHistory(false); logic.setSelectedBatch(null); }}
              onSave={logic.handleBatchUpdated}
            />
          )}
        </div>
      )}

      {/* Print Modal */}
      {logic.showPrintModal && (
        <PrintStickerModal
          isOpen={logic.showPrintModal}
          onClose={() => { logic.setShowPrintModal(false); logic.setSelectedBatch(null); }}
          reagent={reagent}
          batches={logic.batches}
          preSelectedBatchId={logic.selectedBatch?.id}
        />
      )}
      
      {/* ===== Bottle labels (Data Matrix) ===== */}
      {labelBatch && (
        <LabelPrintModal
          isOpen={!!labelBatch}
          onClose={() => setLabelBatch(null)}
          title={`Labels ${reagent.name} ${labelBatch.batch_number}`}
          subtitle={`${reagent.name} · ${labelBatch.batch_number}`}
          selector={{ batch_ids: [labelBatch.id] }}
          batch={{ ...labelBatch, container_count: Math.max(labelBatch.container_count || 0, (logic.containersMap[labelBatch.id] || []).length) }}
          onContainersChanged={(id) => { logic.loadContainers(id); logic.loadBatches(); }}
        />
      )}

      {/* ===== Placement Modal (v2 — со stepper) ===== */}
      {logic.containerToPlace && (
        <PlacementModal
          isOpen={!!logic.containerToPlace}
          containers={logic.containerToPlace.containers}
          action={logic.containerToPlace.action}
          batchId={logic.containerToPlace.batchId}
          onConfirm={async (assignments) => {
            await logic.handleLocationSave(assignments);
          }}
          onClose={() => logic.setContainerToPlace(null)}
        />
      )}
    </div>
  );
};

export default ReagentAccordionItem;
