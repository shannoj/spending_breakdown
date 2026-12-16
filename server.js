#!/usr/bin/env node
'use strict';

require('dotenv').config();

const http = require('http');
const fs   = require('fs');
const path = require('path');
const os     = require('os');
const crypto = require('crypto');

const webPush   = require('web-push');
const { google } = require('googleapis');

// ── Config ────────────────────────────────────────────────────────────────────

const PORT       = process.env.PORT || 3000;
const FILES_DIR  = path.join(__dirname, 'files');
const DATA_DIR   = path.join(__dirname, 'data');
const POLL_MS    = 60_000; // check Gmail every 60 seconds
const DAY_MS     = 24 * 60 * 60 * 1000;
const OVERLAP_MS = 7 * DAY_MS; // how far before the last successful check to search

const VAPID_FILE  = path.join(DATA_DIR, 'vapid-keys.json');
const SUBS_FILE   = path.join(DATA_DIR, 'push-subscriptions.json');
// Every emailed transaction, categorized or not (the name predates keeping them all)
const PENDING_FILE = path.join(DATA_DIR, 'pending-transactions.json');
const STATE_FILE  = path.join(DATA_DIR, 'gmail-state.json');
const CATEGORY_FILE = path.join(DATA_DIR, 'categories.json');
const KEY_FILE    = path.join(DATA_DIR, 'access-key.txt');

// ── Ensure data/ exists ───────────────────────────────────────────────────────

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ── VAPID setup ───────────────────────────────────────────────────────────────

if (!fs.existsSync(VAPID_FILE)) {
  console.error('✗ VAPID keys not found. Run: node setup.js');
  process.exit(1);
}
const { publicKey, privateKey } = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
webPush.setVapidDetails('mailto:admin@localhost', publicKey, privateKey);

// ── Access key ────────────────────────────────────────────────────────────────
// This computer needs no key; any other device must present it once.

if (!fs.existsSync(KEY_FILE)) {
  fs.writeFileSync(KEY_FILE, crypto.randomBytes(8).toString('hex'), { mode: 0o600 });
}
const ACCESS_KEY = fs.readFileSync(KEY_FILE, 'utf8').trim();
if (!ACCESS_KEY) {
  console.error('✗ data/access-key.txt is empty. Delete it and restart to get a new key.');
  process.exit(1);
}

function keyMatches(value) {
  const a = Buffer.from(value || '');
  const b = Buffer.from(ACCESS_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// The Host check matters: tunnels and DNS-rebinding sites also arrive via loopback
function isThisComputer(req) {
  const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  return loopback && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '');
}

function hasKeyCookie(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)access_key=([^;]*)/);
  return !!m && keyMatches(m[1]);
}

const KEY_PAGE = `<!DOCTYPE html><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Access key</title>
<body style="font-family:system-ui;max-width:320px;margin:20vh auto;padding:0 16px">
<h1 style="font-size:20px">Enter access key</h1>
<p>It is printed in the terminal where the server runs.</p>
<form action="/"><input name="key" aria-label="Access key" autocapitalize="none" autocomplete="off" style="font-size:16px;padding:8px">
<button style="font-size:16px;padding:8px">Open</button></form>`;

// ── Simple file-based data helpers ───────────────────────────────────────────

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (_) { return fallback; }
}
function writeJSON(file, data) {
  // Write then rename, so a crash mid-write can't corrupt the saved file
  fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2));
  fs.renameSync(file + '.tmp', file);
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

let polling = false;

async function pollGmail(gmail) {
  if (polling) return; // a long catch-up can outlast the poll interval
  polling = true;
  try {
    await checkGmail(gmail);
  } catch (err) {
    console.error('[Gmail] poll error:', err.message);
  } finally {
    polling = false;
  }
}

async function checkGmail(gmail) {
  const startedAt = Date.now();
  const state = readJSON(STATE_FILE, { lastCheckedAt: null, processedIds: [] });

  // Prune old processedIds to keep the file small
  const cutoff = startedAt - 30 * DAY_MS;
  state.processedIds = (state.processedIds || []).filter(e => e.ts > cutoff);
  const seen = new Set([
    ...state.processedIds.map(e => e.id),
    ...readJSON(PENDING_FILE, []).map(t => t.emailId),
  ]);

  // Search from the last successful check, so time spent offline is caught up
  const lastChecked = Date.parse(state.lastCheckedAt) || startedAt;
  const after = Math.floor((lastChecked - OVERLAP_MS) / 1000);
  const query = `from:no.reply.alerts@chase.com subject:transaction after:${after}`;

  const messages = [];
  let pageToken;
  try {
    do {
      const res = await gmail.users.messages.list({ userId: 'me', q: query, maxResults: 100, pageToken });
      messages.push(...(res.data.messages || []));
      pageToken = res.data.nextPageToken;
    } while (pageToken);
  } catch (err) {
    console.error('[Gmail] list error:', err.message);
    if (/invalid_grant/.test(err.message)) {
      console.error('  Google sign-in has expired. Run: npm run reauth, then restart the server.');
    }
    return;
  }

  const newTxs = [];
  const toNotify = [];
  let failed = false;

  for (const msg of messages) {
    if (seen.has(msg.id)) continue;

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
      failed = true;
      continue;
    }

    state.processedIds.push({ id: msg.id, ts: Date.now() });

    const parsed = parseChaseSubject(subject);
    if (!parsed) {
      console.log(`[Gmail] Unrecognized subject (skipping): "${subject}"`);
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

    newTxs.push(tx);
    // Don't send a burst of notifications for old charges when catching up
    if (startedAt - d.getTime() < DAY_MS) toNotify.push(tx);
    console.log(`[Gmail] New transaction: ${parsed.name} $${parsed.amount}`);
  }

  // Save transactions before marking their emails processed or notifying
  if (newTxs.length) writeJSON(PENDING_FILE, [...readJSON(PENDING_FILE, []), ...newTxs]);
  // If an email couldn't be read, keep the old start point so it is retried
  if (!failed) state.lastCheckedAt = new Date(startedAt).toISOString();
  writeJSON(STATE_FILE, state);

  for (const tx of toNotify) await sendPushToAll(tx);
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

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(e => {
    console.error('[HTTP] request error:', e.message);
    if (res.headersSent) res.destroy(); else err(res, 500, 'Server error');
  });
});

