#!/usr/bin/env node
'use strict';

require('dotenv').config();

const http = require('http');
const fs   = require('fs');
const path = require('path');

const webPush   = require('web-push');
const { google } = require('googleapis');

// ── Config ────────────────────────────────────────────────────────────────────

const PORT       = process.env.PORT || 3000;
const FILES_DIR  = path.join(__dirname, 'files');
const DATA_DIR   = path.join(__dirname, 'data');
const POLL_MS    = 60_000; // check Gmail every 60 seconds

const VAPID_FILE  = path.join(DATA_DIR, 'vapid-keys.json');
const SUBS_FILE   = path.join(DATA_DIR, 'push-subscriptions.json');
const PENDING_FILE = path.join(DATA_DIR, 'pending-transactions.json');
const STATE_FILE  = path.join(DATA_DIR, 'gmail-state.json');

// ── Ensure data/ exists ───────────────────────────────────────────────────────

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ── VAPID setup ───────────────────────────────────────────────────────────────

if (!fs.existsSync(VAPID_FILE)) {
  console.error('✗ VAPID keys not found. Run: node setup.js');
  process.exit(1);
}
const { publicKey, privateKey } = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
webPush.setVapidDetails('mailto:admin@localhost', publicKey, privateKey);

// ── Simple file-based data helpers ───────────────────────────────────────────

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (_) { return fallback; }
}
function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

// ── Gmail polling ─────────────────────────────────────────────────────────────

function buildGmailClient() {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN) return null;
  const auth = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });
  return google.gmail({ version: 'v1', auth });
}

function parseChaseSubject(subject) {
  // Pattern 1: "Your $47.23 transaction with TRADER JOE'S" / "You made a $8.07 transaction with QFC"
  let m = subject.match(/(?:Your|You made a) \$([0-9,]+\.\d{2}) transaction with (.+)/i);
  if (m) return { amount: parseFloat(m[1].replace(',', '')), name: m[2].trim().toUpperCase() };

  // Pattern 2: "A transaction of $47.23 was made at TRADER JOE'S"
  m = subject.match(/transaction of \$([0-9,]+\.\d{2}) (?:was made )?at (.+)/i);
  if (m) return { amount: parseFloat(m[1].replace(',', '')), name: m[2].trim().toUpperCase() };

  // Pattern 3: "Your transaction of $47.23 at TRADER JOE'S"
  m = subject.match(/Your transaction of \$([0-9,]+\.\d{2}) at (.+)/i);
  if (m) return { amount: parseFloat(m[1].replace(',', '')), name: m[2].trim().toUpperCase() };

  // Pattern 4: "Merchant name $47.23" / "You made a $47.23 purchase at MERCHANT"
  m = subject.match(/purchase of \$([0-9,]+\.\d{2}) at (.+)/i);
  if (m) return { amount: parseFloat(m[1].replace(',', '')), name: m[2].trim().toUpperCase() };

  m = subject.match(/\$([0-9,]+\.\d{2}) purchase at (.+)/i);
  if (m) return { amount: parseFloat(m[1].replace(',', '')), name: m[2].trim().toUpperCase() };

  return null;
}

function uid() {
  return 'id_' + Math.random().toString(36).slice(2, 9);
}

async function pollGmail(gmail) {
  const state = readJSON(STATE_FILE, { lastCheckedAt: null, processedIds: [] });
  const pending = readJSON(PENDING_FILE, []);

  // Prune processedIds older than 7 days to keep the file small
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  state.processedIds = (state.processedIds || []).filter(e => e.ts > cutoff);
  const processedSet = new Set(state.processedIds.map(e => e.id));

  let query = 'from:no.reply.alerts@chase.com subject:transaction newer_than:2d';

  let res;
  try {
    res = await gmail.users.messages.list({ userId: 'me', q: query, maxResults: 20 });
  } catch (err) {
    console.error('[Gmail] list error:', err.message);
    return;
  }

  const messages = res.data.messages || [];
  let newCount = 0;

  for (const msg of messages) {
    if (processedSet.has(msg.id)) continue;

    let subject = '';
    let date = '';
    try {
      const full = await gmail.users.messages.get({
        userId: 'me', id: msg.id, format: 'metadata',
        metadataHeaders: ['Subject', 'Date'],
      });
      const headers = full.data.payload.headers || [];
      subject = headers.find(h => h.name === 'Subject')?.value || '';
      date    = headers.find(h => h.name === 'Date')?.value || '';
    } catch (err) {
      console.error('[Gmail] get error:', err.message);
      continue;
    }

    const parsed = parseChaseSubject(subject);
    if (!parsed) {
      console.log(`[Gmail] Unrecognized subject (skipping): "${subject}"`);
      state.processedIds.push({ id: msg.id, ts: Date.now() });
      continue;
    }

    // Format date as MM/DD/YYYY
    const d = date ? new Date(date) : new Date();
    const fmtDate = `${String(d.getMonth()+1).padStart(2,'0')}/${String(d.getDate()).padStart(2,'0')}/${d.getFullYear()}`;

    const tx = {
      id:         uid(),
      date:       fmtDate,
      name:       parsed.name,
      amount:     parsed.amount,
      fromServer: true,
      emailId:    msg.id,
    };

    pending.push(tx);
    state.processedIds.push({ id: msg.id, ts: Date.now() });
    newCount++;

    console.log(`[Gmail] New transaction: ${parsed.name} $${parsed.amount}`);
    await sendPushToAll(tx);
  }

  state.lastCheckedAt = new Date().toISOString();
  writeJSON(STATE_FILE, state);
  if (newCount > 0) writeJSON(PENDING_FILE, pending);
}

