const PALETTE = [
  '#3266ad', '#c94d3f', '#2e9b6e', '#c97d2f',
  '#7a52b8', '#2b8fad', '#b8525e', '#4a9e6b',
  '#9b6e2b', '#5274c4'
];

const MIN_R = 48;
const MAX_R = 130;

let transactions = [];
let bubbles = [];
let bubbleRAF = null;
let activeBubbleCatId = null;
let bubbleAreaW = 460;
let bubbleAreaH = 560;
let categories = [
  { id: uid(), name: 'Food & Dining',    color: PALETTE[0] },
  { id: uid(), name: 'Shopping',         color: PALETTE[1] },
  { id: uid(), name: 'Transportation',   color: PALETTE[2] },
];
const DEFAULT_NAMES = categories.map(c => c.name);
let txCategoryMap = {};
let dragTxId = null;
let pieChart = null;
let searchQuery = '';
let filterMode = 'all';
let closingDay = null;     // day of the month the statement closes
let selectedCycle = 'all'; // 'all' or a cycle's closing date as a timestamp

function uid() {
  return 'id_' + Math.random().toString(36).slice(2, 9);
}

// ── Persistence ───────────────────────────────────────────────────────────────

function saveCategories() {
  localStorage.setItem('chase_categories', JSON.stringify(categories));
  pushState();
}

function saveTxMap() {
  localStorage.setItem('chase_tx_map', JSON.stringify(txCategoryMap));
  pushState();
}

// What the server last had: { categories, assignments }. Differences from it are
// this device's unsent changes. Null until this browser has synced once.
let synced = null;
let pushing = false;

(function loadPersistedState() {
  closingDay = Number(localStorage.getItem('chase_closing_day')) || null;
  try { synced = JSON.parse(localStorage.getItem('chase_synced')); } catch (_) {}
  const savedCats = localStorage.getItem('chase_categories');
  if (savedCats) try { categories = JSON.parse(savedCats); } catch (_) {}
  // The default categories get random ids, so save them or assignments won't match next load
  else localStorage.setItem('chase_categories', JSON.stringify(categories));
  const savedMap = localStorage.getItem('chase_tx_map');
  if (savedMap) try { txCategoryMap = JSON.parse(savedMap); } catch (_) {}
  // Drop assignments to categories that no longer exist
  const catIds = new Set(categories.map(c => c.id));
  Object.keys(txCategoryMap).forEach(id => {
    if (!catIds.has(txCategoryMap[id])) delete txCategoryMap[id];
  });
})();

function saveClosingDay() {
  localStorage.setItem('chase_closing_day', closingDay ?? '');
  pushState();
}

// ── Billing cycles ───────────────────────────────────────────────────────────

// Closing date for a month; day 31 means the last day of shorter months
function closingDate(year, month) {
  const lastDay = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(closingDay, lastDay));
}

// The closing date (timestamp) of the cycle a charge falls in, or null if undated
function cycleOf(tx) {
  const d = new Date(tx.date);
  if (!closingDay || isNaN(d)) return null;
  const close = closingDate(d.getFullYear(), d.getMonth());
  return (d <= close ? close : closingDate(d.getFullYear(), d.getMonth() + 1)).getTime();
}

function cycleLabel(end) {
  const e = new Date(end);
  const start = closingDate(e.getFullYear(), e.getMonth() - 1);
  start.setDate(start.getDate() + 1);
  const fmt = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return `${fmt(start)} – ${fmt(e)}, ${e.getFullYear()}`;
}

function cycleTransactions() {
  return selectedCycle === 'all' ? transactions : transactions.filter(t => cycleOf(t) === selectedCycle);
}

function renderCycleControls() {
  const totals = new Map();
  transactions.forEach(t => {
    const end = cycleOf(t);
    if (end !== null) totals.set(end, (totals.get(end) || 0) + t.amount);
  });
  const ends = [...totals.keys()].sort((a, b) => b - a);
  if (selectedCycle === 'latest') selectedCycle = ends[0] ?? 'all';
  if (!totals.has(selectedCycle)) selectedCycle = 'all';

  const select = document.getElementById('cycleSelect');
  select.innerHTML = '<option value="all">All charges</option>' + ends.map(end =>
    `<option value="${end}">${cycleLabel(end)} · $${totals.get(end).toFixed(2)}</option>`).join('');
  select.value = selectedCycle;
  select.disabled = !closingDay;
  const input = document.getElementById('closingDayInput');
  if (document.activeElement !== input) input.value = closingDay ?? '';
}

