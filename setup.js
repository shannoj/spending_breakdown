#!/usr/bin/env node
/**
 * One-time setup: generates VAPID keys and walks through Google OAuth.
 * Run once with: node setup.js
 * If Google access expires (invalid_grant): npm run reauth
 */

const fs   = require('fs');
const path = require('path');
const http = require('http');
const { execSync } = require('child_process');

const webPush   = require('web-push');
const { google } = require('googleapis');

const DATA_DIR   = path.join(__dirname, 'data');
const VAPID_FILE = path.join(DATA_DIR, 'vapid-keys.json');
const ENV_FILE   = path.join(__dirname, '.env');

// ── Ensure data/ exists ───────────────────────────────────────────────────────

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ── Step 1: VAPID keys ────────────────────────────────────────────────────────

let vapidKeys;
if (fs.existsSync(VAPID_FILE)) {
  vapidKeys = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
  console.log('✓ VAPID keys already exist — skipping generation.');
} else {
  vapidKeys = webPush.generateVAPIDKeys();
  fs.writeFileSync(VAPID_FILE, JSON.stringify(vapidKeys, null, 2));
  console.log('✓ VAPID keys generated and saved to data/vapid-keys.json');
}

// ── Step 2: Google OAuth ──────────────────────────────────────────────────────

// Check if .env already has a refresh token
const existingEnv = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';
const reauth = process.argv.includes('--reauth');
const saved = require('dotenv').parse(existingEnv);
if (!reauth && existingEnv.includes('GOOGLE_REFRESH_TOKEN=') && !existingEnv.includes('GOOGLE_REFRESH_TOKEN=\n')) {
  console.log('✓ Google credentials already in .env — skipping OAuth.');
  printSummary(vapidKeys);
  process.exit(0);
}

const reuse = reauth && saved.GOOGLE_CLIENT_ID && saved.GOOGLE_CLIENT_SECRET;
if (!reuse) {
  console.log('\n── Google OAuth Setup ──────────────────────────────────────────────');
  console.log('You need a Google Cloud project with the Gmail API enabled.');
  console.log('Steps:');
  console.log('  1. Go to https://console.cloud.google.com/');
  console.log('  2. Create a project (or select existing)');
  console.log('  3. Enable the Gmail API');
  console.log('  4. Go to APIs & Services → Credentials → Create Credentials → OAuth 2.0 Client ID');
  console.log('  5. Application type: Desktop app');
  console.log('  6. Download the JSON — copy the client_id and client_secret\n');
}

const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

const ask = q => new Promise(resolve => rl.question(q, resolve));

(async () => {
  const clientId     = reuse ? saved.GOOGLE_CLIENT_ID : (await ask('Paste your client_id:     ')).trim();
  const clientSecret = reuse ? saved.GOOGLE_CLIENT_SECRET : (await ask('Paste your client_secret: ')).trim();

  const oauth2Client = new google.auth.OAuth2(
    clientId,
    clientSecret,
    'http://localhost:3001/oauth-callback'
  );

  const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: ['https://www.googleapis.com/auth/gmail.readonly'],
  });

  console.log('\nOpening browser for Google consent...');
  try {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
    execSync(`${cmd} "${authUrl}"`);
  } catch (_) {
    console.log('Could not open browser automatically. Open this URL manually:');
    console.log(authUrl);
  }

  // Spin up a temporary server to capture the OAuth callback
  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost:3001');
      if (url.pathname !== '/oauth-callback') return;
      const code = url.searchParams.get('code');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<h2>✓ Authorization complete. You can close this tab.</h2>');
      server.close();
      if (code) resolve(code); else reject(new Error('No code in callback'));
    });
    server.listen(3001, () => console.log('\nWaiting for Google to redirect to localhost:3001...'));
    server.on('error', reject);
  });

  const { tokens } = await oauth2Client.getToken(code);

  if (!tokens.refresh_token) {
    console.error('\n✗ No refresh token returned. Make sure you used prompt: consent and this is a fresh authorization.');
    rl.close();
    process.exit(1);
  }

  // Write / update .env
  const envLines = existingEnv.split('\n').filter(l =>
    !l.startsWith('GOOGLE_CLIENT_ID=') &&
    !l.startsWith('GOOGLE_CLIENT_SECRET=') &&
    !l.startsWith('GOOGLE_REFRESH_TOKEN=')
  );
  envLines.push(
    `GOOGLE_CLIENT_ID=${clientId}`,
    `GOOGLE_CLIENT_SECRET=${clientSecret}`,
    `GOOGLE_REFRESH_TOKEN=${tokens.refresh_token}`,
  );
  fs.writeFileSync(ENV_FILE, envLines.filter(Boolean).join('\n') + '\n');
  console.log('✓ Credentials saved to .env');

  rl.close();
  printSummary(vapidKeys);
})().catch(err => {
  console.error('Setup failed:', err.message);
  process.exit(1);
});

function printSummary(vapidKeys) {
  console.log('\n────────────────────────────────────────────────────────────────────');
  console.log('Setup complete! Next steps:');
  console.log('  1. Make sure Chase email alerts are enabled on your account');
  console.log('     chase.com → Account Services → Alerts → Transaction alerts');
  console.log('  2. Start the server:  npm start');
  console.log('  3. Open http://localhost:3000 and accept the notification prompt');
  console.log('\nVAPID public key (for reference):');
  console.log(' ', vapidKeys.publicKey);
  console.log('────────────────────────────────────────────────────────────────────\n');
}