async function handleRequest(req, res) {
  let parsed;
  try { parsed = new URL(req.url, `http://localhost:${PORT}`); }
  catch (_) { return err(res, 400, 'Bad request'); }
  const pathname = parsed.pathname;

  if (!isThisComputer(req) && !hasKeyCookie(req)) {
    if (pathname === '/' && keyMatches(parsed.searchParams.get('key'))) {
      res.writeHead(302, {
        'Set-Cookie': `access_key=${ACCESS_KEY}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000`,
        'Location': '/',
      });
      return res.end();
    }
    res.writeHead(401, { 'Content-Type': 'text/html' });
    return res.end(KEY_PAGE);
  }

  // Other websites can't send JSON here without a CORS preflight, which we never approve
  if (req.method === 'POST' && !/^application\/json\b/i.test(req.headers['content-type'] || '')) {
    return err(res, 415, 'Expected JSON');
  }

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
    if (typeof sub?.endpoint !== 'string') return err(res, 400, 'Invalid subscription');
    const subs = readJSON(SUBS_FILE, []);
    const exists = subs.some(s => s.endpoint === sub.endpoint);
    if (!exists) { subs.push(sub); writeJSON(SUBS_FILE, subs); }
    return json(res, { ok: true });
  }

  // GET /api/state — categories and assignments, shared by all devices (null until first save)
  if (req.method === 'GET' && pathname === '/api/state') {
    return json(res, readJSON(CATEGORY_FILE, null));
  }

  // POST /api/state — { categories?: full list, assignments?: { txId: categoryId | null }, closingDay?: 1-31 | null }
  if (req.method === 'POST' && pathname === '/api/state') {
    const body = await readBody(req);
    let patch;
    try { patch = JSON.parse(body); } catch (_) { return err(res, 400, 'Invalid JSON'); }
    const state = readJSON(CATEGORY_FILE, { categories: [], assignments: {} });

    if (patch?.categories) {
      const ok = Array.isArray(patch.categories) && patch.categories.every(c =>
        /^id_\w+$/.test(c?.id) && /^#[0-9a-f]{6}$/i.test(c.color) && typeof c.name === 'string');
      if (!ok) return err(res, 400, 'Invalid categories');
      state.categories = patch.categories.map(({ id, name, color }) => ({ id, name, color }));
    }
    if (patch?.closingDay !== undefined) {
      const day = patch.closingDay;
      if (day !== null && !(Number.isInteger(day) && day >= 1 && day <= 31)) return err(res, 400, 'Invalid closing day');
      state.closingDay = day;
    }
    Object.assign(state.assignments, patch?.assignments);
    // Drop cleared assignments and those whose category is gone
    const catIds = new Set(state.categories.map(c => c.id));
    state.assignments = Object.fromEntries(
      Object.entries(state.assignments).filter(([, catId]) => catIds.has(catId))
    );
    writeJSON(CATEGORY_FILE, state);
    return json(res, { ok: true });
  }

  // ── Static files ────────────────────────────────────────────────────────────

  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.join(FILES_DIR, filePath);

  // Security: prevent path traversal
  if (!filePath.startsWith(FILES_DIR + path.sep)) return err(res, 403, 'Forbidden');

  if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return err(res, 404, 'Not found');

  const ext  = path.extname(filePath);
  const mime = MIME[ext] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': mime });
  fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
}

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
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1_000_000) { req.destroy(); reject(new Error('Request too large')); }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

// ── Start ─────────────────────────────────────────────────────────────────────

server.listen(PORT, () => {
  console.log(`\n✓ Server running at http://localhost:${PORT}`);
  console.log('  Open that URL in your browser to get started.');
  const lan = Object.values(os.networkInterfaces()).flat().filter(i => i.family === 'IPv4' && !i.internal);
  if (lan.length) {
    console.log('\n  On your phone (same Wi-Fi), open:');
    lan.forEach(i => console.log(`  http://${i.address}:${PORT}/?key=${ACCESS_KEY}`));
    console.log('  Keep that link private: it gives access to your transactions.');
  }
  console.log('');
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