// ── Web Push ──────────────────────────────────────────────────────────────────

async function sendPushToAll(tx) {
  const subs = readJSON(SUBS_FILE, []);
  const payload = JSON.stringify({
    title: `New charge: $${tx.amount.toFixed(2)}`,
    body:  `${tx.name} — tap to categorize`,
    txId:  tx.id,
  });

  const results = await Promise.allSettled(
    subs.map(sub => webPush.sendNotification(sub, payload))
  );

  // Remove expired/invalid subscriptions
  const valid = subs.filter((_, i) => results[i].status === 'fulfilled');
  if (valid.length !== subs.length) writeJSON(SUBS_FILE, valid);
}

// ── MIME type map ─────────────────────────────────────────────────────────────

const MIME = {
  '.html': 'text/html',
  '.css':  'text/css',
  '.js':   'application/javascript',
  '.json': 'application/json',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
  '.svg':  'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
};

// ── HTTP server ───────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = parsed.pathname;

  // CORS for local dev
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  // ── API routes ──────────────────────────────────────────────────────────────

  // GET /api/vapid-public-key
  if (req.method === 'GET' && pathname === '/api/vapid-public-key') {
    return json(res, { publicKey });
  }

  // GET /api/transactions
  if (req.method === 'GET' && pathname === '/api/transactions') {
    return json(res, readJSON(PENDING_FILE, []));
  }

  // POST /api/push-subscribe
  if (req.method === 'POST' && pathname === '/api/push-subscribe') {
    const body = await readBody(req);
    let sub;
    try { sub = JSON.parse(body); } catch (_) { return err(res, 400, 'Invalid JSON'); }
    const subs = readJSON(SUBS_FILE, []);
    const exists = subs.some(s => s.endpoint === sub.endpoint);
    if (!exists) { subs.push(sub); writeJSON(SUBS_FILE, subs); }
    return json(res, { ok: true });
  }

  // DELETE /api/transactions/:id
  if (req.method === 'DELETE' && pathname.startsWith('/api/transactions/')) {
    const id = pathname.slice('/api/transactions/'.length);
    const pending = readJSON(PENDING_FILE, []);
    const filtered = pending.filter(t => t.id !== id);
    writeJSON(PENDING_FILE, filtered);
    return json(res, { ok: true });
  }

  // ── Static files ────────────────────────────────────────────────────────────

  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.join(FILES_DIR, filePath);

  // Security: prevent path traversal
  if (!filePath.startsWith(FILES_DIR)) return err(res, 403, 'Forbidden');

  if (!fs.existsSync(filePath)) return err(res, 404, 'Not found');

  const ext  = path.extname(filePath);
  const mime = MIME[ext] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': mime });
  fs.createReadStream(filePath).pipe(res);
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}
function err(res, status, msg) {
  res.writeHead(status, { 'Content-Type': 'text/plain' });
  res.end(msg);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

// ── Start ─────────────────────────────────────────────────────────────────────

server.listen(PORT, () => {
  console.log(`\n✓ Server running at http://localhost:${PORT}`);
  console.log('  Open that URL in your browser to get started.\n');
});

// Start Gmail polling if credentials are available
const gmail = buildGmailClient();
if (gmail) {
  console.log('✓ Gmail polling active — checking every 60 seconds');
  pollGmail(gmail); // immediate first check
  setInterval(() => pollGmail(gmail), POLL_MS);
} else {
  console.warn('⚠ Gmail credentials not found in .env — run node setup.js to enable notifications');
}
