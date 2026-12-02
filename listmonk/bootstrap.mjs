'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LISTMONK_URL = process.env.LISTMONK_INTERNAL_URL || 'http://listmonk:9000';
const ADMIN_USER = process.env.LISTMONK_ADMIN_USER;
const ADMIN_PASS = process.env.LISTMONK_ADMIN_PASSWORD;
const TX_API_USER = process.env.LISTMONK_TX_API_USER || 'onboarding_tx';
const TX_ROLE_ID = Number(process.env.LISTMONK_TX_ROLE_ID);

const TEMPLATES = [
  {
    key: 'listmonk_template_invitation_id',
    name: 'onboarding_invitation',
    subject: 'SAFI onboarding: Please review your setup',
    file: '/templates/onboarding_invitation.html'
  },
  {
    key: 'listmonk_template_reminder_id',
    name: 'onboarding_reminder',
    subject: 'SAFI onboarding: Follow-up on your setup',
    file: '/templates/onboarding_reminder.html'
  },
  {
    key: 'listmonk_template_handoff_id',
    name: 'onboarding_handoff_ready',
    subject: 'SAFI onboarding: Your next step',
    file: '/templates/onboarding_handoff_ready.html'
  }
];

async function login() {
  const g = await fetch(`${LISTMONK_URL}/admin/login`);
  if (!g.ok) throw new Error(`GET /admin/login failed: ${g.status}`);
  const html = await g.text();
  const nonceCookie = g.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const m = html.match(/name="nonce"\s+value="([^"]+)"/);
  const p = await fetch(`${LISTMONK_URL}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: nonceCookie },
    body: new URLSearchParams({ username: ADMIN_USER, password: ADMIN_PASS, nonce: m ? m[1] : '' }),
    redirect: 'manual'
  });
  const sessionCookie = p.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  if (!sessionCookie.includes('session=')) {
    throw new Error(`Listmonk admin login failed (${p.status})`);
  }
  return sessionCookie;
}

async function waitForListmonkReady() {
  for (let i = 0; i < 20; i += 1) {
    try {
      const r = await fetch(`${LISTMONK_URL}/api/health`);
      if (r.ok) return;
    } catch {
      // Listmonk reloads its HTTP server briefly after PUT /api/settings
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function api(cookie, method, endpoint, body) {
  let res;
  const maxAttempts = method === 'GET' ? 10 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      res = await fetch(`${LISTMONK_URL}${endpoint}`, {
        method,
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/json'
        },
        body: body ? JSON.stringify(body) : undefined
      });
      break;
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${method} ${endpoint} returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(`${method} ${endpoint} failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json.data;
}

async function main() {
  const cookie = await login();

  // 1. Configure SMTP, From address, and disable open/click tracking
  const currentSettings = await api(cookie, 'GET', '/api/settings');
  const tlsType = (process.env.SMTP_TLS_TYPE || 'STARTTLS').toUpperCase();
  const smtpEntry = {
    enabled: true,
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    auth_protocol: 'login',
    username: process.env.SMTP_USER,
    password: process.env.SMTP_PASSWORD,
    hello_hostname: '',
    max_conns: 5,
    idle_timeout: '15s',
    wait_timeout: '10s',
    max_msg_retries: 1,
    msg_retry_delay: '500ms',
    tls_type: tlsType,
    tls_skip_verify: false,
    email_headers: [],
    from_addresses: []
  };

  const updatedSettings = {
    ...currentSettings,
    'app.from_email': process.env.SENDER_EMAIL,
    'privacy.disable_tracking': true,
    'privacy.individual_tracking': false,
    smtp: [smtpEntry]
  };
  await api(cookie, 'PUT', '/api/settings', updatedSettings);
  await waitForListmonkReady();

  // 2. Upsert transactional templates
  const existingTemplates = await api(cookie, 'GET', '/api/templates');
  const templateIds = {};

  for (const tpl of TEMPLATES) {
    const bodyHtml = fs.readFileSync(tpl.file, 'utf8');
    const found = existingTemplates.find((t) => t.name === tpl.name);
    if (found) {
      await api(cookie, 'PUT', `/api/templates/${found.id}`, {
        name: tpl.name,
        type: 'tx',
        subject: tpl.subject,
        body: bodyHtml
      });
      templateIds[tpl.key] = found.id;
    } else {
      const created = await api(cookie, 'POST', '/api/templates', {
        name: tpl.name,
        type: 'tx',
        subject: tpl.subject,
        body: bodyHtml
      });
      templateIds[tpl.key] = created.id;
    }
  }

  // 3. Ensure narrow-scope API user exists (re-create if missing or token not yet provided)
  const users = await api(cookie, 'GET', '/api/users');
  let txUser = users.find((u) => u.username === TX_API_USER);
  let apiToken = process.env.LISTMONK_TX_API_TOKEN || '';

  if (txUser && !apiToken) {
    // Rotate by deleting and recreating api user so a clean token is obtained for n8n credential bootstrap
    await api(cookie, 'DELETE', `/api/users/${txUser.id}`);
    txUser = null;
  }

  if (!txUser) {
    if (!Number.isInteger(TX_ROLE_ID) || TX_ROLE_ID <= 0) {
      throw new Error(`Invalid LISTMONK_TX_ROLE_ID: ${process.env.LISTMONK_TX_ROLE_ID}`);
    }
    const created = await api(cookie, 'POST', '/api/users', {
      username: TX_API_USER,
      email: `${TX_API_USER}@safi.local`,
      name: 'SAFI Onboarding TX API',
      type: 'api',
      status: 'enabled',
      user_role_id: TX_ROLE_ID
    });
    apiToken = created.password || created.token || '';
  }

  console.log(JSON.stringify({ templateIds, txApiUser: TX_API_USER, apiToken }));
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