function renderAll() {
  renderTransactions();
  renderCategoryBubbles();
  renderChart();
  updateSummary();
}

// ── CSV Parsing ─────────────────────────────────────────────────────────────

function parseChaseCSV(text) {
  const lines = text.trim().split('\n');
  let headerIdx = -1;
  let headers = [];

  for (let i = 0; i < lines.length; i++) {
    const cols = splitCSVLine(lines[i]).map(c => c.toLowerCase());
    if (cols.some(c => c.includes('description')) && cols.some(c => c.includes('amount'))) {
      headerIdx = i;
      headers = cols;
      break;
    }
  }

  if (headerIdx === -1) {
    // Fallback: assume first line is header
    headerIdx = 0;
    headers = splitCSVLine(lines[0]).map(c => c.toLowerCase());
  }

  const dateCol = headers.findIndex(h => h.includes('transaction date') || h === 'date' || h.includes('post date'));
  const descCol = headers.findIndex(h => h.includes('description') || h.includes('merchant') || h.includes('name'));
  const amtCol  = headers.findIndex(h => h === 'amount' || h.includes('debit'));

  if (descCol === -1 || amtCol === -1) {
    throw new Error('Could not find required columns (Description, Amount) in the CSV.');
  }

  const results = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const cols = splitCSVLine(lines[i]);
    const rawAmt = cols[amtCol] || '';
    const amt = parseFloat(rawAmt.replace(/[^0-9.\-]/g, ''));
    if (isNaN(amt) || amt >= 0) continue; // only debits (negative amounts)
    results.push({
      id:     uid(),
      date:   dateCol >= 0 ? (cols[dateCol] || '') : '',
      name:   cols[descCol] || 'Unknown',
      amount: Math.abs(amt),
    });
  }
  return results;
}

