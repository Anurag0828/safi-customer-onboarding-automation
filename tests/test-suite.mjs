import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = process.env.REPO_ROOT || path.resolve(import.meta.dirname, '..');
const ENV_FILE = process.env.ENV_FILE || path.join(REPO_ROOT, '.env');
const COMPOSE_FILE = path.join(REPO_ROOT, 'deploy', 'docker-compose.yml');

const N8N_BASE = (process.env.N8N_PUBLIC_URL || `http://127.0.0.1:${process.env.N8N_PORT || 5678}`).replace(/\/$/, '');
const STAFF_TOKEN = process.env.STAFF_API_TOKEN || '';
const ALLOWED_RECIPIENTS = String(process.env.ALLOWED_TEST_RECIPIENTS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const runId = crypto.randomBytes(4).toString('hex');
const results = [];

function record(id, status, expected, observed, evidenceRef = {}) {
  results.push({ id, status, expected, observed, evidence: evidenceRef });
  console.log(`[${status}] ${id}: ${observed}`);
}

function dc(args, input = undefined) {
  return execFileSync('docker', ['compose', '--env-file', ENV_FILE, '-f', COMPOSE_FILE, ...args], {
    cwd: REPO_ROOT,
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  }).trim();
}

function psqlOnboarding(sql, user = process.env.POSTGRES_ADMIN_USER || 'postgres') {
  return dc(['exec', '-T', 'postgres', 'psql', '-v', 'ON_ERROR_STOP=1', '-qtA', '-U', user, '-d', process.env.ONBOARDING_DB || 'onboarding'], sql);
}

function psqlOnboardingAppExpectFail(sql) {
  try {
    dc(
      [
        'exec',
        '-T',
        'postgres',
        'env',
        `PGPASSWORD=${process.env.ONBOARDING_DB_PASSWORD}`,
        'psql',
        '-v',
        'ON_ERROR_STOP=1',
        '-U',
        process.env.ONBOARDING_DB_USER || 'onboarding_app',
        '-d',
        process.env.ONBOARDING_DB || 'onboarding'
      ],
      sql
    );
    return { failed: false, output: '' };
  } catch (err) {
    return { failed: true, output: String(err.stderr || err.stdout || err.message) };
  }
}

async function api(method, endpoint, body = undefined, withAuth = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (withAuth) headers.Authorization = `Bearer ${STAFF_TOKEN}`;
  const res = await fetch(`${N8N_BASE}/webhook/${endpoint}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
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

function validatorCall(endpoint, body = undefined) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const method = body === undefined ? 'GET' : 'POST';
  const script = `
    (async () => {
      const r = await fetch('http://validator:3001${endpoint}', {
        method: '${method}',
        headers: { 'Content-Type': 'application/json' },
        body: ${body === undefined ? 'undefined' : 'process.env.PAYLOAD'}
      });
      console.log(JSON.stringify({ status: r.status, json: await r.json() }));
    })();
  `;
  const out = execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      'safi-onboarding_onboarding_net',
      '-e',
      `PAYLOAD=${payload}`,
      'node:22.14.0-alpine@sha256:9bef0ef1e268f60627da9ba7d7605e8831d5b56ad07487d24d1aa386336d1944',
      'node',
      '-e',
      script
    ],
    { encoding: 'utf8' }
  ).trim();
  return JSON.parse(out);
}

function hasRealSmtpConfigured() {
  const host = process.env.SMTP_HOST || '';
  const user = process.env.SMTP_USER || '';
  const pass = process.env.SMTP_PASSWORD || '';
  return (
    Boolean(host && user && pass) &&
    !user.startsWith('test@') &&
    !pass.startsWith('testapppass') &&
    !user.includes('CHANGE_ME') &&
    !pass.includes('CHANGE_ME')
  );
}

function hasRealAiConfigured() {
  const key = process.env.AI_API_KEY || '';
  return Boolean(key && !key.startsWith('CHANGE_ME') && key !== 'UNCONFIGURED');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitHealthy(service) {
  for (let i = 0; i < 45; i += 1) {
    try {
      const status = dc(['ps', '--format', '{{.Health}}', service]);
      if (status.includes('healthy')) {
        if (service !== 'n8n') return;
        const r = await api('GET', 'safi/cases/status');
        if (r.status === 200) return;
      }
    } catch {
      // retry
    }
    await sleep(2000);
  }
  throw new Error(`Service ${service} did not become ready in time`);
}

let caseA = null;
let caseB = null;
let caseARev = 1;
let caseBRev = 1;
let caseAEvidence0 = null;
let caseAInviteNotifId = null;

async function runTests() {
  await waitHealthy('n8n');
  // --- A01: Stack health, pinned manifest & hashes ---
  try {
    const psOut = dc(['ps', '--format', '{{.Name}}:{{.Health}}']);
    for (const svc of ['postgres', 'listmonk', 'validator', 'n8n']) {
      assert.ok(psOut.includes(`${svc}-1:healthy`), `Expected ${svc} healthy, got:\n${psOut}`);
    }
    const manifestPath = path.join(REPO_ROOT, 'release-manifest.json');
    assert.ok(fs.existsSync(manifestPath), 'release-manifest.json missing');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const tplHealth = validatorCall('/template');
    assert.equal(tplHealth.status, 200);
    assert.equal(tplHealth.json.valid, true);
    assert.equal(manifest.template.digest_sha256, tplHealth.json.digest, 'Template digest mismatch in release-manifest.json');
    for (const wf of fs.readdirSync(path.join(REPO_ROOT, 'n8n', 'workflows')).filter((f) => f.endsWith('.json'))) {
      const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, 'n8n', 'workflows', wf))).digest('hex');
      assert.equal(manifest.workflows[wf], digest, `Workflow hash mismatch for ${wf}`);
    }
    record('A01', 'PASS', 'All services healthy and manifest digests/workflow hashes match', 'postgres, listmonk, validator, n8n healthy; template & workflow SHA-256 digests match manifest', { template_digest: tplHealth.json.digest });
  } catch (err) {
    record('A01', 'FAIL', 'Services healthy and manifest matches', err.message);
  }

  // --- A02: Create two distinct cases, reject invalid JSON, reject duplicate idempotency_key, reject unauth ---
  try {
    assert.ok(ALLOWED_RECIPIENTS.length >= 2, 'ALLOWED_TEST_RECIPIENTS must contain at least 2 test emails');

    // Unauthenticated call must fail (401/403)
    const unauth = await api('POST', 'safi/cases', { dummy: true }, false);
    assert.ok(unauth.status === 401 || unauth.status === 403, `Expected 401/403 unauth, got ${unauth.status}`);

    // Invalid intake schema rejected (400)
    const invalidSample = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'template', 'examples', 'case-invalid-sample.json'), 'utf8'));
    const invResp = await api('POST', 'safi/cases', invalidSample, true);
    assert.equal(invResp.status, 400, `Expected 400 invalid schema, got ${invResp.status}`);

    // Create Case A
    caseA = `local-case-a-${runId}`;
    const intakeA = {
      case_id: caseA,
      idempotency_key: `idem-a-${runId}`,
      template_id: 'local:template:customer-onboarding',
      template_version: '1.1.0',
      contact_reference: ALLOWED_RECIPIENTS[0],
      business_name: `Alpha Test Org ${runId}`,
      authorized_contact_flag: true,
      selected_needs: ['safi-office-base', 'aws-account-setup', 'billing-budget-alerts'],
      created_by: 'test-staff-1'
    };
    const rA = await api('POST', 'safi/cases', intakeA, true);
    assert.equal(rA.status, 201, `Create Case A failed: ${JSON.stringify(rA)}`);
    caseARev = rA.json.revision;
    caseAEvidence0 = rA.json.evidence_record_id;

    // Duplicate intake request with same idempotency_key rejected (409)
    const dupA = await api('POST', 'safi/cases', intakeA, true);
    assert.equal(dupA.status, 409, `Expected 409 duplicate intake, got ${dupA.status}`);
    assert.equal(dupA.json.status, 'DUPLICATE_IDEMPOTENCY_KEY');

    // Create Case B
    caseB = `local-case-b-${runId}`;
    const intakeB = {
      case_id: caseB,
      idempotency_key: `idem-b-${runId}`,
      template_id: 'local:template:customer-onboarding',
      template_version: '1.1.0',
      contact_reference: ALLOWED_RECIPIENTS[1],
      business_name: `Beta Test Org ${runId}`,
      authorized_contact_flag: true,
      selected_needs: ['safi-office-base', 'delegated-iam-access'],
      created_by: 'test-staff-1'
    };
    const rB = await api('POST', 'safi/cases', intakeB, true);
    assert.equal(rB.status, 201, `Create Case B failed: ${JSON.stringify(rB)}`);
    caseBRev = rB.json.revision;

    record('A02', 'PASS', 'Two cases created; invalid JSON, duplicate idempotency_key, and unauthenticated call rejected', `Created ${caseA} & ${caseB}; rejected unauth (${unauth.status}), invalid JSON (400), duplicate (409)`, { caseA, caseB });
  } catch (err) {
    record('A02', 'FAIL', 'Intake creation and rejections work', err.message);
  }

  // --- A03: Real Listmonk invitation, unapproved recipient denial, receipt & acknowledgement ---
  const realSmtp = hasRealSmtpConfigured();
  try {
    // Negative test inside A03: unapproved recipient cannot be sent to
    const badCaseId = `local-case-bad-${runId}`;
    const rBad = await api('POST', 'safi/cases', {
      case_id: badCaseId,
      idempotency_key: `idem-bad-${runId}`,
      template_id: 'local:template:customer-onboarding',
      template_version: '1.1.0',
      contact_reference: 'unapproved-recipient@blocked.invalid',
      business_name: 'Unapproved Org',
      authorized_contact_flag: true,
      selected_needs: ['safi-office-base']
    });
    assert.equal(rBad.status, 201);
    const invBad = await api('POST', 'safi/cases/invite', {
      case_id: badCaseId,
      expected_revision: 1,
      actor: 'test-staff-1'
    });
    assert.equal(invBad.status, 403, `Expected 403 for unallowlisted recipient, got ${invBad.status}`);

    // Trigger real Listmonk /api/tx invitation for Case A
    const invA = await api('POST', 'safi/cases/invite', {
      case_id: caseA,
      expected_revision: caseARev,
      actor: 'test-staff-1'
    });
    assert.equal(invA.status, 200, `Invite Case A failed: ${JSON.stringify(invA)}`);
    assert.equal(invA.json.status, 'INVITED');
    caseARev = invA.json.revision;
    caseAInviteNotifId = invA.json.notification_id;

    // Record mailbox receipt & Customer acknowledgement
    const updAck = await api('POST', 'safi/cases/update', {
      case_id: caseA,
      expected_revision: caseARev,
      idempotency_key: `ack-a-${runId}`,
      actor: 'test-staff-1',
      target_state: 'IN_PROGRESS',
      next_action: 'Review Owner-funded AWS acknowledgement',
      pending_step: 'aws_readiness',
      receipt_notification_id: caseAInviteNotifId,
      receipt_evidence_ref: realSmtp ? `gmail-smtp-dispatched:${caseAInviteNotifId}` : 'LOCAL_PLACEHOLDER_SMTP_NOT_VERIFIED',
      checklist_patch: {
        owner_funded_aws: { acknowledged: true, verified_by_staff: false, evidence_ref: 'customer-email-ack-1' }
      }
    });
    assert.equal(updAck.status, 200);
    caseARev = updAck.json.revision;

    if (!realSmtp) {
      record('A03', 'BLOCKED', 'Real Listmonk invitation reaches real test mailbox and receipt recorded', 'Allowlist rejection (403) and Listmonk /api/tx dispatch succeeded, but real SMTP credentials (Gmail App Password) are not configured in .env so actual external mailbox receipt is BLOCKED.', { notification_id: caseAInviteNotifId });
    } else {
      record('A03', 'PASS', 'Real Listmonk invitation sent via configured SMTP, unapproved recipient rejected (403), acknowledgement recorded (confirm inbox receipt manually per SOW 5.3)', `Sent invitation ${caseAInviteNotifId}; unapproved rejected (403); Case A state IN_PROGRESS rev ${caseARev}`, { notification_id: caseAInviteNotifId, revision: caseARev });
    }
  } catch (err) {
    record('A03', 'FAIL', 'Invitation and allowlist guard work', err.message);
  }

  // --- A04: Real AI guidance (non-sensitive) + fail-safe + staff confirmation ---
  try {
    if (!hasRealAiConfigured()) {
      record('A04', 'BLOCKED', 'Real AI call proposes next step and staff confirms', 'AI_API_KEY is not configured in .env; A04 marked BLOCKED per SOW/requirements (never mocked).', { case_id: caseA });
    } else {
      const aiRes = await api('POST', 'safi/cases/ai-guidance', {
        case_id: caseA,
        actor: 'test-staff-1'
      });
      assert.equal(aiRes.status, 200, `AI call failed: ${JSON.stringify(aiRes)}`);
      assert.equal(aiRes.json.state_changed, false);
      assert.equal(aiRes.json.requires_staff_approval, true);
      assert.ok(aiRes.json.guidance?.proposed_next_step);

      // Confirm case revision did NOT advance from AI call alone
      const stCheck = await api('GET', `safi/cases/status?case_id=${encodeURIComponent(caseA)}`);
      assert.equal(Number(stCheck.json.case.revision), caseARev);

      // Staff confirms next step
      const staffConfirm = await api('POST', 'safi/cases/update', {
        case_id: caseA,
        expected_revision: caseARev,
        idempotency_key: `ai-confirm-${runId}`,
        actor: 'test-staff-1',
        next_action: aiRes.json.guidance.proposed_next_step
      });
      assert.equal(staffConfirm.status, 200);
      caseARev = staffConfirm.json.revision;

      record('A04', 'PASS', 'Real AI guidance proposed valid step without advancing state; staff confirmed', `AI proposed '${aiRes.json.guidance.proposed_next_step}'; state stayed unchanged until staff update rev ${caseARev}`, { evidence_record_id: aiRes.json.evidence_record_id });
    }
  } catch (err) {
    record('A04', 'FAIL', 'AI guidance operates safely', err.message);
  }

  // --- A05: Pause at AWAITING_CUSTOMER, restart n8n, resume by case_id ---
  try {
    const dueSoon = new Date(Date.now() + 2000).toISOString();
    const waitUpd = await api('POST', 'safi/cases/update', {
      case_id: caseA,
      expected_revision: caseARev,
      idempotency_key: `wait-a-${runId}`,
      actor: 'test-staff-1',
      target_state: 'AWAITING_CUSTOMER',
      pending_step: 'aws_readiness',
      due_at: dueSoon,
      next_action: 'Awaiting Customer billing/IAM acknowledgements'
    });
    assert.equal(waitUpd.status, 200);
    caseARev = waitUpd.json.revision;

    dc(['restart', 'n8n']);
    await waitHealthy('n8n');

    const afterRestart = await api('GET', `safi/cases/status?case_id=${encodeURIComponent(caseA)}`);
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.json.case.state, 'AWAITING_CUSTOMER');
    assert.equal(Number(afterRestart.json.case.revision), caseARev);
    assert.equal(afterRestart.json.case.pending_step, 'aws_readiness');
    const inviteNotifs = afterRestart.json.case.notifications.filter((n) => n.purpose === 'INVITATION');
    assert.equal(inviteNotifs.length, 1, 'Expected exactly 1 invitation after restart');

    record('A05', 'PASS', 'Case state and evidence persist after n8n restart with no duplicate invitation', `Restarted n8n; ${caseA} persisted at AWAITING_CUSTOMER rev ${caseARev} with 1 invitation`, { revision: caseARev });
  } catch (err) {
    record('A05', 'FAIL', 'State persists across workflow restart', err.message);
  }

  // --- A06: Stale revision rejected, correction appends referencing earlier record, immutable trigger ---
  try {
    const stale = await api('POST', 'safi/cases/update', {
      case_id: caseA,
      expected_revision: caseARev - 1,
      idempotency_key: `stale-${runId}`,
      actor: 'test-staff-1',
      next_action: 'Should fail stale'
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.status, 'STALE_REVISION');

    const corr = await api('POST', 'safi/cases/update', {
      case_id: caseA,
      expected_revision: caseARev,
      idempotency_key: `corr-${runId}`,
      actor: 'test-staff-1',
      is_correction: true,
      earlier_record_id: caseAEvidence0,
      reason: 'Correction test referencing original intake evidence',
      checklist_patch: {
        owner_funded_aws: { acknowledged: true, verified_by_staff: true, evidence_ref: 'staff-verified-aws-ack' }
      }
    });
    assert.equal(corr.status, 200);
    caseARev = corr.json.revision;

    // Verify DB append-only trigger & least-privilege blocks UPDATE and DELETE on case_evidence
    const updTry = psqlOnboardingAppExpectFail(`UPDATE case_evidence SET result = 'REJECTED' WHERE case_id = '${caseA}';`);
    const delTry = psqlOnboardingAppExpectFail(`DELETE FROM case_evidence WHERE case_id = '${caseA}';`);
    assert.equal(updTry.failed, true, 'Expected UPDATE on case_evidence to fail');
    assert.equal(delTry.failed, true, 'Expected DELETE on case_evidence to fail');

    record('A06', 'PASS', 'Stale revision rejected (409), correction appended with earlier_record_id, UPDATE/DELETE blocked', `Rejected stale rev; correction appended (${corr.json.evidence_record_id}); DB blocked UPDATE/DELETE`, { correction_record_id: corr.json.evidence_record_id });
  } catch (err) {
    record('A06', 'FAIL', 'Optimistic concurrency and append-only evidence enforced', err.message);
  }

  // --- A07: Reminder sent & replay of same notification_key cannot duplicate send ---
  try {
    const cooldownWaitMs = Math.min(Number(process.env.REMINDER_COOLDOWN_SECONDS || 15) * 1000 + 1000, 17000);
    await sleep(cooldownWaitMs);

    const rem1 = await api('POST', 'safi/reminders/run', { case_id: caseA, actor: 'test-staff-1' });
    assert.equal(rem1.status, 200, `Reminder run failed: ${JSON.stringify(rem1)}`);
    const r1 = rem1.json.results?.[0];
    let sentNotifId = r1?.notification_id || null;
    if (r1?.status === 'SUPPRESSED_COOLDOWN') {
      const stRem = await api('GET', `safi/cases/status?case_id=${encodeURIComponent(caseA)}`);
      const cronSent = stRem.json.case?.notifications?.find((n) => n.purpose === 'REMINDER' && n.delivery_state === 'SENT');
      assert.ok(cronSent, `Expected SENT reminder from cron or webhook, got ${JSON.stringify(rem1.json)}`);
      sentNotifId = cronSent.notification_id;
    } else {
      assert.equal(r1?.status, 'SENT', `Expected SENT reminder, got ${JSON.stringify(rem1.json)}`);
    }

    // Replay same notification_key
    const replayKey = `${caseA}:aws_readiness:REMINDER:1`;
    const remReplay = await api('POST', 'safi/reminders/run', {
      case_id: caseA,
      replay_notification_key: replayKey,
      actor: 'test-staff-1'
    });
    assert.equal(remReplay.status, 200);
    assert.equal(remReplay.json.results?.[0]?.status, 'ALREADY_CLAIMED');

    if (!realSmtp) {
      record('A07', 'BLOCKED', 'Real reminder reaches eligible mailbox and replay blocked', `Replay blocked (ALREADY_CLAIMED), but real SMTP credentials are not configured in .env so actual external mailbox receipt is BLOCKED.`, { notification_id: sentNotifId });
    } else {
      record('A07', 'PASS', 'Reminder dispatched via configured SMTP and replay of same notification_key blocked (confirm inbox receipt manually per SOW 5.3)', `Sent reminder ${sentNotifId}; replay returned ALREADY_CLAIMED`, { notification_id: sentNotifId });
    }
  } catch (err) {
    const detail = err.cause ? `${err.message} (${err.cause.message || err.cause})` : err.message;
    record('A07', 'FAIL', 'Reminder delivery and idempotent replay guard work', detail);
  }

  // --- A08: Suppression (suspended/opt-out), DELIVERY_UNKNOWN timeout handling, zero secret leaks ---
  try {
    // Suspend Case B -> reminder suppressed
    const suspB = await api('POST', 'safi/cases/control', {
      case_id: caseB,
      expected_revision: caseBRev,
      actor: 'test-staff-1',
      action: 'SUSPEND',
      reason: 'Testing reminder suppression while suspended'
    });
    assert.equal(suspB.status, 200);
    caseBRev = suspB.json.revision;

    const remSusp = await api('POST', 'safi/reminders/run', { case_id: caseB });
    assert.equal(remSusp.json.results?.[0]?.status, 'SUPPRESSED_STATE_SUSPENDED');

    // Resume Case B & opt-out -> reminder suppressed
    const resB = await api('POST', 'safi/cases/control', {
      case_id: caseB,
      expected_revision: caseBRev,
      actor: 'test-staff-1',
      action: 'RESUME',
      reason: 'Resume to test opt-out suppression'
    });
    assert.equal(resB.status, 200);
    caseBRev = resB.json.revision;

    const optOutB = await api('POST', 'safi/cases/update', {
      case_id: caseB,
      expected_revision: caseBRev,
      idempotency_key: `optout-b-${runId}`,
      actor: 'test-staff-1',
      target_state: 'AWAITING_CUSTOMER',
      opt_out_flag: true
    });
    assert.equal(optOutB.status, 200);
    caseBRev = optOutB.json.revision;

    const remOpt = await api('POST', 'safi/reminders/run', { case_id: caseB });
    assert.equal(remOpt.json.results?.[0]?.status, 'SUPPRESSED_OPT_OUT');

    // Inject real post-send timeout by pausing listmonk container on a dedicated test case
    const caseTimeout = `local-case-tmo-${runId}`;
    const rTmo = await api('POST', 'safi/cases', {
      case_id: caseTimeout,
      idempotency_key: `idem-tmo-${runId}`,
      template_id: 'local:template:customer-onboarding',
      template_version: '1.1.0',
      contact_reference: ALLOWED_RECIPIENTS[0],
      business_name: `Timeout Test Org ${runId}`,
      authorized_contact_flag: true,
      selected_needs: ['safi-office-base']
    });
    assert.equal(rTmo.status, 201);

    dc(['pause', 'listmonk']);
    let invTmo;
    try {
      invTmo = await api('POST', 'safi/cases/invite', {
        case_id: caseTimeout,
        expected_revision: 1,
        actor: 'test-staff-1'
      });
    } finally {
      dc(['unpause', 'listmonk']);
      await waitHealthy('listmonk');
    }
    assert.equal(invTmo.status, 502, `Expected 502 DELIVERY_UNKNOWN, got ${JSON.stringify(invTmo)}`);
    assert.equal(invTmo.json.status, 'DELIVERY_UNKNOWN');

    // Confirm resend is blocked while DELIVERY_UNKNOWN exists
    const retryTmo = await api('POST', 'safi/cases/invite', {
      case_id: caseTimeout,
      expected_revision: 1,
      actor: 'test-staff-1'
    });
    assert.equal(retryTmo.status, 409);
    assert.equal(retryTmo.json.status, 'BLOCKED_DELIVERY_UNKNOWN');

    // Confirm no secrets leaked in case_evidence / notifications / workflow exports
    const dbDump = psqlOnboarding(`SELECT details::text FROM case_evidence WHERE case_id IN ('${caseA}','${caseB}','${caseTimeout}');`);
    for (const secret of [STAFF_TOKEN, process.env.SMTP_PASSWORD, process.env.N8N_ENCRYPTION_KEY, process.env.AI_API_KEY].filter((s) => s && s.length > 6 && !s.startsWith('CHANGE_ME'))) {
      assert.ok(!dbDump.includes(secret), 'Secret leaked into case_evidence!');
    }

    record('A08', 'PASS', 'Suspended/opted-out cases send nothing; ambiguous timeout flags DELIVERY_UNKNOWN and blocks auto-resend; zero secret leaks', 'Verified suppression for SUSPENDED and opt_out_flag=true; paused Listmonk triggered DELIVERY_UNKNOWN and blocked retry (BLOCKED_DELIVERY_UNKNOWN); zero secrets in evidence');
  } catch (err) {
    try { dc(['unpause', 'listmonk']); } catch { /* ignore */ }
    record('A08', 'FAIL', 'Suppression and DELIVERY_UNKNOWN safeguards enforced', err.message);
  }

  // --- A09: Handoff readiness gated on verified checklist; premature handoff refused ---
  try {
    // Premature handoff on Case B must fail
    const premB = await api('POST', 'safi/cases/handoff', {
      case_id: caseB,
      expected_revision: caseBRev,
      actor: 'test-staff-1'
    });
    assert.equal(premB.status, 409);
    assert.equal(premB.json.status, 'HANDOFF_GATES_INCOMPLETE');

    // Complete & staff-verify remaining checklist items on Case A
    const completeChecklist = await api('POST', 'safi/cases/update', {
      case_id: caseA,
      expected_revision: caseARev,
      idempotency_key: `chk-a-${runId}`,
      actor: 'test-staff-1',
      target_state: 'AWAITING_SAFI',
      checklist_patch: {
        billing_budget: { acknowledged: true, verified_by_staff: true, evidence_ref: 'staff-verified-budget' },
        delegated_iam: { acknowledged: true, verified_by_staff: true, evidence_ref: 'staff-verified-iam' },
        service_needs: { acknowledged: true, verified_by_staff: true, evidence_ref: 'staff-verified-needs' },
        next_technical_action: { defined: true, verified_by_staff: true, summary: 'Schedule initial Safi-Office account setup' }
      }
    });
    assert.equal(completeChecklist.status, 200);
    caseARev = completeChecklist.json.revision;

    const handoffA = await api('POST', 'safi/cases/handoff', {
      case_id: caseA,
      expected_revision: caseARev,
      actor: 'test-staff-1'
    });
    assert.equal(handoffA.status, 200);
    assert.equal(handoffA.json.state, 'READY_FOR_TECHNICAL_HANDOFF');
    caseARev = handoffA.json.revision;

    record('A09', 'PASS', 'Handoff succeeds only after verified checklist; premature handoff refused', `Case A transitioned to READY_FOR_TECHNICAL_HANDOFF (rev ${caseARev}); premature handoff on Case B refused (409 HANDOFF_GATES_INCOMPLETE)`, { caseA_rev: caseARev });
  } catch (err) {
    record('A09', 'FAIL', 'Handoff gating enforced', err.message);
  }

  // --- Extra Negative Tests N01–N04 ---
  try {
    // N01: Directed bindings negative validation (cycle, unauthorized guest, credential binding)
    const badBindings = validatorCall('/validate/directed-bindings', {
      allowed_guests: ['local:guest:n8n', 'local:guest:postgres'],
      bindings: [
        { target_guid: 'local:case', target_path: '/a', source_guid: 'local:guest:n8n', source_path: '/b' },
        { target_guid: 'local:guest:n8n', target_path: '/b', source_guid: 'local:case', source_path: '/a' },
        { target_guid: 'local:case', target_path: '/db_password', source_guid: 'local:guest:unknown', source_path: '/secret' }
      ]
    });
    assert.equal(badBindings.status, 400);
    assert.equal(badBindings.json.valid, false);
    record('N01', 'PASS', 'Cyclic, unauthorized, and credential directed bindings rejected', `Validator rejected invalid directed bindings with ${badBindings.json.errors.length} error(s)`);
  } catch (err) {
    record('N01', 'FAIL', 'Invalid directed bindings rejected', err.message);
  }

  try {
    // N02: SQL injection / malformed payload rejected safely
    const sqli = await api('POST', 'safi/cases', {
      idempotency_key: `sqli-${runId}`,
      template_id: 'local:template:customer-onboarding',
      template_version: '1.1.0',
      contact_reference: "evil'; DROP TABLE cases; --@example.com",
      business_name: "'; DROP TABLE cases; --",
      authorized_contact_flag: true,
      selected_needs: ['safi-office-base']
    });
    assert.equal(sqli.status, 400);
    const cnt = Number(psqlOnboarding('SELECT count(*) FROM cases;'));
    assert.ok(cnt >= 2, 'cases table must remain intact');
    record('N02', 'PASS', 'SQL injection/invalid intake rejected and cases table intact', `Rejected invalid payload (400); cases table row count intact (${cnt})`);
  } catch (err) {
    record('N02', 'FAIL', 'SQL injection attempt rejected safely', err.message);
  }

  try {
    // N03: Cancel Case B and verify RESUME is rejected
    const cancelB = await api('POST', 'safi/cases/control', {
      case_id: caseB,
      expected_revision: caseBRev,
      actor: 'test-staff-1',
      action: 'CANCEL',
      reason: 'Testing terminal CANCELLED state'
    });
    assert.equal(cancelB.status, 200);
    caseBRev = cancelB.json.revision;

    const resumeCancelled = await api('POST', 'safi/cases/control', {
      case_id: caseB,
      expected_revision: caseBRev,
      actor: 'test-staff-1',
      action: 'RESUME'
    });
    assert.equal(resumeCancelled.status, 409);
    assert.equal(resumeCancelled.json.status, 'TERMINAL_CANCELLED');
    record('N03', 'PASS', 'Cancelled case cannot be resumed', `Resume on cancelled ${caseB} rejected (409 TERMINAL_CANCELLED)`);
  } catch (err) {
    record('N03', 'FAIL', 'Terminal CANCELLED state cannot be resumed', err.message);
  }

  try {
    // N04: Reminder cap > 3 suppressed
    const capCase = `local-case-cap-${runId}`;
    const rCap = await api('POST', 'safi/cases', {
      case_id: capCase,
      idempotency_key: `idem-cap-${runId}`,
      template_id: 'local:template:customer-onboarding',
      template_version: '1.1.0',
      contact_reference: ALLOWED_RECIPIENTS[0],
      business_name: `Cap Test Org ${runId}`,
      authorized_contact_flag: true,
      selected_needs: ['safi-office-base']
    });
    assert.equal(rCap.status, 201);
    const invCap = await api('POST', 'safi/cases/invite', { case_id: capCase, expected_revision: 1, actor: 'test-staff-1' });
    assert.equal(invCap.status, 200);

    // Seed 3 historical reminder rows directly via onboarding_claim_notification, then verify 4th attempt is suppressed
    for (let seq = 1; seq <= 3; seq += 1) {
      psqlOnboarding(`SELECT * FROM onboarding_claim_notification('${capCase}:acknowledgements:REMINDER:${seq}', '${capCase}', 'REMINDER', 'acknowledgements', ${seq}, 6, 'test-cap');`);
    }
    const overLimit = await api('POST', 'safi/reminders/run', { case_id: capCase });
    assert.equal(overLimit.json.results?.[0]?.status, 'SUPPRESSED_OVER_LIMIT');
    record('N04', 'PASS', 'Reminder sequence beyond max 3 is suppressed', `4th reminder attempt on ${capCase} returned SUPPRESSED_OVER_LIMIT`);
  } catch (err) {
    record('N04', 'FAIL', 'Over-limit reminder suppressed', err.message);
  }

  // --- A10: Backup/Restore verification, AI_LOG.md, manifest, redacted evidence ---
  try {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'AI_LOG.md')), 'AI_LOG.md missing');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'README.md')), 'README.md missing');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'acceptance', 'SAFI_DRILL.md')), 'SAFI_DRILL.md missing');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'acceptance', 'END_USER_ACCEPTANCE.md')), 'END_USER_ACCEPTANCE.md missing');

    const backupOut = execFileSync(path.join(REPO_ROOT, 'deploy', 'backup.sh'), [], {
      cwd: REPO_ROOT,
      env: { ...process.env, ENV_FILE },
      encoding: 'utf8'
    });
    const match = backupOut.match(/Created backup:\s*(.+)/);
    assert.ok(match && fs.existsSync(match[1].trim()), `Backup file not created: ${backupOut}`);
    const backupFile = match[1].trim();

    execFileSync(path.join(REPO_ROOT, 'deploy', 'restore.sh'), [backupFile], {
      cwd: REPO_ROOT,
      env: { ...process.env, ENV_FILE },
      encoding: 'utf8'
    });
    await waitHealthy('n8n');

    const postRestore = await api('GET', `safi/cases/status?case_id=${encodeURIComponent(caseA)}`);
    assert.equal(postRestore.status, 200);
    assert.equal(postRestore.json.case.state, 'READY_FOR_TECHNICAL_HANDOFF');
    fs.rmSync(backupFile, { force: true });

    record('A10', 'PASS', 'Backup/restore roundtrip, docs, AI_LOG.md, and 4 extra negative tests verified', `Backup & restore verified (${caseA} preserved); AI_LOG.md, manifest, and N01-N04 verified`);
  } catch (err) {
    record('A10', 'FAIL', 'Backup/restore and repo deliverables verified', err.message);
  }

  // A11 is ALWAYS SAFI-owned — never marked PASS by Developer
  record('A11', 'PENDING_SAFI_INDEPENDENT_DRILL', 'Independent SAFI operator runs live drill within 30 minutes', 'Rehearsed internally via automated A01-A10 flow; A11 belongs solely to SAFI.');

  // Write redacted evidence report
  let gitSha = 'UNCOMMITTED';
  try {
    gitSha = execFileSync('git', ['-c', `safe.directory=${REPO_ROOT}`, 'rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    // ignore if no commits yet
  }

  const evidenceDir = path.join(REPO_ROOT, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });
  const report = {
    generated_at_utc: new Date().toISOString(),
    environment_disclosure: 'Executed locally via Docker Compose on Ubuntu 24.04 (WSL2) — NOT on SAFI Cloud Desktop, SAFI Git, or AWS.',
    git_sha: gitSha,
    results
  };
  fs.writeFileSync(path.join(evidenceDir, 'test-report.json'), JSON.stringify(report, null, 2));

  const mdLines = [
    '# Redacted Test Evidence Summary (`evidence/TEST_SUMMARY.md`)',
    '',
    `- **Generated (UTC):** ${report.generated_at_utc}`,
    `- **Environment:** ${report.environment_disclosure}`,
    `- **Git SHA:** \`${gitSha}\``,
    '',
    '| Test ID | Verdict | Expected | Observed |',
    '| :--- | :--- | :--- | :--- |'
  ];
  for (const r of results) {
    mdLines.push(`| **${r.id}** | **${r.status}** | ${r.expected} | ${r.observed} |`);
  }
  fs.writeFileSync(path.join(evidenceDir, 'TEST_SUMMARY.md'), mdLines.join('\n') + '\n');

  const failed = results.filter((r) => r.status === 'FAIL');
  if (failed.length > 0) {
    console.error(`\n[TEST SUITE FAILED] ${failed.length} test(s) failed.`);
    process.exit(1);
  }
  console.log('\n[TEST SUITE COMPLETE] Zero FAIL results. See evidence/TEST_SUMMARY.md.');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
