// utils/exportReport.js
// POST /reports/export -> saves the CSV or XLSX file. Throws an Error with a readable text.

const API_BASE = '/api/v1';

/** Достаёт JWT так же, как это делает api.js (LIMS использует localStorage). */
const getAuthToken = () => {
  try {
    return localStorage.getItem('lims_token') || localStorage.getItem('token') || '';
  } catch {
    return '';
  }
};

/** Извлекает имя файла из Content-Disposition или генерирует фолбэк. */
const filenameFromHeaders = (response, fallback) => {
  const cd = response.headers.get('Content-Disposition') || '';
  const match = cd.match(/filename\*?=(?:UTF-8'')?"?([^"';]+)"?/i);
  return match ? decodeURIComponent(match[1]) : fallback;
};

/** Скачивает blob как файл. */
const downloadBlob = (blob, filename) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
};

/** body: the request of /reports/generate plus format = 'csv' | 'xlsx' */
export const exportReportFile = async (body) => {
  const { format, preset } = body;
  const expectedMime = format === 'xlsx'
    ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    : 'text/csv';
  const token = getAuthToken();
  const response = await fetch(`${API_BASE}/reports/export`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    // Пробуем достать текст ошибки (часто JSON, иногда text)
    let detail = '';
    try { detail = await response.text(); } catch (_) {}
    throw new Error(`Export failed: ${response.status} ${detail.slice(0, 200)}`);
  }

  // Защита от подмены ответа на HTML (SPA-fallback и т.п.)
  const ct = (response.headers.get('Content-Type') || '').toLowerCase();
  if (ct.includes('text/html')) {
    throw new Error('Server returned HTML instead of file. Check auth/routing.');
  }
  if (!ct.includes(expectedMime) && !ct.includes('octet-stream')) {
    console.warn(`Unexpected Content-Type: ${ct}, expected ${expectedMime}`);
  }

  downloadBlob(await response.blob(),
    filenameFromHeaders(response, `report_${preset}_${new Date().toISOString().split('T')[0]}.${format}`));
};