function splitCSVLine(line) {
  const cols = [];
  let cur = '', inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { inQuote = !inQuote; continue; }
    if (ch === ',' && !inQuote) { cols.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  cols.push(cur.trim());
  return cols;
}

// ── Render: Category Manager ────────────────────────────────────────────────

function renderCategoryManager() {
  const el = document.getElementById('categoryManager');
  el.innerHTML = '';
  categories.forEach(cat => {
    const row = document.createElement('div');
    row.className = 'category-row';
    row.innerHTML = `
      <div class="color-dot" style="background:${cat.color}" title="Click to change color" data-id="${cat.id}"></div>
      <input class="cat-input" value="${escHtml(cat.name)}" data-id="${cat.id}" placeholder="Category name">
      <button class="btn-icon" title="Remove category" data-remove="${cat.id}">
        <i class="ti ti-x"></i>
      </button>
    `;
    row.querySelector('input').addEventListener('input', e => {
      cat.name = e.target.value;
      saveCategories();
      renderTransactions();
      renderCategoryBubbles();
      renderChart();
    });
    row.querySelector('[data-remove]').addEventListener('click', () => {
      if (!confirm(`Remove category "${cat.name}"? Assigned transactions will become uncategorized.`)) return;
      Object.keys(txCategoryMap).forEach(tid => {
        if (txCategoryMap[tid] === cat.id) delete txCategoryMap[tid];
      });
      categories = categories.filter(c => c.id !== cat.id);
      saveCategories();
      saveTxMap();
      renderCategoryManager();
      renderTransactions();
      renderCategoryBubbles();
      renderChart();
      updateSummary();
    });
    row.querySelector('.color-dot').addEventListener('click', e => {
      const input = document.createElement('input');
      input.type = 'color';
      input.value = cat.color;
      input.style.position = 'fixed';
      input.style.opacity = '0';
      document.body.appendChild(input);
      input.click();
      input.addEventListener('input', ev => {
        cat.color = ev.target.value;
        saveCategories();
        renderCategoryManager();
        renderTransactions();
        renderCategoryBubbles();
        renderChart();
      });
      input.addEventListener('blur', () => document.body.removeChild(input));
    });
    el.appendChild(row);
  });
}

// ── Render: Transactions ─────────────────────────────────────────────────────

function getVisibleTransactions() {
  return cycleTransactions().filter(tx => {
    const matchSearch = !searchQuery || tx.name.toLowerCase().includes(searchQuery) || tx.date.includes(searchQuery);
    const catId = txCategoryMap[tx.id];
    const matchFilter =
      filterMode === 'all' ? true :
      filterMode === 'categorized' ? !!catId :
      filterMode === 'uncategorized' ? !catId : true;
    return matchSearch && matchFilter;
  });
}

function setTxCategory(txId, catId) {
  if (catId) txCategoryMap[txId] = catId; else delete txCategoryMap[txId];
  saveTxMap();
  const tx = transactions.find(t => t.id === txId);
  if (tx) tx.isNew = false;
  renderTransactions();
  renderCategoryBubbles();
  renderChart();
  updateSummary();
}

function renderTransactions() {
  renderCycleControls();
  const panel = document.getElementById('transactionsPanel');
  panel.innerHTML = '';
  document.getElementById('txCountBadge').textContent = cycleTransactions().length;

  const visible = getVisibleTransactions();

  if (visible.length === 0) {
    panel.innerHTML = '<p style="text-align:center;font-size:13px;color:var(--text-hint);padding:1rem 0;">No transactions match your filter.</p>';
    return;
  }

  visible.forEach(tx => {
    const catId = txCategoryMap[tx.id];
    const cat = catId ? categories.find(c => c.id === catId) : null;
    const div = document.createElement('div');
    div.className = 'tx-card' + (cat ? ' has-category' : '') + (tx.isNew ? ' is-new' : '');
    div.draggable = true;
    div.dataset.txid = tx.id;
    if (cat) div.style.setProperty('--cat-color', cat.color);
    div.innerHTML = `
      <i class="ti ti-grip-vertical drag-handle" aria-hidden="true"></i>
      <div class="tx-info">
        <div class="tx-name" title="${escHtml(tx.name)}">${escHtml(tx.name)}</div>
        <div class="tx-date">${escHtml(tx.date)}</div>
      </div>
      <div class="tx-amount">$${tx.amount.toFixed(2)}</div>
      ${cat ? `<span class="tx-cat-badge" style="background:${cat.color}22;color:${cat.color}">${escHtml(cat.name)}</span>` : ''}
      <select class="tx-cat-select" aria-label="Category for ${escHtml(tx.name)}">
        <option value="">Category…</option>
        ${categories.map(c => `<option value="${c.id}"${c.id === catId ? ' selected' : ''}>${escHtml(c.name || 'Unnamed')}</option>`).join('')}
      </select>
    `;
    div.querySelector('select').addEventListener('change', e => setTxCategory(tx.id, e.target.value));
    div.addEventListener('dragstart', e => {
      dragTxId = tx.id;
      setTimeout(() => div.classList.add('dragging'), 0);
      e.dataTransfer.effectAllowed = 'move';
    });
    div.addEventListener('dragend', () => div.classList.remove('dragging'));
    panel.appendChild(div);
  });
}

// ── Bubble Physics ────────────────────────────────────────────────────────────

function getBubbleRadius(amount, maxAmount) {
  if (maxAmount <= 0 || amount <= 0) return MIN_R;
  return MIN_R + (MAX_R - MIN_R) * Math.sqrt(amount / maxAmount);
}

function stopBubbles() {
  if (bubbleRAF) { cancelAnimationFrame(bubbleRAF); bubbleRAF = null; }
}

function tickBubbles() {
  const maxSpeed = 0.35;

  bubbles.forEach(b => {
    b.vx += (Math.random() - 0.5) * 0.03;
    b.vy += (Math.random() - 0.5) * 0.03;
    b.vx = Math.max(-maxSpeed, Math.min(maxSpeed, b.vx)) * 0.985;
    b.vy = Math.max(-maxSpeed, Math.min(maxSpeed, b.vy)) * 0.985;
    b.x += b.vx;
    b.y += b.vy;
    if (b.x - b.r < 2) { b.x = b.r + 2; b.vx = Math.abs(b.vx); }
    if (b.x + b.r > bubbleAreaW - 2) { b.x = bubbleAreaW - b.r - 2; b.vx = -Math.abs(b.vx); }
    if (b.y - b.r < 2) { b.y = b.r + 2; b.vy = Math.abs(b.vy); }
    if (b.y + b.r > bubbleAreaH - 2) { b.y = bubbleAreaH - b.r - 2; b.vy = -Math.abs(b.vy); }
  });

  for (let i = 0; i < bubbles.length; i++) {
    for (let j = i + 1; j < bubbles.length; j++) {
      const a = bubbles[i], b = bubbles[j];
      const dx = b.x - a.x, dy = b.y - a.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
      const minD = a.r + b.r + 4;
      if (dist < minD) {
        const push = (minD - dist) / dist * 0.5;
        a.x -= dx * push; a.y -= dy * push;
        b.x += dx * push; b.y += dy * push;
        const dot = ((b.vx - a.vx) * dx + (b.vy - a.vy) * dy) / dist;
        if (dot < 0) {
          const nx = dx / dist, ny = dy / dist;
          a.vx += dot * nx * 0.3; a.vy += dot * ny * 0.3;
          b.vx -= dot * nx * 0.3; b.vy -= dot * ny * 0.3;
        }
      }
    }
  }

  bubbles.forEach(b => {
    if (b.el) {
      b.el.style.left = Math.round(b.x - b.r) + 'px';
      b.el.style.top = Math.round(b.y - b.r) + 'px';
    }
  });

  bubbleRAF = requestAnimationFrame(tickBubbles);
}

// ── Render: Category Bubbles ──────────────────────────────────────────────────

function renderCategoryBubbles() {
  const el = document.getElementById('categoryColumns');

  if (activeBubbleCatId !== null) {
    renderBubbleDetail(el);
    return;
  }

  stopBubbles();

  bubbleAreaW = el.clientWidth  || bubbleAreaW;
  bubbleAreaH = el.clientHeight || bubbleAreaH;

  const cycleTxs = cycleTransactions();
  const catTotals = {};
  categories.forEach(cat => {
    catTotals[cat.id] = cycleTxs
      .filter(t => txCategoryMap[t.id] === cat.id)
      .reduce((s, t) => s + t.amount, 0);
  });
  const maxAmount = Math.max(0, ...Object.values(catTotals));

  const catIds = new Set(categories.map(c => c.id));
  bubbles = bubbles.filter(b => catIds.has(b.catId));
  const existingIds = new Set(bubbles.map(b => b.catId));

  categories.forEach(cat => {
    if (!existingIds.has(cat.id)) {
      bubbles.push({
        catId: cat.id,
        x: bubbleAreaW / 2 + (Math.random() - 0.5) * 200,
        y: bubbleAreaH / 2 + (Math.random() - 0.5) * 200,
        vx: (Math.random() - 0.5) * 0.4,
        vy: (Math.random() - 0.5) * 0.4,
        r: MIN_R,
        el: null,
      });
    }
  });

  bubbles.forEach(b => { b.r = getBubbleRadius(catTotals[b.catId] || 0, maxAmount); });

  el.innerHTML = '';

  bubbles.forEach(b => {
    const cat = categories.find(c => c.id === b.catId);
    if (!cat) return;
    const total = catTotals[cat.id] || 0;
    const count = cycleTxs.filter(t => txCategoryMap[t.id] === cat.id).length;
    const r = b.r;
    const nameFontSize = Math.max(10, Math.min(14, Math.round(r * 0.22))) + 'px';
    const amtFontSize  = Math.max(11, Math.min(17, Math.round(r * 0.26))) + 'px';

    const div = document.createElement('div');
    div.className = 'cat-bubble';
    div.dataset.catid = cat.id;
    div.style.cssText = `width:${r*2}px;height:${r*2}px;left:${Math.round(b.x-r)}px;top:${Math.round(b.y-r)}px;background:${cat.color}28;border:2.5px solid ${cat.color};color:${cat.color};`;
    div.innerHTML = `
      <span class="cat-bubble-name" style="font-size:${nameFontSize}">${escHtml(cat.name || 'Unnamed')}</span>
      ${total > 0 ? `<span class="cat-bubble-amount" style="font-size:${amtFontSize}">$${total.toFixed(0)}</span>` : ''}
      ${count > 0 ? `<span class="cat-bubble-count">${count} item${count !== 1 ? 's' : ''}</span>` : ''}
    `;
    b.el = div;

    div.addEventListener('dragover', e => { e.preventDefault(); div.style.background = cat.color + '50'; });
    div.addEventListener('dragleave', e => { if (!div.contains(e.relatedTarget)) div.style.background = cat.color + '28'; });
    div.addEventListener('drop', e => {
      e.preventDefault();
      div.style.background = cat.color + '28';
      if (dragTxId) {
        setTxCategory(dragTxId, cat.id);
        dragTxId = null;
      }
    });
    div.addEventListener('click', () => {
      activeBubbleCatId = cat.id;
      stopBubbles();
      renderBubbleDetail(el);
    });

    el.appendChild(div);
  });

  tickBubbles();
}

function renderBubbleDetail(el) {
  stopBubbles();
  el.innerHTML = '';

  const cat = categories.find(c => c.id === activeBubbleCatId);
  if (!cat) { activeBubbleCatId = null; renderCategoryBubbles(); return; }

  const txsInCat = cycleTransactions().filter(t => txCategoryMap[t.id] === cat.id);
  const total = txsInCat.reduce((s, t) => s + t.amount, 0);

  const panel = document.createElement('div');
  panel.className = 'bubble-detail';
  panel.innerHTML = `
    <div class="bubble-detail-header">
      <div class="color-dot" style="background:${cat.color}"></div>
      <span class="bubble-detail-title">${escHtml(cat.name || 'Unnamed')}</span>
      ${total > 0 ? `<span class="bubble-detail-total">$${total.toFixed(2)}</span>` : ''}
      <span class="bubble-detail-close"><i class="ti ti-arrow-left"></i> Back</span>
    </div>
    <div class="bubble-detail-list">
      ${txsInCat.length === 0
        ? '<div class="bubble-detail-empty">No transactions yet.<br>Drag transactions here from the left panel.</div>'
        : txsInCat.map(t => `
          <div class="cat-tx-chip">
            <span class="chip-name" title="${escHtml(t.name)}">${escHtml(t.name)}</span>
            <span class="chip-amount">$${t.amount.toFixed(2)}</span>
            <span class="chip-remove" data-remove="${t.id}" title="Remove">✕</span>
          </div>`).join('')
      }
    </div>
  `;

  panel.querySelector('.bubble-detail-close').addEventListener('click', () => {
    activeBubbleCatId = null;
    renderCategoryBubbles();
  });

  panel.querySelectorAll('[data-remove]').forEach(btn => {
    btn.addEventListener('click', () => {
      setTxCategory(btn.dataset.remove, null);
    });
  });

  el.appendChild(panel);
}

// ── Render: Chart ────────────────────────────────────────────────────────────

function renderChart() {
  const canvas = document.getElementById('pieChart');
  const emptyEl = document.getElementById('emptyChart');
  const legendEl = document.getElementById('chartLegend');

  const cycleTxs = cycleTransactions();
  const catTotals = categories
    .map(cat => ({
      cat,
      total: cycleTxs.filter(t => txCategoryMap[t.id] === cat.id).reduce((s, t) => s + t.amount, 0)
    }))
    .filter(d => d.total > 0)
    .sort((a, b) => b.total - a.total);

  if (catTotals.length === 0) {
    emptyEl.style.display = 'flex';
    legendEl.innerHTML = '';
    if (pieChart) { pieChart.destroy(); pieChart = null; }
    return;
  }

  emptyEl.style.display = 'none';
  const grandTotal = catTotals.reduce((s, d) => s + d.total, 0);

  legendEl.innerHTML = catTotals.map(d => `
    <div class="legend-item">
      <div class="legend-swatch" style="background:${d.cat.color}"></div>
      <span class="legend-label">${escHtml(d.cat.name || 'Unnamed')}</span>
      <span class="legend-amount">$${d.total.toFixed(2)}</span>
      <span class="legend-pct">${Math.round(d.total / grandTotal * 100)}%</span>
    </div>
  `).join('');

  if (pieChart) pieChart.destroy();
  pieChart = new Chart(canvas, {
    type: 'doughnut',
    data: {
      labels: catTotals.map(d => d.cat.name || 'Unnamed'),
      datasets: [{
        data: catTotals.map(d => parseFloat(d.total.toFixed(2))),
        backgroundColor: catTotals.map(d => d.cat.color),
        borderWidth: 2,
        borderColor: getComputedStyle(document.documentElement).getPropertyValue('--surface').trim() || '#fff',
        hoverOffset: 8,
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '58%',
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: ctx => ` $${ctx.parsed.toFixed(2)} (${Math.round(ctx.parsed / grandTotal * 100)}%)`
          }
        }
      }
    }
  });
}

