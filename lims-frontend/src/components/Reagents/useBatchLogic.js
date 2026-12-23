// components/Reagents/useBatchLogic.js
// Custom hook: batch state + container-aware usage logic
// v2: updated handleLocationSave для поддержки multi-assignment (массовое размещение)

import { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';

const useBatchLogic = (reagentId, isExpanded, onReagentsRefresh) => {
  // Batches
  const [batches, setBatches] = useState([]);
  const [loadingBatches, setLoadingBatches] = useState(false);

  // Containers per batch (keyed by batchId)
  const [containersMap, setContainersMap] = useState({});
  const [containersLoading, setContainersLoading] = useState({});

  // Modals
  const [showCreateBatch, setShowCreateBatch] = useState(false);
  const [showEditBatch, setShowEditBatch] = useState(false);
  const [showUsageHistory, setShowUsageHistory] = useState(false);
  const [showPrintModal, setShowPrintModal] = useState(false);
  const [showRequalify, setShowRequalify] = useState(false);
  const [selectedBatch, setSelectedBatch] = useState(null);

  // State for Placement Modal
  // { containers: [...], action: 'place'|'move', batchId: '...' }
  const [containerToPlace, setContainerToPlace] = useState(null);

  // Inline usage
  const [usageInputs, setUsageInputs] = useState({});
  const [usageLoading, setUsageLoading] = useState({});
  const [usageSuccess, setUsageSuccess] = useState({});
  const [usageError, setUsageError] = useState({});
  const [usageContainer, setUsageContainer] = useState({});

  // Load on expand
  useEffect(() => {
    if (isExpanded && batches.length === 0) {
      loadBatches();
    }
  }, [isExpanded]);

  const loadBatches = useCallback(async () => {
    setLoadingBatches(true);
    try {
      const data = await api.getReagentBatches(reagentId);
      setBatches(Array.isArray(data) ? data : (data.data || []));
    } catch (err) {
      console.error('Failed to load batches:', err);
    } finally {
      setLoadingBatches(false);
    }
  }, [reagentId]);

  const loadContainers = useCallback(async (batchId) => {
    setContainersLoading(prev => ({ ...prev, [batchId]: true }));
    try {
      const data = await api.getContainers(batchId);
      setContainersMap(prev => ({
        ...prev,
        [batchId]: data.containers || data || [],
      }));
    } catch (err) {
      console.error('Failed to load containers:', err);
    } finally {
      setContainersLoading(prev => ({ ...prev, [batchId]: false }));
    }
  }, []);

  const splitBatch = useCallback(async (batchId, packSize) => {
    try {
      await api.splitBatchIntoContainers(batchId, packSize);
      await loadContainers(batchId);
      loadBatches();
      return true;
    } catch (err) {
      console.error('Failed to split batch:', err);
      throw err;
    }
  }, [loadContainers, loadBatches]);

  // Триггеры для открытия модального окна выбора локации
  const placeContainer = useCallback((batchId, containersOrSingle) => {
    const arr = Array.isArray(containersOrSingle) ? containersOrSingle : [containersOrSingle];
    setContainerToPlace({ containers: arr, action: 'place', batchId });
  }, []);

  const moveContainer = useCallback((batchId, containersOrSingle) => {
    const arr = Array.isArray(containersOrSingle) ? containersOrSingle : [containersOrSingle];
    setContainerToPlace({ containers: arr, action: 'move', batchId });
  }, []);

  // ===== НОВЫЙ handleLocationSave: поддержка multi-assignment =====
  // assignments: [{ containerIds: ['id1','id2'], positionId: 'pos1' }, ...]
  const handleLocationSave = useCallback(async (assignments) => {
    if (!containerToPlace) return;
    try {
      // Поддерживаем и старый формат (просто positionId строкой), и новый (массив assignments)
      if (typeof assignments === 'string') {
        // Legacy: одна позиция для всех контейнеров
        const positionId = assignments;
        const ids = containerToPlace.containers.map(c => c.id);
        if (containerToPlace.action === 'move') {
          if (ids.length > 1) {
            await api.moveContainersBulk(ids, positionId);
          } else {
            await api.moveContainer(ids[0], positionId);
          }
        } else {
          if (ids.length > 1) {
            await api.placeContainersBulk(ids, positionId);
          } else {
            await api.placeContainer(ids[0], { position_id: positionId });
          }
        }
      } else if (Array.isArray(assignments)) {
        // Новый формат: массив назначений
        for (const { containerIds, positionId } of assignments) {
          if (containerToPlace.action === 'move') {
            if (containerIds.length > 1) {
              await api.moveContainersBulk(containerIds, positionId);
            } else {
              await api.moveContainer(containerIds[0], positionId);
            }
          } else {
            if (containerIds.length > 1) {
              await api.placeContainersBulk(containerIds, positionId);
            } else {
              await api.placeContainer(containerIds[0], { position_id: positionId });
            }
          }
        }
      }
      // Обновляем данные
      await loadContainers(containerToPlace.batchId);
      setContainerToPlace(null);
      loadBatches();
      onReagentsRefresh?.();
    } catch (err) {
      console.error('Failed to update container location:', err);
      throw err; // Пробрасываем ошибку для обработки в модалке
    }
  }, [containerToPlace, loadContainers, loadBatches, onReagentsRefresh]);

  const handleBatchCreated = useCallback(() => {
    setShowCreateBatch(false);
    loadBatches();
    onReagentsRefresh?.();
  }, [loadBatches, onReagentsRefresh]);

  const handleBatchUpdated = useCallback(() => {
    // A quantity edit adds or removes bottles on the server: reload them too,
    // otherwise the expanded card keeps showing the old sealed bottles.
    const editedId = selectedBatch?.id;
    setShowEditBatch(false);
    setSelectedBatch(null);
    loadBatches();
    if (editedId) loadContainers(editedId);
    onReagentsRefresh?.();
  }, [selectedBatch, loadBatches, loadContainers, onReagentsRefresh]);

  const handleDeleteBatch = useCallback(async (batch) => {
    if (!window.confirm(`Delete batch "${batch.batch_number}"?`)) return;
    try {
      await api.deleteBatch(batch.reagent_id, batch.id);
      loadBatches();
      onReagentsRefresh?.();
    } catch (err) {
      alert(err.message || 'Failed to delete batch');
    }
  }, [loadBatches, onReagentsRefresh]);

  // ========== Inline usage (container-aware) ==========

  const getUsageInput = (batchId) => usageInputs[batchId] || { quantity: '' };

  const setUsageQuantity = (batchId, value) => {
    setUsageInputs(prev => ({ ...prev, [batchId]: { quantity: value } }));
    setUsageError(prev => ({ ...prev, [batchId]: '' }));
  };

  // Helper: parse container quantity safely (handles object wrappers)
  const getContainerQty = (container) => {
    const raw = container.quantity ?? container.container_quantity;
    return typeof raw === 'object' && raw !== null ? raw.parsedValue : raw;
  };


// expiredOpts: { allow_expired: true, expired_reason } — required by the
// server for batches past their expiry date
const handleQuantityUse = useCallback(async (batch, expiredOpts = null) => {
    const input = usageInputs[batch.id] || { quantity: '' };
    const qty = parseFloat(input.quantity);
    const expiredFields = expiredOpts ? {
      allow_expired: true,
      expired_reason: expiredOpts.expired_reason,
    } : {};

    if (!qty || qty <= 0) {
      setUsageError(prev => ({ ...prev, [batch.id]: 'Enter quantity' }));
      return;
    }

    const containers = containersMap[batch.id] || [];
    const selectedValue = usageContainer[batch.id];

    // Selection can be empty, a single ID, or comma-separated IDs (sealed group).
    const selectedIds = selectedValue
      ? String(selectedValue).split(',').filter(Boolean)
      : [];

    // --- Single container selected ---
    if (selectedIds.length === 1) {
      const onlyId = selectedIds[0];
      const container = containers.find(c => c.id === onlyId);
      const cQty = getContainerQty(container);

      if (container && qty > cQty + 0.001) {
        setUsageError(prev => ({
          ...prev,
          [batch.id]: `Max in this container: ${cQty}`,
        }));
        return;
      }

      setUsageLoading(prev => ({ ...prev, [batch.id]: true }));
      setUsageError(prev => ({ ...prev, [batch.id]: '' }));

      try {
        await api.useFromContainer(onlyId, {
          quantity: qty, purpose: null, notes: null, ...expiredFields,
        });
        setUsageSuccess(prev => ({ ...prev, [batch.id]: `−${qty} ${batch.unit}` }));
        setUsageInputs(prev => ({ ...prev, [batch.id]: { quantity: '' } }));
        loadBatches();
        loadContainers(batch.id);
        onReagentsRefresh?.();
        setTimeout(() => setUsageSuccess(prev => ({ ...prev, [batch.id]: '' })), 2500);
      } catch (err) {
        setUsageError(prev => ({ ...prev, [batch.id]: err.message || 'Error' }));
      } finally {
        setUsageLoading(prev => ({ ...prev, [batch.id]: false }));
      }
      return;
    }

    // --- Nothing selected while the bottles stand in different places ---
    // Auto-distribution takes opened bottles first, then by number, wherever
    // they are: a user standing in room 201 would write off a bottle that is
    // in room 401. The choice must be explicit. (The only warning used to be
    // a hover tooltip on the Use button, which does not exist on a phone.)
    if (selectedIds.length === 0) {
      const usable = containers.filter(c => {
        const status = c.container_status ?? c.status ?? 'full';
        return status !== 'empty' && status !== 'disposed';
      });
      const places = new Set(usable.map(c => c.position_id || c.placement_id || 'unplaced'));
      if (usable.length > 1 && places.size > 1) {
        setUsageError(prev => ({
          ...prev,
          [batch.id]: `Choose the container: this batch is stored in ${places.size} places`,
        }));
        return;
      }
    }

    // --- Group selected (≥2 IDs) OR no selection: auto-distribute ---
    // Group selection narrows the candidate pool to those specific containers;
    // empty selection uses all containers in the batch.
    const candidateContainers = selectedIds.length > 1
      ? containers.filter(c => selectedIds.includes(c.id))
      : containers;

    if (candidateContainers.length > 0) {
      // Quick client-side hint only; the server re-checks inside its transaction
      const totalAvailable = candidateContainers
        .reduce((sum, c) => sum + Math.max(0, getContainerQty(c)), 0);
      if (qty > totalAvailable + 0.001) {
        setUsageError(prev => ({ ...prev, [batch.id]: `Max available: ${totalAvailable.toFixed(2)}` }));
        return;
      }

      setUsageLoading(prev => ({ ...prev, [batch.id]: true }));
      setUsageError(prev => ({ ...prev, [batch.id]: '' }));

      try {
        // One request: the server distributes across containers (opened first,
        // then sealed) in a single transaction — all or nothing.
        const result = await api.useReagent(reagentId, batch.id, {
          quantity_used: qty,
          ...(selectedIds.length > 1 ? { container_ids: selectedIds } : {}),
          ...expiredFields,
        });
        const used = result?.data?.containers_used ?? result?.containers_used ?? 1;
        const usedFrom = used > 1 ? ` (from ${used} containers)` : '';
        setUsageSuccess(prev => ({ ...prev, [batch.id]: `−${qty} ${batch.unit}${usedFrom}` }));
        setUsageInputs(prev => ({ ...prev, [batch.id]: { quantity: '' } }));
        loadBatches();
        loadContainers(batch.id);
        onReagentsRefresh?.();
        setTimeout(() => setUsageSuccess(prev => ({ ...prev, [batch.id]: '' })), 2500);
      } catch (err) {
        setUsageError(prev => ({ ...prev, [batch.id]: err.message || 'Error during auto-distribution' }));
      } finally {
        setUsageLoading(prev => ({ ...prev, [batch.id]: false }));
      }
      return;
    }

    // --- Legacy path (no containers attached to batch) ---
    const rawAvailable = batch.quantity - (batch.reserved_quantity || 0);
    const available = typeof rawAvailable === 'object' && rawAvailable !== null
      ? rawAvailable.parsedValue
      : rawAvailable;

    if (qty > available) {
      setUsageError(prev => ({ ...prev, [batch.id]: `Max: ${available}` }));
      return;
    }

    setUsageLoading(prev => ({ ...prev, [batch.id]: true }));
    setUsageError(prev => ({ ...prev, [batch.id]: '' }));

    try {
      await api.useReagent(reagentId, batch.id, { quantity_used: qty, ...expiredFields });
      setUsageSuccess(prev => ({ ...prev, [batch.id]: `−${qty} ${batch.unit}` }));
      setUsageInputs(prev => ({ ...prev, [batch.id]: { quantity: '' } }));
      loadBatches();
      onReagentsRefresh?.();
      setTimeout(() => setUsageSuccess(prev => ({ ...prev, [batch.id]: '' })), 2500);
    } catch (err) {
      setUsageError(prev => ({ ...prev, [batch.id]: err.message || 'Error' }));
    } finally {
      setUsageLoading(prev => ({ ...prev, [batch.id]: false }));
    }
  }, [reagentId, usageInputs, usageContainer, containersMap, loadBatches, loadContainers, onReagentsRefresh]);
  // After "Bottle is empty": the message is kept here because the card is redrawn
  const bottleEmptied = (batchId, text) => {
    setUsageContainer(prev => ({ ...prev, [batchId]: null }));
    setUsageError(prev => ({ ...prev, [batchId]: '' }));
    setUsageSuccess(prev => ({ ...prev, [batchId]: text }));
    loadContainers(batchId);
    loadBatches();
    onReagentsRefresh?.();
    setTimeout(() => setUsageSuccess(prev => ({ ...prev, [batchId]: '' })), 8000);
  };

  const adjustQuantityByPack = (batchId, packSize, direction, available) => {
    const current = parseFloat(getUsageInput(batchId).quantity) || 0;
    let newValue;
    if (direction === 'up') {
      newValue = Math.min(current + packSize, available);
    } else {
      newValue = Math.max(current - packSize, 0);
    }
    setUsageQuantity(batchId, newValue > 0 ? newValue.toString() : '');
  };

  return {
    // Data
    batches, loadingBatches, loadBatches,

    // Containers
    containersMap, containersLoading, loadContainers,
    splitBatch, 
    
    // Экспорты для модалки размещения
    placeContainer, moveContainer, 
    containerToPlace, setContainerToPlace, handleLocationSave,

    // Modals
    showCreateBatch, setShowCreateBatch,
    showEditBatch, setShowEditBatch,
    showUsageHistory, setShowUsageHistory,
    showPrintModal, setShowPrintModal,
    showRequalify, setShowRequalify,
    selectedBatch, setSelectedBatch,

    // CRUD
    handleBatchCreated, handleBatchUpdated, handleDeleteBatch,

    // Usage
    getUsageInput, setUsageQuantity, handleQuantityUse, adjustQuantityByPack,
    usageLoading, usageSuccess, usageError,
    usageContainer, setUsageContainer, bottleEmptied,
  };
};

export default useBatchLogic;
