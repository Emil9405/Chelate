// components/labels/zoneContentsSheet.js
// A4 list of every reagent stored in one storage zone (cabinet, fridge...),
// shelf by shelf: to hang on the cabinet door or keep with the inventory file.
//
// Input: rows of GET /storage/zones/{id}/items (one row per bottle).
// Bottles of the same batch on the same shelf collapse into one line.

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const fmtDate = (value) => {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('ru-RU');
};

const fmtQty = (q) => {
  const n = Number(q);
  if (!Number.isFinite(n)) return '';
  return String(Math.round(n * 1000) / 1000);
};

// Same rule as the bottle labels: only GHS01..GHS09 go into an image URL
const ghsCodes = (value) => (value || '')
  .split(',').map(c => c.trim().toUpperCase()).filter(c => /^GHS0[1-9]$/.test(c));

const isOpened = (row) => row.is_opened === true || row.is_opened === 1 || row.container_status === 'partial';

/** Shelf -> lines (one line per batch), empty bottles left out */
export const groupZoneContents = (items) => {
  const shelves = new Map();
  for (const row of items || []) {
    if (row.container_status === 'empty' || row.container_status === 'disposed') continue;
    const shelfKey = row.position_id || 'unplaced';
    if (!shelves.has(shelfKey)) {
      shelves.set(shelfKey, { name: row.position_name || '—', lines: new Map() });
    }
    const shelf = shelves.get(shelfKey);
    if (!shelf.lines.has(row.batch_id)) {
      shelf.lines.set(row.batch_id, {
        reagent_name: row.reagent_name,
        formula: row.formula,
        cas_number: row.cas_number,
        batch_number: row.batch_number,
        lot_number: row.lot_number,
        unit: row.unit,
        expiry_date: row.expiry_date,
        batch_status: row.batch_status,
        hazard_pictograms: row.hazard_pictograms,
        sealed: 0,
        opened: 0,
        quantity: 0,
      });
    }
    const line = shelf.lines.get(row.batch_id);
    if (isOpened(row)) line.opened += 1; else line.sealed += 1;
    line.quantity += Number(row.container_quantity) || 0;
  }
  return Array.from(shelves.values()).map(s => ({
    name: s.name,
    lines: Array.from(s.lines.values()).sort((a, b) =>
      String(a.reagent_name).localeCompare(String(b.reagent_name), undefined, { sensitivity: 'base' })),
  }));
};

const css = `
  @page { size: A4 portrait; margin: 12mm 10mm 14mm; }
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; color: #111; margin: 0; font-size: 9.5pt; }
  header { display: flex; justify-content: space-between; align-items: flex-end;
           border-bottom: 2px solid #111; padding-bottom: 4mm; margin-bottom: 4mm; }
  h1 { font-size: 16pt; margin: 0 0 1mm; }
  .sub { color: #444; font-size: 9.5pt; }
  .meta { text-align: right; color: #444; font-size: 9pt; line-height: 1.4; }
  h2 { font-size: 11pt; margin: 5mm 0 1.5mm; padding: 1mm 2mm; background: #eee; border-left: 3px solid #111;
       break-after: avoid; page-break-after: avoid; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  td { overflow-wrap: anywhere; }
  thead { display: table-header-group; }
  th { text-align: left; font-size: 8pt; text-transform: uppercase; letter-spacing: .03em; color: #444;
       border-bottom: 1px solid #111; padding: 1.2mm 1.5mm; }
  td { border-bottom: 0.5px solid #bbb; padding: 1.4mm 1.5mm; vertical-align: top; }
  tr { break-inside: avoid; page-break-inside: avoid; }
  .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .c { text-align: center; white-space: nowrap; }
  .name { font-weight: bold; }
  .small { color: #555; font-size: 8pt; }
  .mono { font-family: "Courier New", monospace; font-size: 8.5pt; }
  .expired { font-weight: bold; text-decoration: underline; }
  .ghs img { width: 6mm; height: 6mm; margin-right: .5mm; vertical-align: middle; }
  .ghs .code { font-size: 7pt; color: #555; }
  .empty { padding: 10mm; text-align: center; color: #666; }
  footer { margin-top: 6mm; font-size: 8pt; color: #666; border-top: 0.5px solid #bbb; padding-top: 2mm;
           display: flex; justify-content: space-between; }
  @media screen { body { max-width: 190mm; margin: 10mm auto; } }
`;