// ── Summary ───────────────────────────────────────────────────────────────────

function updateSummary() {
  const cycleTxs = cycleTransactions();
  const total = cycleTxs.reduce((s, t) => s + t.amount, 0);
  const catCount = cycleTxs.filter(t => txCategoryMap[t.id]).length;
  const uncatTotal = cycleTxs.filter(t => !txCategoryMap[t.id]).reduce((s, t) => s + t.amount, 0);
  document.getElementById('totalCount').textContent = cycleTxs.length;
  document.getElementById('totalSpent').textContent = '$' + total.toFixed(2);
  document.getElementById('categorizedCount').textContent = `${catCount} / ${cycleTxs.length}`;
  document.getElementById('uncategorizedAmount').textContent = '$' + uncatTotal.toFixed(2);
}

// ── Export ────────────────────────────────────────────────────────────────────

function exportCSV() {
  const rows = [['Date', 'Description', 'Amount', 'Category']];
  cycleTransactions().forEach(tx => {
    const catId = txCategoryMap[tx.id];
    const cat = catId ? categories.find(c => c.id === catId) : null;
    rows.push([tx.date, tx.name, tx.amount.toFixed(2), cat ? cat.name : '']);
  });
  const csv = rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'categorized_transactions.csv';
  a.click();
}

