// src/services/api.js
// v7.2: Fixed Auth + Optimized Pagination Support + Storage Hierarchy

const API_BASE_URL = process.env.REACT_APP_API_URL || (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:8080');
const API_V1_BASE = `${API_BASE_URL}/api/v1`;

// ==================== HELPERS ====================

const getAuthToken = () => {
    return localStorage.getItem('token');
};

const handleAuthError = () => {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    window.location.href = '/login';
};

const apiCall = async (url, options = {}) => {
    const token = getAuthToken();

    const headers = {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
        ...options.headers,
    };

    try {
        const response = await fetch(url, { ...options, headers });

        if (response.status === 401) {
            handleAuthError();
            throw new Error('Authentication required');
        }

        const contentType = response.headers.get('content-type');
        if (!contentType || !contentType.includes('application/json')) {
            if (response.status === 204) return null;
            const text = await response.text();
            return text;
        }

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.message || data.error || `HTTP error! status: ${response.status}`);
        }

        return data;
    } catch (error) {
        console.error(`API Call Error (${url}):`, error);
        throw error;
    }
};

const apiMultipartCall = async (url, fileOrFormData, method = 'POST') => {
    const token = getAuthToken();

    let body;
    if (fileOrFormData instanceof FormData) {
        body = fileOrFormData;
    } else {
        body = new FormData();
        body.append('file', fileOrFormData);
    }

    try {
        const response = await fetch(url, {
            method,
            headers: {
                ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
            },
            body: body,
        });

        if (response.status === 401) {
            handleAuthError();
            throw new Error('Authentication required');
        }

        if (!response.ok) {
            const contentType = response.headers.get('content-type');
            if (contentType && contentType.includes('application/json')) {
                const errData = await response.json();
                throw new Error(errData.message || errData.error || `Server error: ${response.status}`);
            } else {
                const text = await response.text();
                throw new Error(`Upload failed: ${response.status} ${text}`);
            }
        }

        return await response.json();
    } catch (error) {
        console.error(`File Upload Error (${url}):`, error);
        throw error;
    }
};

const apiBlobCall = async (url, options = {}) => {
    const token = getAuthToken();
    const headers = {
        ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
        ...options.headers,
    };

    try {
        const response = await fetch(url, { ...options, headers });

        if (response.status === 401) {
            handleAuthError();
            throw new Error('Authentication required');
        }

        if (!response.ok) {
            const text = await response.text();
            throw new Error(`Download failed: ${response.status} ${text}`);
        }

        return await response.blob();
    } catch (error) {
        console.error('API blob call error:', error);
        throw error;
    }
};

// ==================== API OBJECT ====================