/**
 * Printable HTML for the contents of one zone.
 * @param {object} zone   { name, zone_type_label?, storage_condition_label? }
 * @param {string} roomName
 * @param {Array}  items  rows of /storage/zones/{id}/items
 */
export const buildZoneContentsDocument = (zone, roomName, items, {
  autoPrint = false, assetBase = '', showGhs = true,
} = {}) => {
  const shelves = groupZoneContents(items);
  const now = new Date();
  const lineCount = shelves.reduce((s, sh) => s + sh.lines.length, 0);
  const bottleCount = shelves.reduce((s, sh) => s + sh.lines.reduce((t, l) => t + l.sealed + l.opened, 0), 0);

  const ghsCell = (value) => {
    const codes = ghsCodes(value);
    if (!codes.length) return '';
    return showGhs
      ? codes.map(c => `<img src="${assetBase}/assets/ghs/${c}.svg" alt="${c}" title="${c}">`).join('')
      : `<span class="code">${codes.map(c => c.replace('GHS0', '')).join(' ')}</span>`;
  };

  const lineHtml = (l) => {
    const exp = fmtDate(l.expiry_date);
    const expired = l.expiry_date && new Date(l.expiry_date) < now;
    const bottles = [l.sealed && `${l.sealed} sealed`, l.opened && `${l.opened} opened`].filter(Boolean)
      .map(escapeHtml).join('<br>');
    return `<tr>
      <td><div class="name">${escapeHtml(l.reagent_name)}</div>${l.formula ? `<div class="small">${escapeHtml(l.formula)}</div>` : ''}</td>
      <td class="mono">${escapeHtml(l.cas_number || '')}</td>
      <td><div class="mono">${escapeHtml(l.batch_number || '')}</div>${l.lot_number ? `<div class="small">${escapeHtml(l.lot_number)}</div>` : ''}</td>
      <td class="c">${bottles}</td>
      <td class="num">${escapeHtml(fmtQty(l.quantity))} ${escapeHtml(l.unit || '')}</td>
      <td class="c${expired ? ' expired' : ''}">${escapeHtml(exp)}</td>
      <td class="ghs">${ghsCell(l.hazard_pictograms)}</td>
    </tr>`;
  };

  const body = shelves.length === 0
    ? '<div class="empty">No reagents are stored in this zone.</div>'
    : shelves.map(sh => `
      <h2>${escapeHtml(sh.name)} <span class="small">· ${sh.lines.length} reagent${sh.lines.length !== 1 ? 's' : ''}</span></h2>
      <table>
        <thead><tr>
          <th style="width:27%">Reagent</th><th style="width:12%">CAS</th><th style="width:14%">Batch / lot</th>
          <th class="c" style="width:11%">Bottles</th><th class="num" style="width:12%">Quantity</th>
          <th class="c" style="width:11%">Expiry</th><th style="width:13%">GHS</th>
        </tr></thead>
        <tbody>${sh.lines.map(lineHtml).join('')}</tbody>
      </table>`).join('');

  const subtitle = [roomName, zone.zone_type_label, zone.storage_condition_label].filter(Boolean).join(' · ');
  const printed = `${now.toLocaleDateString('ru-RU')} ${now.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
  const printScript = autoPrint
    ? `<script>window.addEventListener('load', function () { setTimeout(function () { window.focus(); window.print(); }, 250); });</script>`
    : '';

  return `<!doctype html><html><head><meta charset="utf-8">
    <title>${escapeHtml(`${zone.name} — contents`)}</title><style>${css}</style></head>
    <body>
      <header>
        <div><h1>${escapeHtml(zone.name)}</h1><div class="sub">${escapeHtml(subtitle)}</div></div>
        <div class="meta">${lineCount} reagent line${lineCount !== 1 ? 's' : ''} · ${bottleCount} bottle${bottleCount !== 1 ? 's' : ''}<br>Printed ${escapeHtml(printed)}</div>
      </header>
      ${body}
      <footer><span>Chelate LIMS — stock at the time of printing</span><span>Checked by: ____________________</span></footer>
      ${printScript}
    </body></html>`;
};