// ── Server transaction sync ───────────────────────────────────────────────────

async function fetchPendingTransactions() {
  let serverTxs;
  try {
    const res = await fetch('/api/transactions');
    if (!res.ok) return;
    serverTxs = await res.json();
  } catch (_) {
    return; // server not running — silently skip
  }

  if (!serverTxs.length) return;

  const existingIds = new Set(transactions.map(t => t.id));
  const newTxs = serverTxs.filter(t => !existingIds.has(t.id));
  if (!newTxs.length) return;

  // Prepend new server transactions and mark uncategorized ones so they stand out
  newTxs.forEach(t => { t.isNew = !txCategoryMap[t.id]; });
  transactions = [...newTxs, ...transactions];

  // Show the main view if this is the first data loaded
  if (document.getElementById('mainContent').classList.contains('hidden')) {
    document.getElementById('mainContent').classList.remove('hidden');
    document.getElementById('dropZone').style.display = 'none';
    renderCategoryManager();
  }

  renderTransactions();
  renderCategoryBubbles();
  renderChart();
  updateSummary();
}

// ── Category sync between devices ─────────────────────────────────────────────

// Unsent changes, or null. CSV rows exist only in this browser, so they aren't sent.
function unsentChanges() {
  const patch = {};
  if (JSON.stringify(categories) !== JSON.stringify(synced.categories)) patch.categories = categories;
  if (closingDay !== (synced.closingDay ?? null)) patch.closingDay = closingDay;
  const serverIds = new Set(transactions.filter(t => t.fromServer).map(t => t.id));
  const assignments = {};
  Object.entries(txCategoryMap).forEach(([id, catId]) => {
    if (synced.assignments[id] !== catId && (serverIds.has(id) || id in synced.assignments)) assignments[id] = catId;
  });
  Object.keys(synced.assignments).forEach(id => {
    if (!(id in txCategoryMap)) assignments[id] = null;
  });
  if (Object.keys(assignments).length) patch.assignments = assignments;
  return Object.keys(patch).length ? patch : null;
}

