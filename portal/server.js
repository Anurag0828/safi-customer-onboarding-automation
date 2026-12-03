'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { Pool } = require('pg');

const PORT = Number(process.env.PORTAL_PORT_INTERNAL || 3000);
const N8N_INTERNAL_URL = (process.env.N8N_INTERNAL_URL || 'http://n8n:5678').replace(/\/$/, '');
const VALIDATOR_URL = (process.env.VALIDATOR_URL || 'http://validator:3001').replace(/\/$/, '');
const LISTMONK_INTERNAL_URL = (process.env.LISTMONK_INTERNAL_URL || 'http://listmonk:9000').replace(/\/$/, '');
const STAFF_API_TOKEN = process.env.STAFF_API_TOKEN || '';
const N8N_OWNER_EMAIL = String(process.env.N8N_OWNER_EMAIL || '').trim();
const N8N_OWNER_PASSWORD = String(process.env.N8N_OWNER_PASSWORD || '');
const AI_API_URL = process.env.AI_API_URL || '';
const AI_MODEL = process.env.AI_MODEL || '';
const AI_API_KEY = process.env.AI_API_KEY || '';
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 20000);
const REPO_META_DIR = process.env.REPO_META_DIR || path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(__dirname, 'public');

const SESSION_COOKIE = 'safi_portal_session';
const SESSION_SECRET = crypto
  .createHash('sha256')
  .update(process.env.PORTAL_SESSION_SECRET || `${process.env.N8N_ENCRYPTION_KEY || 'dev'}:${STAFF_API_TOKEN}`)
  .digest();