export const api = {
    token: null,

    // ВАЖНО: Этот метод нужен для App.js
    init: function() {
        this.token = localStorage.getItem('token');
    },

    clearToken: function() {
        this.token = null;
        localStorage.removeItem('token');
        localStorage.removeItem('user');
    },

    // ==================== AUTH ====================

    login: async (usernameOrCredentials, password) => {
        let username, pwd;
        if (typeof usernameOrCredentials === 'object' && usernameOrCredentials !== null) {
            username = usernameOrCredentials.username;
            pwd = usernameOrCredentials.password;
        } else {
            username = usernameOrCredentials;
            pwd = password;
        }

        const response = await apiCall(`${API_BASE_URL}/auth/login`, {
            method: 'POST',
            body: JSON.stringify({ username, password: pwd }),
        });

        const data = response.data || response;

        if (data.token) {
            localStorage.setItem('token', data.token);
            api.token = data.token;
            
            // После получения токена загружаем полный профиль с permissions
            try {
                const profileResponse = await apiCall(`${API_V1_BASE}/auth/profile`);
                const profileData = profileResponse.data || profileResponse;
                localStorage.setItem('user', JSON.stringify(profileData));
                return profileData;
            } catch (e) {
                console.warn('Failed to load profile after login:', e);
                // Fallback: сохраняем базовые данные пользователя
                if (data.user) {
                    localStorage.setItem('user', JSON.stringify(data.user));
                }
                return data.user || data;
            }
        }

        return data.user || data;
    },

    logout: () => {
        api.clearToken();
    },

    getProfile: async () => {
        const response = await apiCall(`${API_V1_BASE}/auth/profile`);
        const data = response.data || response;
        
        // Сохраняем user с permissions в localStorage
        if (data) {
            const existingUser = JSON.parse(localStorage.getItem('user') || '{}');
            const updatedUser = {
                ...existingUser,
                ...data,
                // permissions приходит отдельным полем в ProfileResponse
                permissions: data.permissions || existingUser.permissions || []
            };
            localStorage.setItem('user', JSON.stringify(updatedUser));
        }
        
        return { success: true, data };
    },

    changePassword: async (passwordData) => {
        return await apiCall(`${API_V1_BASE}/auth/change-password`, {
            method: 'POST',
            body: JSON.stringify(passwordData),
        });
    },

    // JWT Rotation
    getJwtRotationStatus: async () => {
        const response = await apiCall(`${API_V1_BASE}/auth/jwt/status`);
        return response.data || response;
    },

    forceJwtRotation: async () => {
        const response = await apiCall(`${API_V1_BASE}/auth/jwt/rotate`, { method: 'POST' });
        return response.data || response;
    },

    // ==================== USERS ====================

    getUsers: async (params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        const response = await apiCall(`${API_V1_BASE}/auth/users?${queryString}`);
        return response.data || response;
    },

    createUser: async (userData) => {
        return await apiCall(`${API_V1_BASE}/auth/users`, {
            method: 'POST',
            body: JSON.stringify(userData),
        });
    },

    updateUser: async (id, userData) => {
        return await apiCall(`${API_V1_BASE}/auth/users/${id}`, {
            method: 'PUT',
            body: JSON.stringify(userData),
        });
    },

    deleteUser: async (id, force = false) => {
        const queryParam = force ? '?force=true' : '';
        return await apiCall(`${API_V1_BASE}/auth/users/${id}${queryParam}`, {
            method: 'DELETE',
        });
    },

    resetUserPassword: async (id, newPassword) => {
        return await apiCall(`${API_V1_BASE}/auth/users/${id}/reset-password`, {
            method: 'PUT',
            body: JSON.stringify({ new_password: newPassword }),
        });
    },

    // ==================== USER PERMISSIONS ====================

    getUserPermissions: async (userId) => {
        const response = await apiCall(`${API_V1_BASE}/auth/users/${userId}/permissions`);
        return response.data || response;
    },

    updateUserPermissions: async (userId, permissions) => {
        const result = await apiCall(`${API_V1_BASE}/auth/users/${userId}/permissions`, {
            method: 'PUT',
            body: JSON.stringify({ permissions }),
        });
        
        return result;
    },

    // ==================== USER ACTIVITY ====================

    getUserActivity: async (userId, params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        const response = await apiCall(`${API_V1_BASE}/auth/users/${userId}/activity?${queryString}`);
        return response.data || response;
    },

    // ==================== REAGENTS (UPDATED) ====================

    getReagents: async (params = {}) => {
        // Очистка параметров от null/undefined/пустых строк
        const cleanParams = Object.fromEntries(
            Object.entries(params).filter(([_, v]) => v !== '' && v != null)
        );
        const queryString = new URLSearchParams(cleanParams).toString();
        const response = await apiCall(`${API_V1_BASE}/reagents?${queryString}`);
        return response.data || response;
    },

    getReagent: async (id) => {
        const response = await apiCall(`${API_V1_BASE}/reagents/${id}`);
        return response.data || response;
    },

    getReagentById: async (id) => api.getReagent(id),
    getReagentDetails: async (id) => api.getReagent(id),

    createReagent: async (reagentData) => {
        return await apiCall(`${API_V1_BASE}/reagents`, {
            method: 'POST',
            body: JSON.stringify(reagentData),
        });
    },

    updateReagent: async (id, reagentData) => {
        return await apiCall(`${API_V1_BASE}/reagents/${id}`, {
            method: 'PUT',
            body: JSON.stringify(reagentData),
        });
    },

    deleteReagent: async (id) => {
        return await apiCall(`${API_V1_BASE}/reagents/${id}`, {
            method: 'DELETE',
        });
    },

    importReagents: async (file) => {
        const isJson = file.name.toLowerCase().endsWith('.json');
        const endpoint = isJson
            ? `${API_V1_BASE}/reagents/import/json`
            : `${API_V1_BASE}/reagents/import/excel`;

        const result = await apiMultipartCall(endpoint, file);
        return result.data || result;
    },

    exportReagents: async (params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        const blob = await apiBlobCall(`${API_V1_BASE}/reagents/export?${queryString}`);
        api.triggerDownload(blob, `reagents-${new Date().toISOString().split('T')[0]}.csv`);
    },

    // ==================== BATCHES ====================

    getBatches: async (params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        const response = await apiCall(`${API_V1_BASE}/batches?${queryString}`);
        return response.data || response;
    },

    getAllBatches: async (params = {}) => api.getBatches(params),

    getBatch: async (reagentId, batchId) => {
        const response = await apiCall(`${API_V1_BASE}/reagents/${reagentId}/batches/${batchId}`);
        return response.data || response;
    },

    getReagentBatches: async (reagentId, params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        const response = await apiCall(`${API_V1_BASE}/reagents/${reagentId}/batches?${queryString}`);
        return response.data || response;
    },

    createBatch: async (reagentId, batchData) => {
        return await apiCall(`${API_V1_BASE}/reagents/${reagentId}/batches`, {
            method: 'POST',
            body: JSON.stringify(batchData),
        });
    },

    updateBatch: async (reagentId, batchId, batchData) => {
        return await apiCall(`${API_V1_BASE}/reagents/${reagentId}/batches/${batchId}`, {
            method: 'PUT',
            body: JSON.stringify(batchData),
        });
    },

    deleteBatch: async (reagentId, batchId) => {
        return await apiCall(`${API_V1_BASE}/reagents/${reagentId}/batches/${batchId}`, {
            method: 'DELETE',
        });
    },

    useBatch: async (reagentId, batchId, usageData) => {
        return await apiCall(`${API_V1_BASE}/reagents/${reagentId}/batches/${batchId}/use`, {
            method: 'POST',
            body: JSON.stringify(usageData),
        });
    },


// ==================== BATCH CONTAINERS ====================

    getContainers: async (batchId) => {
        const response = await apiCall(`${API_V1_BASE}/batches/${batchId}/containers`);
        return response.data || response;
    },

    createContainer: async (batchId, data) => {
        return await apiCall(`${API_V1_BASE}/batches/${batchId}/containers`, {
            method: 'POST',
            body: JSON.stringify(data),
        });
    },

    requalifyBatch: async (batchId, data) => {
        return await apiCall(`${API_V1_BASE}/batches/${batchId}/requalify`, {
            method: 'POST',
            body: JSON.stringify(data),
        });
    },

    getBatchRequalifications: async (batchId) => {
        const response = await apiCall(`${API_V1_BASE}/batches/${batchId}/requalifications`);
        return response.data || response;
    },

    splitBatchIntoContainers: async (batchId, packSize) => {
        return await apiCall(`${API_V1_BASE}/batches/${batchId}/containers/split`, {
            method: 'POST',
            body: JSON.stringify({ pack_size: packSize }),
        });
    },

    placeContainer: async (containerId, data) => {
        return await apiCall(`${API_V1_BASE}/containers/${containerId}/place`, {
            method: 'POST',
            body: JSON.stringify(data),
        });
    },

    // source: 'scan' when moved from the Scan page (bottle history)
    moveContainer: async (containerId, newPositionId, source) => {
        return await apiCall(`${API_V1_BASE}/containers/${containerId}/move`, {
            method: 'PUT',
            body: JSON.stringify({ new_position_id: newPositionId, ...(source ? { source } : {}) }),
        });
    },

    unplaceContainer: async (containerId) => {
        return await apiCall(`${API_V1_BASE}/containers/${containerId}/unplace`, {
            method: 'DELETE',
        });
    },

    // ==================== BOTTLE LABELS ====================

    // selector: { batch_ids } | { zone_id } | { container_ids }, plus include_empty
    getContainerLabels: async (selector) => {
        const response = await apiCall(`${API_V1_BASE}/labels/containers`, {
            method: 'POST',
            body: JSON.stringify(selector),
        });
        return response?.data || [];
    },

    // Scanned payload, bare id or typed short code -> list of matching bottles
    resolveLabel: async (code) => {
        const response = await apiCall(`${API_V1_BASE}/labels/resolve?code=${encodeURIComponent(code)}`);
        return response?.data?.matches || [];
    },

    // Same lookup for any Chelate label: { matches } for a bottle, { location } for a room,
    // cabinet or shelf (kind, path, bottle_count, children, bottles on a shelf)
    resolveCode: async (code) => {
        const response = await apiCall(`${API_V1_BASE}/labels/resolve?code=${encodeURIComponent(code)}`);
        const d = response?.data || {};
        return { matches: d.matches || [], location: d.location || null, supplier: d.supplier || null };
    },

    // ==================== RECEIVING BY SCAN ====================

    // Autocomplete over reagent names / CAS / formula
    searchReagents: async (q, limit = 8) => {
        const response = await apiCall(`${API_V1_BASE}/reagents/search?q=${encodeURIComponent(q)}&limit=${limit}`);
        return response?.data || [];
    },

    // Receive N bottles of one batch (creates the batch, or adds bottles to an existing one)
    receiveGoods: async (body) => {
        const response = await apiCall(`${API_V1_BASE}/intake/receive`, {
            method: 'POST',
            body: JSON.stringify(body),
        });
        return response?.data || response;
    },

    // Demo: text of a label read from a photo and checked by a person -> same answer as a
    // scanned manufacturer code. Writes nothing.
    lookupLabel: async (body) => {
        const response = await apiCall(`${API_V1_BASE}/intake/label`, {
            method: 'POST',
            body: JSON.stringify(body),
        });
        return response?.data || response;
    },

    // Switches for the whole installation: { label_photo_demo }
    getSettings: async () => {
        const response = await apiCall(`${API_V1_BASE}/settings`);
        return response?.data || {};
    },

    // Administrators only
    updateSettings: async (body) => {
        const response = await apiCall(`${API_V1_BASE}/settings`, {
            method: 'PUT',
            body: JSON.stringify(body),
        });
        return response?.data || {};
    },

    // Link a supplier article to a reagent without receiving anything
    linkSupplierProduct: async (body) => {
        return await apiCall(`${API_V1_BASE}/intake/products`, {
            method: 'PUT',
            body: JSON.stringify(body),
        });
    },

    // The same or a similar batch number already in Chelate: { exact, similar, elsewhere }
    // With the bottle's article ({ series, catalog, pack }) it also suggests the quantity in one bottle
    checkBatch: async (reagentId, batch, article = null) => {
        const q = new URLSearchParams({ batch });
        if (reagentId) q.set('reagent_id', reagentId);
        if (article && article.series && article.catalog && article.pack) {
            q.set('series', article.series);
            q.set('catalog', article.catalog);
            q.set('pack', article.pack);
        }
        const response = await apiCall(`${API_V1_BASE}/intake/batch-check?${q.toString()}`);
        return response?.data || { exact: null, similar: [], elsewhere: [] };
    },

    // Articles already linked to these reagents: { reagent_id: [{ series, catalog }] }
    articlesForReagents: async (ids) => {
        if (!ids.length) return {};
        const response = await apiCall(`${API_V1_BASE}/intake/products?reagent_ids=${encodeURIComponent(ids.join(','))}`);
        return response?.data || {};
    },

    // What linking the catalog numbers stored in batches would do (writes nothing)
    previewArticleBackfill: async () => {
        const response = await apiCall(`${API_V1_BASE}/intake/products/backfill`);
        return response?.data || response;
    },

    // Link every article whose reagent is unambiguous
    applyArticleBackfill: async () => {
        const response = await apiCall(`${API_V1_BASE}/intake/products/backfill`, { method: 'POST' });
        return response?.data || response;
    },

    // ==================== LOCATION LABELS (QR) ====================

    // selector: { room_id | zone_id | position_id, include_children }
    getLocationLabels: async (selector) => {
        const response = await apiCall(`${API_V1_BASE}/labels/locations`, {
            method: 'POST',
            body: JSON.stringify(selector),
        });
        return response?.data || [];
    },

    // Bottle history (placements, moves, draws, inventory), newest first
    getContainerHistory: async (containerId) => {
        const response = await apiCall(`${API_V1_BASE}/containers/${containerId}/history`);
        return response?.data || [];
    },

    // ==================== INVENTORY ====================

    listInventorySessions: async (status = 'all') => {
        const response = await apiCall(`${API_V1_BASE}/inventory/sessions?status=${encodeURIComponent(status)}`);
        return response?.data || [];
    },

    // scope_type: 'room' | 'zone' | 'position'. Resumes an open inventory of the same place.
    startInventory: async (scopeType, scopeId, notes) => {
        const response = await apiCall(`${API_V1_BASE}/inventory/sessions`, {
            method: 'POST',
            body: JSON.stringify({ scope_type: scopeType, scope_id: scopeId, notes: notes || null }),
        });
        return response?.data;
    },

    getInventorySession: async (id) => {
        const response = await apiCall(`${API_V1_BASE}/inventory/sessions/${id}`);
        return response?.data;
    },

    inventoryScan: async (id, code, positionId) => {
        const response = await apiCall(`${API_V1_BASE}/inventory/sessions/${id}/scan`, {
            method: 'POST',
            body: JSON.stringify({ code, position_id: positionId }),
        });
        return response?.data;
    },

    // action: 'move_here' | 'place_here' | 'unplace'
    resolveInventoryItem: async (id, itemId, action) => {
        const response = await apiCall(`${API_V1_BASE}/inventory/sessions/${id}/items/${itemId}/resolve`, {
            method: 'POST',
            body: JSON.stringify({ action }),
        });
        return response?.data;
    },

    closeInventory: async (id, notes) => {
        const response = await apiCall(`${API_V1_BASE}/inventory/sessions/${id}/close`, {
            method: 'POST',
            body: JSON.stringify({ notes: notes || null }),
        });
        return response?.data;
    },

    cancelInventory: async (id) => {
        const response = await apiCall(`${API_V1_BASE}/inventory/sessions/${id}/cancel`, { method: 'POST' });
        return response?.data;
    },

    useFromContainer: async (containerId, data) => {
        return await apiCall(`${API_V1_BASE}/containers/${containerId}/use`, {
            method: 'POST',
            body: JSON.stringify(data),
        });
    },

    disposeContainer: async (containerId) => {
        return await apiCall(`${API_V1_BASE}/containers/${containerId}`, {
            method: 'DELETE',
        });
    },

    // Empty bottles only; the others in the list are skipped -> { disposed, skipped }
    disposeContainersBulk: async (containerIds) => {
        const response = await apiCall(`${API_V1_BASE}/containers/dispose-bulk`, {
            method: 'POST',
            body: JSON.stringify({ container_ids: containerIds }),
        });
        return response?.data || {};
    },

    // The bottle has run out although the record says something is left
    emptyContainer: async (containerId, source) => {
        const response = await apiCall(`${API_V1_BASE}/containers/${containerId}/empty`, {
            method: 'POST',
            body: JSON.stringify({ source }),
        });
        return response?.data || {};
    },

    placeContainersBulk: async (containerIds, positionId) => {
    return await apiCall(`${API_V1_BASE}/containers/place-bulk`, {
        method: 'POST',
        body: JSON.stringify({ container_ids: containerIds, position_id: positionId }),
    });
    },
    moveContainersBulk: async (containerIds, newPositionId) => {
    return await apiCall(`${API_V1_BASE}/containers/move-bulk`, {
        method: 'POST',
        body: JSON.stringify({ container_ids: containerIds, new_position_id: newPositionId }),
    });
    },

    // ==================== BATCH PLACEMENTS (backward compat — read-only) ====================

    getPlacements: async (batchId) => {
        const response = await apiCall(`${API_V1_BASE}/batches/${batchId}/placements`);
        return response.data || response;
    },

    getRoomInventory: async (roomId) => {
        const response = await apiCall(`${API_V1_BASE}/rooms/${roomId}/inventory`);
        return response.data || response;
    },

    getRoomPlacements: async (roomId) => {
        const response = await apiCall(`${API_V1_BASE}/rooms/${roomId}/placements`);
        return response.data || response;
    },

    useReagent: async (reagentId, batchId, usageData) => api.useBatch(reagentId, batchId, usageData),

    getUsageHistory: async (reagentId, batchId, params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        const response = await apiCall(`${API_V1_BASE}/reagents/${reagentId}/batches/${batchId}/usage?${queryString}`);
        return response.data || response;
    },

    // ==================== UNIT-BASED DISPENSING ====================

    getBatchUnitsInfo: async (reagentId, batchId) => {
        const response = await apiCall(`${API_V1_BASE}/reagents/${reagentId}/batches/${batchId}/units-info`);
        return response.data || response;
    },

    dispenseUnits: async (reagentId, batchId, data) => {
        const response = await apiCall(`${API_V1_BASE}/reagents/${reagentId}/batches/${batchId}/dispense-units`, {
            method: 'POST',
            body: JSON.stringify(data),
        });
        return response.data || response;
    },

    importBatches: async (file) => {
        const isJson = file.name.toLowerCase().endsWith('.json');
        const endpoint = isJson
            ? `${API_V1_BASE}/batches/import/json`
            : `${API_V1_BASE}/batches/import/excel`;

        const result = await apiMultipartCall(endpoint, file);
        return result.data || result;
    },

    exportBatches: async (params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        const blob = await apiBlobCall(`${API_V1_BASE}/batches/export?${queryString}`);
        api.triggerDownload(blob, `batches-${new Date().toISOString().split('T')[0]}.json`);
    },

    // threshold = % of original quantity left; omitted -> server default
    getLowStockItems: async (threshold) => {
        try {
            const qs = threshold ? `?threshold=${encodeURIComponent(threshold)}` : '';
            const response = await apiCall(`${API_V1_BASE}/batches/low-stock${qs}`);
            return response.data || response || [];
        } catch (e) {
            return [];
        }
    },

    getExpiringItems: async (days = 30) => {
        try {
            const response = await apiCall(`${API_V1_BASE}/batches/expiring?days=${days}`);
            return response.data || response || [];
        } catch (e) {
            return [];
        }
    },

    // ==================== EQUIPMENT ====================

    getEquipment: async (params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        const response = await apiCall(`${API_V1_BASE}/equipment?${queryString}`);
        return response.data || response;
    },

    getEquipmentItem: async (id) => {
        const response = await apiCall(`${API_V1_BASE}/equipment/${id}`);
        return response.data || response;
    },

    createEquipment: async (equipmentData) => {
        return await apiCall(`${API_V1_BASE}/equipment`, {
            method: 'POST',
            body: JSON.stringify(equipmentData),
        });
    },

    updateEquipment: async (id, equipmentData) => {
        return await apiCall(`${API_V1_BASE}/equipment/${id}`, {
            method: 'PUT',
            body: JSON.stringify(equipmentData),
        });
    },

    deleteEquipment: async (id) => {
        return await apiCall(`${API_V1_BASE}/equipment/${id}`, {
            method: 'DELETE',
        });
    },

    importEquipment: async (file) => {
        const isJson = file.name.toLowerCase().endsWith('.json');
        const endpoint = isJson
            ? `${API_V1_BASE}/equipment/import/json`
            : `${API_V1_BASE}/equipment/import/excel`;

        const result = await apiMultipartCall(endpoint, file);
        return result.data || result;
    },

    exportEquipment: async (params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        const blob = await apiBlobCall(`${API_V1_BASE}/equipment/export?${queryString}`);
        api.triggerDownload(blob, `equipment-${new Date().toISOString().split('T')[0]}.json`);
    },

    // --- Equipment Parts & Maintenance ---

    getEquipmentParts: async (equipmentId) => {
        const response = await apiCall(`${API_V1_BASE}/equipment/${equipmentId}/parts`);
        return response.data || response;
    },

    createEquipmentPart: async (equipmentId, partData) => {
        return await apiCall(`${API_V1_BASE}/equipment/${equipmentId}/parts`, {
            method: 'POST',
            body: JSON.stringify(partData),
        });
    },

    updateEquipmentPart: async (equipmentId, partId, partData) => {
        return await apiCall(`${API_V1_BASE}/equipment/${equipmentId}/parts/${partId}`, {
            method: 'PUT',
            body: JSON.stringify(partData),
        });
    },

    deleteEquipmentPart: async (equipmentId, partId) => {
        return await apiCall(`${API_V1_BASE}/equipment/${equipmentId}/parts/${partId}`, {
            method: 'DELETE',
        });
    },

    getEquipmentMaintenance: async (equipmentId) => {
        const response = await apiCall(`${API_V1_BASE}/equipment/${equipmentId}/maintenance`);
        return response.data || response;
    },

    createMaintenance: async (equipmentId, data) => {
        return await apiCall(`${API_V1_BASE}/equipment/${equipmentId}/maintenance`, {
            method: 'POST',
            body: JSON.stringify(data),
        });
    },

    updateMaintenance: async (equipmentId, maintenanceId, data) => {
        return await apiCall(`${API_V1_BASE}/equipment/${equipmentId}/maintenance/${maintenanceId}`, {
            method: 'PUT',
            body: JSON.stringify(data),
        });
    },

    completeMaintenance: async (equipmentId, maintenanceId, data) => {
        return await apiCall(`${API_V1_BASE}/equipment/${equipmentId}/maintenance/${maintenanceId}/complete`, {
            method: 'POST',
            body: JSON.stringify(data),
        });
    },

    deleteMaintenance: async (equipmentId, maintenanceId) => {
        return await apiCall(`${API_V1_BASE}/equipment/${equipmentId}/maintenance/${maintenanceId}`, {
            method: 'DELETE',
        });
    },

    getUpcomingMaintenance: async (days = 30, limit = 10) => {
        const response = await apiCall(`${API_V1_BASE}/equipment/maintenance/upcoming?days=${days}&limit=${limit}`);
        return response.data || response;
    },

    getOverdueMaintenance: async () => {
        const response = await apiCall(`${API_V1_BASE}/equipment/maintenance/overdue`);
        return response.data || response;
    },

    // --- Equipment Files ---

    getEquipmentFiles: async (equipmentId) => {
        const response = await apiCall(`${API_V1_BASE}/equipment/${equipmentId}/files`);
        return response.data || response;
    },

    uploadEquipmentFile: async (equipmentId, file, options = {}) => {
        const { file_type = 'other', description = '', part_id = null } = options;
        const formData = new FormData();
        formData.append('file', file);
        formData.append('file_type', file_type);
        if (description) formData.append('description', description);
        if (part_id) formData.append('part_id', part_id);

        const result = await apiMultipartCall(`${API_V1_BASE}/equipment/${equipmentId}/files`, formData);
        return result.data || result;
    },

    getPartFiles: async (equipmentId, partId) => {
        const response = await apiCall(`${API_V1_BASE}/equipment/${equipmentId}/parts/${partId}/files`);
        return response.data || response;
    },

    // A file behind the session token, as a Blob (for <img>, see hooks/useFileUrl)
    fetchFileBlob: async (url) => apiBlobCall(url),

    // Short-lived link to one file, for opening in a new tab or saving
    getEquipmentFileLink: async (equipmentId, fileId) => {
        const response = await apiCall(`${API_V1_BASE}/equipment/${equipmentId}/files/${fileId}/link`, { method: 'POST' });
        const data = response.data || response;
        return `${API_BASE_URL}${data.url}`;
    },

    downloadEquipmentFile: async (equipmentId, fileId, filename) => {
        // ?download=1: saved even when the browser could show it (PDF, images)
        const blob = await apiBlobCall(`${API_V1_BASE}/equipment/${equipmentId}/files/${fileId}?download=1`);
        api.triggerDownload(blob, filename || 'download');
    },

    deleteEquipmentFile: async (equipmentId, fileId) => {
        return await apiCall(`${API_V1_BASE}/equipment/${equipmentId}/files/${fileId}`, {
            method: 'DELETE',
        });
    },

    // ==================== EXPERIMENTS ====================

    getExperiments: async (params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        const response = await apiCall(`${API_V1_BASE}/experiments?${queryString}`);
        return response.data || response;
    },

    getExperimentDetails: async (id) => {
        const [expResponse, reagentsResponse] = await Promise.all([
            apiCall(`${API_V1_BASE}/experiments/${id}`),
            apiCall(`${API_V1_BASE}/experiments/${id}/reagents`).catch(() => ({ data: [] })),
        ]);

        const experiment = expResponse.data || expResponse;
        const reagents = reagentsResponse.data || reagentsResponse || [];

        return {
            experiment,
            reagents: Array.isArray(reagents) ? reagents : [],
        };
    },

    createExperiment: async (data) => {
        return await apiCall(`${API_V1_BASE}/experiments`, {
            method: 'POST',
            body: JSON.stringify(data),
        });
    },

    updateExperiment: async (id, data) => {
        return await apiCall(`${API_V1_BASE}/experiments/${id}`, {
            method: 'PUT',
            body: JSON.stringify(data),
        });
    },

    deleteExperiment: async (id) => {
        return await apiCall(`${API_V1_BASE}/experiments/${id}`, {
            method: 'DELETE',
        });
    },

    getExperimentsByDateRange: async (startDate, endDate, params = {}) => {
        const queryParams = new URLSearchParams({
            ...params,
            date_from: startDate,
            date_to: endDate,
        }).toString();
        const response = await apiCall(`${API_V1_BASE}/experiments?${queryParams}`);
        return response.data || response;
    },

    getExperimentsStats: async () => {
        const response = await apiCall(`${API_V1_BASE}/experiments/stats`);
        return response.data || response;
    },

    getExperimentStats: async () => api.getExperimentsStats(),

    addExperimentReagent: async (id, data) => apiCall(`${API_V1_BASE}/experiments/${id}/reagents`, { method: 'POST', body: JSON.stringify(data) }),
    removeExperimentReagent: async (id, rId) => apiCall(`${API_V1_BASE}/experiments/${id}/reagents/${rId}`, { method: 'DELETE' }),
    getExperimentReagents: async (experimentId) => {
        const response = await apiCall(`${API_V1_BASE}/experiments/${experimentId}/reagents`);
        return response.data || response;
    },

    consumeExperimentReagent: async (experimentId, reagentId) => {
        const response = await apiCall(`${API_V1_BASE}/experiments/${experimentId}/reagents/${reagentId}/consume`, {
            method: 'POST',
        });
        return response.data || response;
    },

    startExperiment: async (experimentId) => {
        const response = await apiCall(`${API_V1_BASE}/experiments/${experimentId}/start`, {
            method: 'POST',
        });
        return response.data || response;
    },

    completeExperiment: async (experimentId) => {
        const response = await apiCall(`${API_V1_BASE}/experiments/${experimentId}/complete`, {
            method: 'POST',
        });
        return response.data || response;
    },

    cancelExperiment: async (experimentId) => {
        const response = await apiCall(`${API_V1_BASE}/experiments/${experimentId}/cancel`, {
            method: 'POST',
        });
        return response.data || response;
    },

    autoUpdateExperimentStatuses: async () => {
        const response = await apiCall(`${API_V1_BASE}/experiments/auto-update-statuses`, {
            method: 'POST',
        });
        return response.data || response;
    },

    diagnoseExperimentDates: async () => {
        const response = await apiCall(`${API_V1_BASE}/experiments/diagnose-dates`);
        return response.data || response;
    },

    addExperimentEquipment: async (experimentId, equipmentData) => {
        const response = await apiCall(`${API_V1_BASE}/experiments/${experimentId}/equipment`, {
            method: 'POST',
            body: JSON.stringify(equipmentData),
        });
        return response.data || response;
    },

    removeExperimentEquipment: async (experimentId, equipmentId) => {
        const response = await apiCall(`${API_V1_BASE}/experiments/${experimentId}/equipment/${equipmentId}`, {
            method: 'DELETE',
        });
        return response.data || response;
    },

    uploadExperimentDocument: async (id, file) => {
        const result = await apiMultipartCall(`${API_V1_BASE}/experiments/${id}/documents`, file);
        return result.data || result;
    },

    uploadExperimentDocuments: async (id, files) => {
        const fd = new FormData();
        for (let i = 0; i < files.length; i++) {
            fd.append('documents', files[i]);
        }
        const result = await apiMultipartCall(`${API_V1_BASE}/experiments/${id}/documents`, fd);
        return result.data || result;
    },

    getExperimentDocumentUrl: async (experimentId, documentId) => {
        const token = getAuthToken();
        return `${API_V1_BASE}/experiments/${experimentId}/documents/${documentId}/view?token=${encodeURIComponent(token)}`;
    },

    downloadExperimentDocument: async (expId, docId, filename) => {
        const blob = await apiBlobCall(`${API_V1_BASE}/experiments/${expId}/documents/${docId}/download`);
        api.triggerDownload(blob, filename);
    },

    downloadAndSaveExperimentDocument: async (expId, docId, filename) => api.downloadExperimentDocument(expId, docId, filename),

    deleteExperimentDocument: async (expId, docId) => {
        return await apiCall(`${API_V1_BASE}/experiments/${expId}/documents/${docId}`, { method: 'DELETE' });
    },

    // ==================== DASHBOARD & REPORTS ====================

    getDashboardStats: async () => {
        const response = await apiCall(`${API_V1_BASE}/dashboard/stats`);
        return response.data || response;
    },
    
    getRecentActivity: async () => {
        const response = await apiCall(`${API_V1_BASE}/dashboard/recent-activity`);
        return response.data || response;
    },

    getDashboardTrends: async () => {
        const response = await apiCall(`${API_V1_BASE}/dashboard/trends`);
        return response.data || response;
    },

    getActivityLog: async (params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        const response = await apiCall(`${API_V1_BASE}/activity?${queryString}`);
        return response.data || response;
    },

    getReports: async (params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        const response = await apiCall(`${API_V1_BASE}/reports?${queryString}`);
        return response.data || response;
    },

    generateReport: async (config, params = {}) => {
        let body = config;
        if (typeof config === 'string') {
            const map = {
                'low-stock': 'low_stock',
                'lowstock': 'low_stock',
                'expiring': 'expiring_soon',
                'expiring-soon': 'expiring_soon',
                'all-batches': 'all_batches',
                'allbatches': 'all_batches',
                'expired': 'expired'
            };
            body = { preset: map[config] || config, preset_params: params, ...params };
        }
        const response = await apiCall(`${API_V1_BASE}/reports/generate`, {
            method: 'POST',
            body: JSON.stringify(body),
        });
        return response.data || response;
    },

    generateReportFallback: async (params = {}) => {
        return api.getAllBatches(params);
    },

    getReportPresets: async () => {
        try {
            const response = await apiCall(`${API_V1_BASE}/reports/presets`);
            return response.data || response;
        } catch (e) {
            console.warn('getReportPresets error:', e);
            return [];
        }
    },

    getReportFields: async () => {
        try {
            const response = await apiCall(`${API_V1_BASE}/reports/fields`);
            return response.data || response;
        } catch (e) { return []; }
    },

    getReportColumns: async () => {
        try {
            const response = await apiCall(`${API_V1_BASE}/reports/columns`);
            return response.data || response;
        } catch (e) { return []; }
    },

    getReportFieldValues: async (field) => {
        try {
            const response = await apiCall(`${API_V1_BASE}/reports/field-values/${field}`);
            return response.data || response;
        } catch (e) { return []; }
    },

    getFieldValues: async (field) => api.getReportFieldValues(field),

    exportReportCSV: async (params = {}) => {
        try {
            const blob = await apiBlobCall(`${API_V1_BASE}/reports/export/csv`, {
                method: 'POST',
                body: JSON.stringify(params),
                headers: {'Content-Type': 'application/json'}
            });
            api.triggerDownload(blob, `report.csv`);
            return true;
        } catch (e) {
            console.warn('exportReportCSV error:', e);
            throw e;
        }
    },

    // ==================== ROOMS ====================

    getRooms: async () => {
        const response = await apiCall(`${API_V1_BASE}/rooms`);
        return response.data || response;
    },

    getRoom: async (id) => {
        const response = await apiCall(`${API_V1_BASE}/rooms/${id}`);
        return response.data || response;
    },

    getAvailableRooms: async () => {
        const response = await apiCall(`${API_V1_BASE}/rooms/available`);
        return response.data || response;
    },

    createRoom: async (data) => apiCall(`${API_V1_BASE}/rooms`, { method: 'POST', body: JSON.stringify(data) }),
    updateRoom: async (id, data) => apiCall(`${API_V1_BASE}/rooms/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    deleteRoom: async (id) => apiCall(`${API_V1_BASE}/rooms/${id}`, { method: 'DELETE' }),

    // ==================== STORAGE ZONES ====================

    getStorageZones: async (roomId) => {
        const params = roomId ? `?room_id=${roomId}` : '';
        const response = await apiCall(`${API_V1_BASE}/storage/zones${params}`);
        return response.data || response;
    },

    getStorageZone: async (id) => {
        const response = await apiCall(`${API_V1_BASE}/storage/zones/${id}`);
        return response.data || response;
    },

    createStorageZone: async (data) => {
        const response = await apiCall(`${API_V1_BASE}/storage/zones`, {
            method: 'POST',
            body: JSON.stringify(data),
        });
        return response.data || response;
    },

    updateStorageZone: async (id, data) => {
        const response = await apiCall(`${API_V1_BASE}/storage/zones/${id}`, {
            method: 'PUT',
            body: JSON.stringify(data),
        });
        return response.data || response;
    },

    deleteStorageZone: async (id) => {
        return apiCall(`${API_V1_BASE}/storage/zones/${id}`, { method: 'DELETE' });
    },

    // ==================== STORAGE POSITIONS ====================

    getStoragePositions: async (zoneId) => {
        const params = zoneId ? `?zone_id=${zoneId}` : '';
        const response = await apiCall(`${API_V1_BASE}/storage/positions${params}`);
        return response.data || response;
    },

    createStoragePosition: async (data) => {
        const response = await apiCall(`${API_V1_BASE}/storage/positions`, {
            method: 'POST',
            body: JSON.stringify(data),
        });
        return response.data || response;
    },

    updateStoragePosition: async (id, data) => {
        const response = await apiCall(`${API_V1_BASE}/storage/positions/${id}`, {
            method: 'PUT',
            body: JSON.stringify(data),
        });
        return response.data || response;
    },

    deleteStoragePosition: async (id) => {
        return apiCall(`${API_V1_BASE}/storage/positions/${id}`, { method: 'DELETE' });
    },

    getPositionItems: async (id) => {
        const response = await apiCall(`${API_V1_BASE}/storage/positions/${id}/items`);
        return response.data || response;
    },

    getZoneItems: async (id) => {
        const response = await apiCall(`${API_V1_BASE}/storage/zones/${id}/items`);
        return response.data || response;
    },

    // ==================== HIERARCHY & SEARCH ====================

    getStorageHierarchy: async () => {
        const response = await apiCall(`${API_V1_BASE}/storage/hierarchy`);
        return response.data || response;
    },

    getLocationPath: async (positionId) => {
        const response = await apiCall(`${API_V1_BASE}/storage/location-path/${positionId}`);
        return response.data || response;
    },

    searchStorageLocations: async (query) => {
        const response = await apiCall(`${API_V1_BASE}/storage/search?q=${encodeURIComponent(query)}`);
        return response.data || response;
    },

    // ==================== BATCH MOVE ====================

    moveBatch: async (batchId, storagePositionId) => {
        return apiCall(`${API_V1_BASE}/batches/${batchId}/move`, {
            method: 'PUT',
            body: JSON.stringify({ storage_position_id: storagePositionId }),
        });
    },

    // ==================== ARCHIVE (admin) ====================

    getArchiveStats: async () => {
        const response = await apiCall(`${API_V1_BASE}/admin/archive/stats`);
        return response.data || response;
    },

    getArchivedReagents: async () => {
        const response = await apiCall(`${API_V1_BASE}/admin/archive/reagents`);
        return response.data || response;
    },

    getArchivedEquipment: async () => {
        const response = await apiCall(`${API_V1_BASE}/admin/archive/equipment`);
        return response.data || response;
    },

    archiveRestore: async (id, entityType) => {
        return apiCall(`${API_V1_BASE}/admin/archive/restore`, {
            method: 'POST',
            body: JSON.stringify({ id, entity_type: entityType }),
        });
    },

    archiveHardDelete: async (id, entityType) => {
        return apiCall(`${API_V1_BASE}/admin/archive/hard-delete`, {
            method: 'DELETE',
            body: JSON.stringify({ id, entity_type: entityType }),
        });
    },

    // ==================== UTILS ====================

    triggerDownload: (blob, filename) => {
        const url = window.URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename || 'download';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        // Revoked at once, the browser may not have started the download yet
        // and saves it as "download" without the file name.
        setTimeout(() => window.URL.revokeObjectURL(url), 30000);
    }
};

export default api;