function setSynced(state) {
  const copy = JSON.stringify(state); // a copy, so editing live categories can't alter it
  synced = JSON.parse(copy);
  localStorage.setItem('chase_synced', copy);
}

// Sends unsent changes; returns false if any remain (they are retried on the next sync)
async function pushState() {
  if (!synced || pushing) return false;
  pushing = true;
  try {
    let patch;
    while ((patch = unsentChanges())) {
      const body = JSON.stringify(patch);
      const res = await fetch('/api/state', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      });
      if (!res.ok) return false;
      const sent = JSON.parse(body); // snapshot: the live objects may have changed since
      const assignments = { ...synced.assignments, ...sent.assignments };
      Object.keys(assignments).forEach(id => { if (!assignments[id]) delete assignments[id]; });
      setSynced({
        categories: sent.categories || synced.categories,
        assignments,
        closingDay: 'closingDay' in sent ? sent.closingDay : synced.closingDay,
      });
    }
    return true;
  } catch (_) {
    return false;
  } finally {
    pushing = false;
  }
}

async function pullState() {
  if (synced && !(await pushState())) return;
  let remote;
  try {
    const res = await fetch('/api/state');
    if (!res.ok) return;
    remote = await res.json();
  } catch (_) {
    return;
  }

  if (!synced) {
    // First sync from this browser: keep what it already had and merge it in
    const local = { categories, map: txCategoryMap };
    setSynced(remote || { categories: [], assignments: {} });
    if (remote) {
      const newId = {};
      categories = [...remote.categories];
      local.categories.forEach(c => {
        const match = categories.find(r => r.id === c.id || r.name === c.name);
        const used = Object.values(local.map).includes(c.id);
        if (match) newId[c.id] = match.id;
        else if (used || !DEFAULT_NAMES.includes(c.name)) { categories.push(c); newId[c.id] = c.id; }
      });
      txCategoryMap = { ...remote.assignments };
      Object.entries(local.map).forEach(([id, catId]) => {
        if (!(id in txCategoryMap) && newId[catId]) txCategoryMap[id] = newId[catId];
      });
      closingDay = remote.closingDay ?? closingDay;
    }
  } else {
    // A change made while fetching wins; it is sent now and the next sync catches up
    if (pushing || unsentChanges()) return;
    if (!remote) { // the server's saved categories are gone: send ours again
      setSynced({ categories: [], assignments: {} });
      await pushState();
      return;
    }
    if (JSON.stringify(remote) === JSON.stringify(synced)) return;
    if (document.activeElement?.classList.contains('cat-input')) return; // mid-rename
    const catIds = new Set(remote.categories.map(c => c.id));
    const csvIds = new Set(transactions.filter(t => !t.fromServer).map(t => t.id));
    const csvMap = Object.entries(txCategoryMap).filter(([id, catId]) => csvIds.has(id) && catIds.has(catId));
    categories = remote.categories;
    closingDay = remote.closingDay ?? null;
    txCategoryMap = { ...Object.fromEntries(csvMap), ...remote.assignments };
    setSynced(remote);
  }

  transactions.forEach(t => { if (t.fromServer) t.isNew = !txCategoryMap[t.id]; });
  saveCategories();
  saveTxMap();
  saveClosingDay();
  if (document.getElementById('mainContent').classList.contains('hidden')) return;
  renderCategoryManager();
  renderTransactions();
  renderCategoryBubbles();
  renderChart();
  updateSummary();
}