const pgPool = new Pool({
  host: process.env.POSTGRES_HOST || 'postgres',
  port: Number(process.env.POSTGRES_PORT || 5432),
  database: process.env.ONBOARDING_DB || 'onboarding',
  user: process.env.ONBOARDING_DB_USER || 'onboarding_app',
  password: process.env.ONBOARDING_DB_PASSWORD || '',
  max: 4,
  connectionTimeoutMillis: 4000
});

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sendJson(res, status, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(payload);
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function signSession(email) {
  const payload = Buffer.from(
    JSON.stringify({ email, exp: Date.now() + 12 * 3600 * 1000 })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySession(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (!safeEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed.email || Number(parsed.exp) < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function callN8n(method, webhookPath, body = undefined, includeAuth = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (includeAuth) headers.Authorization = `Bearer ${STAFF_API_TOKEN}`;
  const res = await fetch(`${N8N_INTERNAL_URL}/webhook/${webhookPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000)
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function checkServiceHealth(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    return { healthy: res.ok, statusCode: res.status };
  } catch (err) {
    return { healthy: false, error: err.message };
  }
}

function readMetaJson(relPath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(REPO_META_DIR, relPath), 'utf8'));
  } catch {
    return null;
  }
}

function readMetaText(relPath) {
  try {
    return fs.readFileSync(path.join(REPO_META_DIR, relPath), 'utf8');
  } catch {
    return null;
  }
}

function sanitizeCaseForAssistant(c) {
  const chk = c.checklist || {};
  const gateKeys = ['owner_funded_aws', 'billing_budget', 'delegated_iam', 'service_needs'];
  const checklist = {};
  let allGatesComplete = true;

  for (const k of gateKeys) {
    const v = chk[k] || {};
    const ack = Boolean(v.acknowledged);
    const ver = Boolean(v.verified_by_staff);
    const hasRef = Boolean(String(v.evidence_ref || '').trim());
    if (!ack || !ver || !hasRef) allGatesComplete = false;
    checklist[k] = { acknowledged: ack, verified_by_staff: ver, has_evidence_ref: hasRef };
  }

  const nta = chk.next_technical_action || {};
  const ntaDefined = Boolean(nta.defined);
  const ntaVerified = Boolean(nta.verified_by_staff);
  const ntaHasSummary = Boolean(String(nta.summary || '').trim());
  if (!ntaDefined || !ntaVerified || !ntaHasSummary) allGatesComplete = false;
  checklist.next_technical_action = {
    defined: ntaDefined,
    verified_by_staff: ntaVerified,
    has_summary: ntaHasSummary
  };

  const progressRecorded = Boolean((c.evidence || []).some((ev) => ev.operation === 'STEP_PROGRESS_RECORDED'))
    || ['owner_funded_aws', 'billing_budget', 'delegated_iam', 'service_needs'].some((key) => {
      const item = chk[key] || {};
      return Boolean(item.acknowledged) && Boolean(String(item.evidence_ref || '').trim());
    });

  return {
    case_id: c.case_id,
    state: c.state,
    revision: c.revision,
    pending_step: c.pending_step,
    opt_out_flag: Boolean(c.opt_out_flag),
    invitation_receipt_verified: (c.notifications || []).some(n => n.purpose === 'INVITATION' && n.delivery_state === 'DELIVERED_VERIFIED' && n.evidence_reference?.trim()),
    due_at: c.due_at || null,
    selected_needs: c.selected_needs || [],
    checklist,
    all_5_checklist_gates_verified: allGatesComplete,
    initial_progress_recorded: progressRecorded,
    handoff_already_completed: c.state === 'READY_FOR_TECHNICAL_HANDOFF',
    case_cancelled: c.state === 'CANCELLED',
    state_allows_direct_handoff: c.state === 'AWAITING_SAFI',
    notifications_summary: (c.notifications || []).map((n) => ({
      purpose: n.purpose,
      pending_step: n.pending_step,
      delivery_state: n.delivery_state,
      created_at: n.created_at
    }))
  };
}

function hasRealAiConfigured() {
  return Boolean(
    AI_API_URL &&
    AI_MODEL &&
    AI_API_KEY &&
    !AI_API_KEY.startsWith('CHANGE_ME') &&
    AI_API_KEY !== 'UNCONFIGURED'
  );
}

function caseActionGuidance(c) {
  const result = (reply, action = 'NONE', label = '') => ({
    reply, recommended_action_type: action, recommended_action_label: label, guidance_source: 'case_state'
  });
  const customerDetailsRecorded = ['owner_funded_aws', 'billing_budget', 'delegated_iam', 'service_needs']
    .every(key => c.checklist?.[key]?.acknowledged && c.checklist[key].has_evidence_ref);
  if (customerDetailsRecorded && ['INVITED', 'IN_PROGRESS', 'AWAITING_CUSTOMER'].includes(c.state)) {
    return result('The customer acknowledgements and evidence are recorded. Open the checklist and choose Save and send to SAFI review.', 'ADVANCE_AWAITING_SAFI', 'Open SAFI review');
  }

  switch (c.state) {
    case 'NEW':
      return result('Send the customer invitation from this case.', 'SEND_INVITE', 'Go to invitation');
    case 'INVITED':
      return result(c.invitation_receipt_verified
        ? 'Set a follow-up for the outstanding checklist step or record the customer reply.'
        : 'Verify invitation receipt and enter a mailbox reference before setting a follow-up.');
    case 'AWAITING_CUSTOMER':
      return result('Record the customer reply when it arrives. While the reply is outstanding, check the Emails tab for the reminder schedule.');
    case 'IN_PROGRESS':
      return result('Record the remaining customer acknowledgements and evidence in the checklist before sending it to SAFI review.');
    case 'AWAITING_SAFI':
      return c.all_5_checklist_gates_verified
        ? result('The case is Awaiting SAFI and all five requirements are verified. A staff member can now approve technical handoff.', 'APPROVE_HANDOFF', 'Go to handoff approval')
        : result('The case is Awaiting SAFI. Verify the remaining checklist items and record their evidence before approving handoff.');
    case 'READY_FOR_TECHNICAL_HANDOFF':
      return result('Technical handoff has already been approved. The approval is recorded in Case activity.');
    case 'SUSPENDED':
      return result('The case is paused. Staff can resume it from Case actions.');
    case 'CANCELLED':
      return result('The case is cancelled. Its history is available in Case activity.');
    default:
      return result('Review the case status and checklist.');
  }
}

async function handleAssistantChat(reqBody, actorEmail) {
  if (!hasRealAiConfigured()) {
    return {
      status: 503,
      json: {
        status: 'AI_UNCONFIGURED',
        message: 'AI_API_KEY is not configured in the server environment (never mocked).'
      }
    };
  }
  const caseId = String(reqBody.case_id || '').trim();
  const userMessage = String(reqBody.message || '').trim().slice(0, 1000);
  if (!userMessage) {
    return { status: 400, json: { status: 'INVALID_REQUEST', message: 'message is required' } };
  }

  let contextObj = { active_case: null };
  if (caseId) {
    const st = await callN8n('GET', `safi/cases/status?case_id=${encodeURIComponent(caseId)}`);
    if (st.status !== 200 || !st.json.case) {
      return { status: st.status === 404 ? 404 : 502, json: { status: 'CASE_UNAVAILABLE', message: 'The saved case could not be loaded.' } };
    }
    contextObj.active_case = sanitizeCaseForAssistant(st.json.case);
  } else {
    const listRes = await callN8n('GET', 'safi/cases/status');
    if (listRes.status === 200 && Array.isArray(listRes.json.cases)) {
      contextObj.cases_overview = listRes.json.cases.slice(0, 10).map((c) => ({
        case_id: c.case_id,
        state: c.state,
        revision: c.revision,
        pending_step: c.pending_step,
        opt_out_flag: Boolean(c.opt_out_flag)
      }));
    }
  }

  const systemPrompt = [
    'You are the SAFI Onboarding AI Assistant embedded inside the SAFI Staff Portal.',
    'Rules:',
    '1. ALWAYS trust the [CURRENT LIVE SYSTEM CONTEXT] in the latest user turn over any earlier assistant messages in conversation history (the user may have just saved updates in the UI).',
    '2. You NEVER claim to have changed database state or sent emails yourself; state changes require staff clicking confirmation.',
    'Only suggest a reminder while AWAITING_CUSTOMER with verified invitation receipt and a reached due date. Staff chooses a follow-up date. IN_PROGRESS means staff owns the next action. When data is ready for review, suggest moving to AWAITING_SAFI.',
    '3. Keep PII out of recommendations; refer to cases by case_id only.',
    '4. For a case in INVITED, never recommend MARK_IN_PROGRESS unless initial_progress_recorded is true; staff must first record a customer acknowledgement with evidence or a next-step progression.',
    '5. For next_technical_action, check "defined", "verified_by_staff", and "has_summary" (it does not use an "acknowledged" field).',
    '6. Check handoff status in this exact order: (a) If handoff_already_completed is true (state === READY_FOR_TECHNICAL_HANDOFF), tell staff the technical handoff is ALREADY completed/approved and the SAFI technical engineering team will coordinate the next Safi-Office stage (use recommended_action_type = "NONE", do NOT say handoff is blocked or tell staff to move back to AWAITING_SAFI). (b) If case_cancelled is true, tell staff the case is terminal CANCELLED (recommended_action_type = "NONE"). (c) Otherwise, APPROVE_HANDOFF requires all_5_checklist_gates_verified = true AND state_allows_direct_handoff = true (state AWAITING_SAFI only). If all five gates are complete but state is IN_PROGRESS or AWAITING_CUSTOMER, recommend ADVANCE_AWAITING_SAFI first. Never recommend approving handoff directly from IN_PROGRESS.',
    'Return ONLY a JSON object with this exact shape (no markdown fences):',
    '{',
    '  "reply": "helpful plain-English response (2-5 sentences)",',
    '  "recommended_action_type": "NONE" | "SEND_INVITE" | "WF04_GUIDANCE" | "MARK_IN_PROGRESS" | "ADVANCE_AWAITING_SAFI" | "APPROVE_HANDOFF" | "RUN_REMINDER",',
    '  "recommended_action_label": "short button text or empty string"',
    '}'
  ].join('\n');

  const history = Array.isArray(reqBody.history) ? reqBody.history.slice(-6) : [];
  const latestTurn = `[CURRENT LIVE SYSTEM CONTEXT — AUTHORITATIVE SNAPSHOT]\n${JSON.stringify(contextObj)}\n\n[STAFF QUESTION]\n${userMessage}`;
  const messages = [
    { role: 'system', content: systemPrompt },
    ...history
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map((m) => ({ role: m.role, content: m.content.slice(0, 800) })),
    { role: 'user', content: latestTurn }
  ];

  const aiRes = await fetch(AI_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${AI_API_KEY}`
    },
    body: JSON.stringify({ model: AI_MODEL, temperature: 0.2, messages }),
    signal: AbortSignal.timeout(AI_TIMEOUT_MS)
  });

  if (!aiRes.ok) {
    return {
      status: 502,
      json: {
        status: 'AI_UPSTREAM_ERROR',
        message: `AI endpoint returned HTTP ${aiRes.status}`,
        state_changed: false
      }
    };
  }

  const aiPayload = await aiRes.json();
  let content = String(aiPayload?.choices?.[0]?.message?.content || '').trim();
  content = content.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = {
      reply: content || 'No guidance returned by the model.',
      recommended_action_type: 'NONE',
      recommended_action_label: ''
    };
  }

  const activeCase = contextObj.active_case;
  const reply = String(parsed?.reply || '');
  const requestedAction = String(parsed?.recommended_action_type || 'NONE');
  const handoffAction = requestedAction === 'APPROVE_HANDOFF' || requestedAction === 'ADVANCE_AWAITING_SAFI';
  const asksAboutProgress = /\b(next (step|action)|now next|what next|handoff|safi review|what (should|do) i do)\b/i.test(userMessage);
  const mentionsHandoff = /\b(handoff|hand-off|hand over)\b/i.test(reply);
  const guidance = activeCase && (asksAboutProgress || handoffAction || mentionsHandoff)
    ? caseActionGuidance(activeCase)
    : {
        reply,
        recommended_action_type: 'NONE',
        recommended_action_label: '',
        guidance_source: 'model'
      };

  return {
    status: 200,
    json: {
      status: 'OK',
      model: AI_MODEL,
      operator: actorEmail,
      state_changed: false,
      requires_staff_approval: true,
      ...guidance
    }
  };
}

function serveStatic(reqPath, res) {
  const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const fullPath = path.resolve(PUBLIC_DIR, rel);
  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    return sendJson(res, 404, { status: 'NOT_FOUND' });
  }
  const ext = path.extname(fullPath);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store'
  });
  fs.createReadStream(fullPath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/health') {
    return sendJson(res, 200, { ok: true, service: 'safi-onboarding-portal', version: '1.3.0' });
  }

  if (req.method === 'POST' && pathname === '/api/auth/login') {
    try {
      const body = await readBody(req);
      const email = String(body.email || '').trim();
      const password = String(body.password || '');
      if (!N8N_OWNER_EMAIL || !N8N_OWNER_PASSWORD) {
        return sendJson(res, 500, { status: 'AUTH_NOT_CONFIGURED' });
      }
      if (!safeEqual(email.toLowerCase(), N8N_OWNER_EMAIL.toLowerCase()) || !safeEqual(password, N8N_OWNER_PASSWORD)) {
        return sendJson(res, 401, { status: 'INVALID_CREDENTIALS', message: 'Invalid staff email or password' });
      }
      const cookie = `${SESSION_COOKIE}=${encodeURIComponent(signSession(N8N_OWNER_EMAIL))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200`;
      return sendJson(res, 200, { status: 'AUTHENTICATED', email: N8N_OWNER_EMAIL }, { 'Set-Cookie': cookie });
    } catch (err) {
      return sendJson(res, 400, { status: 'BAD_REQUEST', message: err.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    return sendJson(
      res,
      200,
      { status: 'LOGGED_OUT' },
      { 'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` }
    );
  }

  if (req.method === 'GET' && pathname === '/api/auth/me') {
    const sess = verifySession(req);
    if (!sess) return sendJson(res, 401, { authenticated: false });
    return sendJson(res, 200, { authenticated: true, email: sess.email });
  }

  // Protected API routes
  if (pathname.startsWith('/api/')) {
    const sess = verifySession(req);
    if (!sess) {
      return sendJson(res, 401, { status: 'UNAUTHORIZED', message: 'Staff sign-in required' });
    }

    try {
      if (req.method === 'GET' && pathname === '/api/overview') {
        let dbOk = false;
        try {
          await pgPool.query('SELECT 1');
          dbOk = true;
        } catch {
          dbOk = false;
        }
        const [n8nHealth, validatorHealth, listmonkHealth, customerQuestions] = await Promise.all([
          checkServiceHealth(`${N8N_INTERNAL_URL}/healthz`),
          checkServiceHealth(`${VALIDATOR_URL}/health`),
          checkServiceHealth(`${LISTMONK_INTERNAL_URL}/health`),
          pgPool.query('SELECT item_key, question FROM onboarding_customer_questions() ORDER BY question_order')
            .then(result => result.rows)
            .catch(() => null)
        ]);
        const allowedRecipients = String(process.env.ALLOWED_TEST_RECIPIENTS || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        return sendJson(res, 200, {
          services: {
            portal: { healthy: true, version: '1.3.0' },
            n8n: n8nHealth,
            postgres: { healthy: dbOk },
            validator: validatorHealth,
            listmonk: listmonkHealth
          },
          config: {
            n8n_public_url: process.env.N8N_PUBLIC_URL || '',
            allowed_test_recipients: allowedRecipients,
            ai_configured: hasRealAiConfigured(),
            ai_model: AI_MODEL || 'unconfigured',
            smtp_host: process.env.SMTP_HOST || 'unconfigured',
            reminder_cooldown_seconds: Number(process.env.REMINDER_COOLDOWN_SECONDS || 86400),
            reminder_max_count: Number(process.env.REMINDER_MAX_COUNT || 3),
            reminder_cron: process.env.REMINDER_CRON || '*/1 * * * *'
          },
          customer_follow_up_questions: customerQuestions,
          manifest: readMetaJson('release-manifest.json'),
          test_report: readMetaJson('evidence/test-report.json'),
          test_summary_md: readMetaText('evidence/TEST_SUMMARY.md')
        });
      }

      if (req.method === 'GET' && pathname === '/api/cases') {
        const r = await callN8n('GET', 'safi/cases/status');
        return sendJson(res, r.status, r.json);
      }

      if (req.method === 'POST' && pathname === '/api/cases') {
        const b = await readBody(req);
        if (typeof b.idempotency_key !== 'string' || b.idempotency_key.trim().length < 8) {
          return sendJson(res, 400, {
            status: 'IDEMPOTENCY_KEY_REQUIRED',
            message: 'Send a stable idempotency_key for this logical case submission. Reuse it if retrying after a timeout.'
          });
        }
        const payload = {
          case_id: b.case_id || `local-case-${crypto.randomUUID()}`,
          idempotency_key: b.idempotency_key.trim(),
          template_id: b.template_id || 'local:template:customer-onboarding',
          template_version: b.template_version || '1.1.0',
          contact_reference: String(b.contact_reference || '').trim(),
          business_name: String(b.business_name || '').trim(),
          authorized_contact_flag: Boolean(b.authorized_contact_flag),
          selected_needs: Array.isArray(b.selected_needs)
            ? b.selected_needs
            : String(b.selected_needs || '')
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
          next_action: String(b.next_action || 'Send staff-approved onboarding invitation').trim(),
          pending_step: b.pending_step || 'invitation',
          created_by: b.created_by || sess.email
        };
        const r = await callN8n('POST', 'safi/cases', payload);
        return sendJson(res, r.status, r.json);
      }

      const caseMatch = pathname.match(/^\/api\/cases\/([^/]+)(?:\/(.+))?$/);
      if (caseMatch) {
        const caseId = decodeURIComponent(caseMatch[1]);
        const sub = caseMatch[2] || '';

        if (req.method === 'GET' && !sub) {
          const r = await callN8n('GET', `safi/cases/status?case_id=${encodeURIComponent(caseId)}`);
          return sendJson(res, r.status, r.json);
        }

        if (req.method === 'POST' && sub === 'invite') {
          const b = await readBody(req);
          const r = await callN8n('POST', 'safi/cases/invite', {
            case_id: caseId,
            expected_revision: Number(b.expected_revision),
            actor: b.actor || sess.email
          });
          return sendJson(res, r.status, r.json);
        }

        if (req.method === 'POST' && sub === 'update') {
          const b = await readBody(req);
          if (typeof b.idempotency_key !== 'string' || b.idempotency_key.trim().length < 8) {
            return sendJson(res, 400, {
              status: 'IDEMPOTENCY_KEY_REQUIRED',
              message: 'Send a stable idempotency_key for this logical update. Reuse it if retrying after a timeout.'
            });
          }
          const r = await callN8n('POST', 'safi/cases/update', {
            ...b,
            case_id: caseId,
            idempotency_key: b.idempotency_key.trim(),
            actor: b.actor || sess.email
          });
          return sendJson(res, r.status, r.json);
        }

        if (req.method === 'POST' && sub === 'ai-guidance') {
          const b = await readBody(req);
          const aiR = await callN8n('POST', 'safi/cases/ai-guidance', {
            case_id: caseId,
            actor: b.actor || sess.email
          });
          const statusAfter = await callN8n('GET', `safi/cases/status?case_id=${encodeURIComponent(caseId)}`);
          const current = statusAfter.json?.case;
          return sendJson(res, aiR.status, {
            ...aiR.json,
            case_guidance: current ? caseActionGuidance(sanitizeCaseForAssistant(current)) : null,
            verified_case_state: statusAfter.json?.case?.state || null,
            verified_case_revision: statusAfter.json?.case?.revision ?? null
          });
        }

        if (req.method === 'POST' && sub === 'control') {
          const b = await readBody(req);
          if (typeof b.idempotency_key !== 'string' || b.idempotency_key.trim().length < 8) {
            return sendJson(res, 400, {
              status: 'IDEMPOTENCY_KEY_REQUIRED',
              message: 'Send a stable idempotency_key for this control action and reuse it if retrying.'
            });
          }
          const r = await callN8n('POST', 'safi/cases/control', {
            case_id: caseId,
            idempotency_key: b.idempotency_key.trim(),
            expected_revision: Number(b.expected_revision),
            action: b.action,
            reason: b.reason || `Staff triggered ${b.action} from Portal`,
            actor: b.actor || sess.email
          });
          return sendJson(res, r.status, r.json);
        }

        if (req.method === 'POST' && sub === 'reminders/run') {
          const b = await readBody(req);
          const r = await callN8n('POST', 'safi/reminders/run', {
            case_id: caseId,
            replay_notification_key: b.replay_notification_key || undefined,
            actor: b.actor || sess.email
          });
          return sendJson(res, r.status, r.json);
        }

        if (req.method === 'POST' && sub === 'handoff') {
          const b = await readBody(req);
          if (typeof b.idempotency_key !== 'string' || b.idempotency_key.trim().length < 8) {
            return sendJson(res, 400, {
              status: 'IDEMPOTENCY_KEY_REQUIRED',
              message: 'Send a stable idempotency_key for this handoff action and reuse it if retrying.'
            });
          }
          const r = await callN8n('POST', 'safi/cases/handoff', {
            case_id: caseId,
            idempotency_key: b.idempotency_key.trim(),
            expected_revision: Number(b.expected_revision),
            next_action: b.next_action,
            reason: b.reason,
            actor: b.actor || sess.email
          });
          return sendJson(res, r.status, r.json);
        }
      }

      if (req.method === 'POST' && pathname === '/api/notifications/reconcile') {
        const b = await readBody(req);
        const r = await callN8n('POST', 'safi/notifications/reconcile', {
          case_id: b.case_id,
          notification_id: b.notification_id,
          resolution: b.resolution,
          evidence_ref: b.evidence_ref || '',
          reason: b.reason || 'Operator mailbox verification via Portal',
          actor: b.actor || sess.email
        });
        return sendJson(res, r.status, r.json);
      }

      if (req.method === 'POST' && pathname === '/api/assistant/chat') {
        const b = await readBody(req);
        const out = await handleAssistantChat(b, sess.email);
        return sendJson(res, out.status, out.json);
      }

      if (req.method === 'POST' && pathname === '/api/guards/unauth-probe') {
        const b = await readBody(req);
        const probe = await callN8n(
          'POST',
          'safi/cases/invite',
          { case_id: b.case_id || 'unauth-probe-case', expected_revision: 1 },
          false
        );
        return sendJson(res, 200, { http_status: probe.status, body: probe.json });
      }

      if (req.method === 'POST' && pathname === '/api/guards/db-delete-probe') {
        const b = await readBody(req);
        const targetId = String(b.case_id || 'probe-nonexistent');
        try {
          await pgPool.query('DELETE FROM case_evidence WHERE case_id = $1', [targetId]);
          return sendJson(res, 500, {
            blocked: false,
            message: 'Unexpectedly permitted DELETE on case_evidence'
          });
        } catch (pgErr) {
          return sendJson(res, 200, {
            blocked: true,
            db_role: process.env.ONBOARDING_DB_USER || 'onboarding_app',
            pg_error: pgErr.message
          });
        }
      }

      return sendJson(res, 404, { status: 'NOT_FOUND' });
    } catch (err) {
      return sendJson(res, 500, { status: 'PORTAL_ERROR', message: err.message });
    }
  }

  return serveStatic(pathname, res);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[portal] SAFI Onboarding Staff Portal + AI Assistant listening on ${PORT}`);
});