let syncing = false;
async function syncWithServer() {
  if (syncing) return;
  syncing = true;
  try {
    await fetchPendingTransactions();
    await pullState();
  } finally {
    syncing = false;
  }
}

// ── Load & Reset ──────────────────────────────────────────────────────────────

// Drops CSV rows already known from an email alert (same amount, within a day).
// Each emailed charge matches at most one row, so repeat purchases still count.
function withoutEmailed(csvTxs, serverTxs) {
  const unmatched = [...serverTxs];
  return csvTxs.filter(tx => {
    const i = unmatched.findIndex(s =>
      s.amount === tx.amount &&
      Math.abs(new Date(s.date) - new Date(tx.date)) <= 36 * 60 * 60 * 1000);
    if (i === -1) return true;
    unmatched.splice(i, 1);
    return false;
  });
}

function loadTransactions(txs) {
  // Keep any server-sourced transactions already in memory
  const serverTxs = transactions.filter(t => t.fromServer);
  const serverIds = new Set(serverTxs.map(t => t.id));
  transactions = [...serverTxs, ...withoutEmailed(txs, serverTxs)];
  // Keep categorizations for emailed transactions; forget the previous CSV's
  txCategoryMap = Object.fromEntries(
    Object.entries(txCategoryMap).filter(([id]) => serverIds.has(id) || (synced && id in synced.assignments))
  );
  document.getElementById('mainContent').classList.remove('hidden');
  document.getElementById('dropZone').style.display = 'none';
  renderCategoryManager();
  renderTransactions();
  renderCategoryBubbles();
  renderChart();
  updateSummary();
}

function readFile(file) {
  if (!file || !file.name.toLowerCase().endsWith('.csv')) {
    alert('Please upload a .csv file.');
    return;
  }
  const reader = new FileReader();
  reader.onload = e => {
    try {
      const txs = parseChaseCSV(e.target.result);
      if (txs.length === 0) {
        alert('No debit transactions found. Make sure this is a Chase activity CSV with negative amounts.');
        return;
      }
      loadTransactions(txs);
    } catch (err) {
      alert('Error parsing CSV: ' + err.message);
    }
  };
  reader.readAsText(file);
}

// ── Utility ───────────────────────────────────────────────────────────────────

function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Event Listeners ───────────────────────────────────────────────────────────

document.getElementById('addCatBtn').addEventListener('click', () => {
  const usedColors = new Set(categories.map(c => c.color));
  const color = PALETTE.find(p => !usedColors.has(p)) || PALETTE[categories.length % PALETTE.length];
  categories.push({ id: uid(), name: 'New category', color });
  saveCategories();
  renderCategoryManager();
  renderTransactions();
  renderCategoryBubbles();
  renderChart();
});

document.getElementById('exportBtn').addEventListener('click', exportCSV);
// A new file replaces the previous CSV; emailed transactions stay
document.getElementById('resetBtn').addEventListener('click', () => {
  const input = document.getElementById('fileInput');
  input.value = ''; // so picking the same file again still fires 'change'
  input.click();
});

document.getElementById('browseBtn').addEventListener('click', () => {
  document.getElementById('fileInput').click();
});

document.getElementById('fileInput').addEventListener('change', e => {
  if (e.target.files[0]) readFile(e.target.files[0]);
});

const dropZone = document.getElementById('dropZone');
dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('drag-over'); });
dropZone.addEventListener('dragleave', e => {
  if (!dropZone.contains(e.relatedTarget)) dropZone.classList.remove('drag-over');
});
dropZone.addEventListener('drop', e => {
  e.preventDefault();
  dropZone.classList.remove('drag-over');
  const file = e.dataTransfer.files[0];
  if (file) readFile(file);
});

document.getElementById('searchInput').addEventListener('input', e => {
  searchQuery = e.target.value.toLowerCase().trim();
  renderTransactions();
});

document.getElementById('filterSelect').addEventListener('change', e => {
  filterMode = e.target.value;
  renderTransactions();
});

document.getElementById('cycleSelect').addEventListener('change', e => {
  selectedCycle = e.target.value === 'all' ? 'all' : Number(e.target.value);
  renderAll();
});

document.getElementById('closingDayInput').addEventListener('change', e => {
  const day = Number(e.target.value);
  if (e.target.value && !(Number.isInteger(day) && day >= 1 && day <= 31)) {
    e.target.value = closingDay ?? '';
    return;
  }
  closingDay = day || null;
  selectedCycle = 'latest'; // show the newest cycle that has charges
  saveClosingDay();
  renderAll();
});

const categoryColumnsEl = document.getElementById('categoryColumns');
categoryColumnsEl.addEventListener('dragover', e => {
  e.preventDefault();
  const rect = categoryColumnsEl.getBoundingClientRect();
  const threshold = 60;
  const speed = 6;
  if (e.clientY - rect.top < threshold) {
    categoryColumnsEl.scrollTop -= speed;
  } else if (rect.bottom - e.clientY < threshold) {
    categoryColumnsEl.scrollTop += speed;
  }
});

// Sync on load, every 30 seconds, and when returning to the app
syncWithServer();
setInterval(syncWithServer, 30_000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) syncWithServer();
});
