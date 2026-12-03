'use strict';

const state = {
  cases: [],
  selectedCaseId: null,
  selectedCase: null,
  overview: null,
  chatHistory: []
};

const CHECKLIST_LABELS = {
  owner_funded_aws: { label: 'Owner-Funded AWS Account', refKey: 'evidence_ref', boolKey: 'acknowledged' },
  billing_budget: { label: 'Billing & Budget Alerts', refKey: 'evidence_ref', boolKey: 'acknowledged' },
  delegated_iam: { label: 'Delegated IAM Access', refKey: 'evidence_ref', boolKey: 'acknowledged' },
  service_needs: { label: 'Selected Service Needs', refKey: 'evidence_ref', boolKey: 'acknowledged' },
  next_technical_action: { label: 'Next Technical Action', refKey: 'summary', boolKey: 'defined' }
};

const CUSTOMER_DETAIL_KEYS = ['owner_funded_aws', 'billing_budget', 'delegated_iam', 'service_needs'];
const REVIEW_SOURCE_STATES = ['INVITED', 'IN_PROGRESS', 'AWAITING_CUSTOMER'];
const REVIEW_NEXT_ACTION = 'Review customer evidence and confirm technical handoff readiness';

const STAGE_LABELS = {
  NEW: 'New', INVITED: 'Invited', AWAITING_CUSTOMER: 'Waiting for customer',
  IN_PROGRESS: 'In progress', AWAITING_SAFI: 'Awaiting SAFI',
  READY_FOR_TECHNICAL_HANDOFF: 'Handoff ready', SUSPENDED: 'Paused', CANCELLED: 'Cancelled'
};

function displayLabel(key) {
  const labels = { ...STAGE_LABELS, DELIVERED_VERIFIED: 'Receipt verified', DELIVERY_UNKNOWN: 'Check delivery', FAILED_PRE_SEND: 'Send failed' };
  return labels[key] || String(key || '').toLowerCase().replaceAll('_', ' ');
}

function showCaseTab(tab) {
  document.querySelectorAll('[data-case-tab]').forEach(button => {
    const selected = button.dataset.caseTab === tab;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', selected);
    document.getElementById('case-section-' + button.dataset.caseTab).classList.toggle('hidden', !selected);
  });
}

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(msg, isError = false) {
  const el = document.getElementById('toast-bar');
  el.textContent = msg;
  el.className = isError ? 'toast err' : 'toast';
  setTimeout(() => { el.className = 'toast hidden'; }, 4200);
}

async function api(url, opts = {}) {
  let requestBody = opts.body;
  let idempotencyFingerprint = null;
  const isPost = String(opts.method || 'GET').toUpperCase() === 'POST';
  const needsIdempotency = isPost && (
    url === '/api/cases' || /^\/api\/cases\/[^/]+\/(?:update|control|handoff)(?:\?|$)/.test(url)
  );
  if (needsIdempotency) {
    let parsedBody = {};
    try { parsedBody = JSON.parse(requestBody || '{}'); } catch { parsedBody = {}; }
    if (!parsedBody.idempotency_key) {
      const input = `${url}\n${JSON.stringify(parsedBody)}`;
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
      idempotencyFingerprint = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
      const pending = JSON.parse(sessionStorage.getItem('safi.pending-idempotency') || '{}');
      parsedBody.idempotency_key = pending[idempotencyFingerprint] || `portal-${crypto.randomUUID()}`;
      pending[idempotencyFingerprint] = parsedBody.idempotency_key;
      sessionStorage.setItem('safi.pending-idempotency', JSON.stringify(pending));
      requestBody = JSON.stringify(parsedBody);
    }
  }
  let res;
  try {
    res = await fetch(url, {
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
      body: requestBody
    });
  } catch (err) {
    return { ok: false, status: 0, json: { status: 'NETWORK_ERROR', message: 'The service could not be reached. Retry the same action; its request key is kept for a safe retry.' } };
  }
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (idempotencyFingerprint && res.ok) {
    const pending = JSON.parse(sessionStorage.getItem('safi.pending-idempotency') || '{}');
    delete pending[idempotencyFingerprint];
    sessionStorage.setItem('safi.pending-idempotency', JSON.stringify(pending));
  }
  return { ok: res.ok, status: res.status, json };
}

async function checkAuth() {
  const r = await api('/api/auth/me');
  if (r.ok && r.json.authenticated) {
    document.getElementById('login-screen').classList.add('hidden');
    document.getElementById('app-shell').classList.remove('hidden');
    document.getElementById('operator-badge').textContent = r.json.email;
    await Promise.all([loadCases(), loadOverview()]);
  } else {
    document.getElementById('app-shell').classList.add('hidden');
    document.getElementById('login-screen').classList.remove('hidden');
  }
}

async function loadOverview() {
  const r = await api('/api/overview');
  if (!r.ok) return;
  state.overview = r.json;
  renderFollowUpPreview();
  const manifest = r.json.manifest || {};
  if (manifest.release_version) {
    document.getElementById('manifest-ver').textContent = `v${manifest.release_version}`;
  }
  const allowed = r.json.config?.allowed_test_recipients || [];
  document.getElementById('allowed-hint').textContent = allowed.join(', ') || 'configured in .env';
  if (allowed[0] && !document.getElementById('create-email').value) {
    document.getElementById('create-email').value = allowed[0];
  }
  const aiConfigured = Boolean(r.json.config?.ai_configured);
  document.getElementById('assistant-status').textContent = aiConfigured
    ? `Connected to ${r.json.config.ai_model}; advice never changes a case by itself.`
    : 'AI endpoint is not configured; case management remains available.';
  document.getElementById('btn-wf04-proposal').disabled = !aiConfigured;
  document.getElementById('chat-input').disabled = !aiConfigured;
  document.querySelector('#chat-form button[type="submit"]').disabled = !aiConfigured;
  renderOverviewTab();
}

async function loadCases(preserveSelection = true) {
  const r = await api('/api/cases');
  if (!r.ok) return toast(r.json.message || 'Failed to load cases', true);
  state.cases = r.json.cases || [];
  renderCaseList();
  if (preserveSelection && state.selectedCaseId) {
    const still = state.cases.find((c) => c.case_id === state.selectedCaseId);
    if (still) return selectCase(still.case_id);
  }
  if (state.cases.length > 0 && !state.selectedCaseId) {
    await selectCase(state.cases[0].case_id);
  }
}

async function selectCase(caseId) {
  if (state.selectedCaseId !== caseId) {
    state.chatHistory = [];
  }
  if (state.selectedCaseId !== caseId) {
    state.selectedCase = null;
    renderCaseDetail();
    document.getElementById('chat-messages').replaceChildren();
    appendChatMessage('assistant', 'Ask about the outstanding checklist items, customer reminders, or handoff readiness.');
  }
  state.selectedCaseId = caseId;
  document.getElementById('guards-case-id').textContent = caseId;
  renderCaseList();
  const r = await api(`/api/cases/${encodeURIComponent(caseId)}`);
  if (state.selectedCaseId !== caseId) return;
  if (!r.ok || !r.json.case) return toast('Could not load case details', true);
  const changedStage = state.selectedCase?.state !== r.json.case.state;
  state.selectedCase = r.json.case;
  const idx = state.cases.findIndex((c) => c.case_id === caseId);
  if (idx >= 0) {
    state.cases[idx] = { ...state.cases[idx], ...r.json.case };
    renderCaseList();
  }
  renderCaseDetail();
  if (changedStage) {
    disablePreviousChatActions();
    showCaseTab(['NEW', 'INVITED'].includes(state.selectedCase.state) ? 'emails' : 'checklist');
    document.querySelector('.detail-panel').scrollTop = 0;
  }
}

function renderCaseList() {
  const filter = (document.getElementById('case-search').value || '').toLowerCase().trim();
  const wrap = document.getElementById('case-list');
  const stage = document.getElementById('case-stage-filter').value;
  const filtered = state.cases.filter((c) => {
    if (stage && c.state !== stage) return false;
    if (!filter) return true;
    return [c.business_name, c.case_id, c.contact_reference, c.state].some((v) =>
      String(v || '').toLowerCase().includes(filter)
    );
  });
  const terminal = ['CANCELLED', 'READY_FOR_TECHNICAL_HANDOFF'];
  document.getElementById('metric-open').textContent = state.cases.filter((c) => !terminal.includes(c.state)).length;
  document.getElementById('metric-customer').textContent = state.cases.filter((c) => c.state === 'AWAITING_CUSTOMER').length;
  document.getElementById('metric-review').textContent = state.cases.filter((c) => c.state === 'AWAITING_SAFI').length;
  document.getElementById('metric-ready').textContent = state.cases.filter((c) => c.state === 'READY_FOR_TECHNICAL_HANDOFF').length;
  if (filtered.length === 0) {
    wrap.innerHTML = '<div class="muted small" style="padding:12px;">No matching cases.</div>';
    return;
  }
  wrap.innerHTML = filtered
    .map(
      (c) => `
      <button type="button" aria-pressed="${c.case_id === state.selectedCaseId}" class="case-item ${c.case_id === state.selectedCaseId ? 'active' : ''}" data-case-id="${esc(c.case_id)}">
        <div class="case-item-top">
          <span class="case-item-name">${esc(c.business_name)}</span>
          <span class="badge ${esc(c.state)}">${esc(displayLabel(c.state))}</span>
        </div>
        <div class="case-item-sub">
          <span><code>${esc(c.case_id.slice(0, 22))}</code></span>
          <span>rev ${esc(c.revision)}</span>
        </div>
      </button>`
    )
    .join('');

  wrap.querySelectorAll('.case-item').forEach((el) => {
    el.addEventListener('click', () => selectCase(el.dataset.caseId));
  });
}

function renderCaseDetail() {
  const c = state.selectedCase;
  if (!c) {
    document.getElementById('no-case-selected').classList.remove('hidden');
    document.getElementById('case-detail-content').classList.add('hidden');
    document.getElementById('btn-wf04-proposal').disabled = true;
    return;
  }
  document.getElementById('no-case-selected').classList.add('hidden');
  document.getElementById('case-detail-content').classList.remove('hidden');

  document.getElementById('detail-business').textContent = c.business_name;
  const stPill = document.getElementById('detail-state-pill');
  stPill.textContent = displayLabel(c.state);
  stPill.className = `badge ${c.state}`;
  document.getElementById('detail-rev-pill').textContent = `revision ${c.revision}`;
  document.getElementById('detail-optout-pill').classList.toggle('hidden', !c.opt_out_flag);
  document.getElementById('detail-case-id').textContent = c.case_id;
  document.getElementById('detail-contact').textContent = c.contact_reference;
  document.getElementById('detail-pending-step').textContent = displayLabel(c.pending_step) || '—';
  document.getElementById('detail-next-action').textContent = c.next_action || '-';
  const serviceLabels = new Map([...document.querySelectorAll('#create-needs input')].map(input =>
    [input.value, input.labels[0].textContent.trim()]));
  document.getElementById('detail-services').textContent = (c.selected_needs || [])
    .map(value => serviceLabels.get(value) || value).join(', ') || 'None recorded';

  // Customer information is a checklist milestone. Actual state transitions remain in Activity.
  const stages = [
    ['NEW', 'Intake'], ['INVITED', 'Invited'], ['IN_PROGRESS', 'In progress'],
    ['AWAITING_CUSTOMER', 'Customer information'], ['AWAITING_SAFI', 'Awaiting SAFI'],
    ['READY_FOR_TECHNICAL_HANDOFF', 'Handoff']
  ];
  const displayState = c.state === 'SUSPENDED' ? c.suspended_from_state : c.state;
  const visited = new Set((c.evidence || []).flatMap(e => [e.details?.from_state, e.details?.to_state]));
  visited.add('NEW');
  updateCaseBrief(c);
  document.getElementById('lifecycle-stepper').innerHTML = stages.map(([stage, label]) => {
    const isMilestone = stage === 'AWAITING_CUSTOMER' || stage === 'READY_FOR_TECHNICAL_HANDOFF';
    const done = stage === 'AWAITING_CUSTOMER'
      ? missingCustomerDetails(c.checklist).length === 0
      : stage === 'READY_FOR_TECHNICAL_HANDOFF'
        ? c.state === stage
        : visited.has(stage) && displayState !== stage;
    const active = !done && displayState === stage;
    const style = done ? ' done' : active ? ' current' : '';
    const title = isMilestone && done ? ` aria-label="${label}, complete"` : '';
    return `<div class="step-box${style}"${active ? ' aria-current="step"' : ''}${title}><span class="stage-marker" aria-hidden="true">${done ? '✓' : '•'}</span>${label}</div>`;
  }).join('');

  // Control buttons
  const terminal = c.state === 'CANCELLED' || c.state === 'READY_FOR_TECHNICAL_HANDOFF';
  const locked = terminal || c.state === 'SUSPENDED';
  document.getElementById('btn-send-invite').disabled = c.state !== 'NEW';
  renderReminderStatus(c);
  document.getElementById('btn-suspend-resume').textContent = c.state === 'SUSPENDED' ? 'Resume case' : 'Suspend case';
  document.getElementById('btn-suspend-resume').disabled = terminal;
  document.getElementById('btn-cancel-case').disabled = terminal;
  const handoffReady = c.state === 'AWAITING_SAFI' && allChecklistReady(c);
  const handoffButton = document.getElementById('btn-approve-handoff');
  handoffButton.disabled = locked || !handoffReady;
  handoffButton.title = handoffReady
    ? 'Record staff approval and complete the handoff milestone.'
    : c.state !== 'AWAITING_SAFI'
      ? 'Move the case to Staff review before approving handoff.'
      : 'Verify all five checklist gates before approving handoff.';
  document.getElementById('btn-save-checklist').disabled = locked;
  document.getElementById('btn-toggle-optout').disabled = terminal;
  document.getElementById('btn-wf04-proposal').disabled = locked || !state.overview?.config?.ai_configured;
  document.getElementById('btn-toggle-optout').textContent = c.opt_out_flag ? 'Re-enable emails' : 'Stop emails';

  document.getElementById('update-pending-step').value = c.pending_step || 'aws_readiness';
  document.getElementById('update-next-action').value = c.next_action || '';
  const target = document.getElementById('update-target-state');
  const allowed = {
    INVITED: ['IN_PROGRESS'],
    AWAITING_CUSTOMER: ['IN_PROGRESS'],
    AWAITING_SAFI: ['IN_PROGRESS']
  }[c.state] || [];
  if (receiptVerified(c) && [...REVIEW_SOURCE_STATES, 'AWAITING_SAFI'].includes(c.state)) allowed.push('AWAITING_CUSTOMER');
  for (const option of target.options) {
    option.hidden = Boolean(option.value) && !allowed.includes(option.value);
    option.disabled = option.hidden;
  }
  target.value = '';
  document.getElementById('followup-due').value = '';
  document.getElementById('update-pending-step').disabled = locked;
  document.getElementById('update-next-action').disabled = locked;
  document.getElementById('update-target-state').disabled = locked;

  // Notifications list
  const notifs = [...(c.notifications || [])].reverse();
  document.getElementById('tab-email-count').textContent = notifs.length;
  const verified = checklistCount(c);
  document.getElementById('tab-checklist-count').textContent = `${verified}/5`;
  document.getElementById('checklist-summary').textContent = `${verified} of 5 requirements verified`;
  const notifWrap = document.getElementById('notifications-list');
  if (notifs.length === 0) {
    notifWrap.innerHTML = '<div class="muted small">No customer emails yet.</div>';
  } else {
    notifWrap.innerHTML = notifs
      .map(
        (n) => `
      <div class="notif-row">
        <div>
          <strong>${esc(displayLabel(n.purpose))}</strong>
          <span class="badge ${esc(n.delivery_state)}">${esc(displayLabel(n.delivery_state))}</span>
          <div class="muted small">${esc(displayLabel(n.pending_step))}${n.created_at ? ' · ' + esc(new Date(n.created_at).toLocaleString()) : ''}</div>
          <details class="item-details"><summary>Message details</summary><code>${esc(n.notification_key)}</code>
            ${n.evidence_reference ? `<p>Mailbox reference <code>${esc(n.evidence_reference)}</code></p>` : ''}
          </details>
        </div>
        ${
          n.delivery_state === 'SENT' || n.delivery_state === 'DELIVERY_UNKNOWN'
            ? `<button class="btn small secondary rec-open-btn" data-notif="${esc(n.notification_id)}" data-state="${esc(n.delivery_state)}">${
                n.delivery_state === 'DELIVERY_UNKNOWN' ? 'Check delivery' : 'Verify receipt'
              }</button>`
            : ''
        }
      </div>`
      )
      .join('');
    notifWrap.querySelectorAll('.rec-open-btn').forEach((btn) => {
      btn.addEventListener('click', () => openReconcileModal(c.case_id, btn.dataset.notif, btn.dataset.state));
    });
  }

  // Checklist grid
  const chkWrap = document.getElementById('checklist-grid');
  chkWrap.innerHTML = Object.entries(CHECKLIST_LABELS)
    .map(([key, meta]) => {
      const item = (c.checklist && c.checklist[key]) || {};
      const boolVal = Boolean(item[meta.boolKey]);
      const verVal = Boolean(item.verified_by_staff);
      const refVal = item[meta.refKey] || '';
      return `
      <div class="chk-row" data-key="${esc(key)}">
        <strong class="requirement-name">${esc(meta.label)}</strong>
        <label class="check-control"><input type="checkbox" class="chk-bool" ${boolVal ? 'checked' : ''} ${locked ? 'disabled' : ''} aria-label="${esc(meta.label)} ${meta.boolKey === 'defined' ? 'defined' : 'acknowledged'}" /> <span>${meta.boolKey === 'defined' ? 'Defined' : 'Acknowledged'}</span></label>
        <label class="check-control"><input type="checkbox" class="chk-ver" ${verVal ? 'checked' : ''} ${locked ? 'disabled' : ''} aria-label="${esc(meta.label)} verified by staff" /> <span>Verified</span></label>
        <input type="text" class="chk-ref-input" placeholder="${meta.refKey === 'summary' ? 'Action summary' : 'Evidence reference'}" aria-label="${esc(meta.label)} evidence" value="${esc(refVal)}" ${locked ? 'disabled' : ''} />
      </div>`;
    })
    .join('');
  target.dispatchEvent(new Event('change'));

  // Evidence list
  const evList = [...(c.evidence || [])].reverse();
  const evWrap = document.getElementById('evidence-list');
  evWrap.innerHTML = evList
    .map(
      (ev) => `
    <div class="ev-row ${esc(ev.result)}">
      <div>
        <strong>${esc(displayLabel(ev.operation))}</strong> · <span class="badge ${esc(ev.result)}">${esc(ev.result)}</span>
        · rev ${esc(ev.revision)} · by <code>${esc(ev.actor)}</code>
        <div class="muted small">${esc(ev.created_at)} · record <code>${esc(ev.record_id)}</code>${ev.earlier_record_id ? ` · corrects <code>${esc(ev.earlier_record_id)}</code>` : ''}</div>
      </div>
      ${!locked ? `<button class="btn ghost xs corr-open-btn" data-rec="${esc(ev.record_id)}">Record Correction</button>` : ''}
    </div>`
    )
    .join('');
  if (!evList.length) evWrap.innerHTML = '<p class="muted">No activity recorded yet.</p>';
  evWrap.querySelectorAll('.corr-open-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('corr-earlier-id').value = btn.dataset.rec;
      document.getElementById('corr-reason').value = '';
      document.getElementById('corr-next-action').value = '';
      document.getElementById('correction-modal').classList.remove('hidden');
    });
  });
}

function missingCustomerDetails(checklist) {
  return CUSTOMER_DETAIL_KEYS.filter(key => {
    const item = checklist?.[key];
    return item?.acknowledged !== true || !String(item.evidence_ref || '').trim();
  });
}

function readChecklistDraft() {
  const patch = {};
  document.querySelectorAll('#checklist-grid .chk-row').forEach(row => {
    const key = row.dataset.key;
    const meta = CHECKLIST_LABELS[key];
    patch[key] = {
      [meta.boolKey]: row.querySelector('.chk-bool').checked,
      verified_by_staff: row.querySelector('.chk-ver').checked,
      [meta.refKey]: row.querySelector('.chk-ref-input').value.trim() || null
    };
  });
  return patch;
}

function checklistReviewStatus(c, checklist) {
  const available = REVIEW_SOURCE_STATES.includes(c?.state);
  const missing = available ? missingCustomerDetails(checklist) : [];
  return { available, missing, ready: available && missing.length === 0 };
}

function renderChecklistActions() {
  const draft = readChecklistDraft();
  const review = checklistReviewStatus(state.selectedCase, draft);
  const button = document.getElementById('btn-send-review');
  const help = document.getElementById('review-help');
  button.hidden = !review.available;
  button.disabled = !review.ready || document.getElementById('btn-save-checklist').disabled;
  help.hidden = !review.available;
  help.textContent = !review.available ? '' : review.ready
    ? 'Customer details are recorded. You can send this checklist to SAFI review.'
    : 'Add the customer acknowledgements and their evidence to send this checklist to SAFI review.';
  renderFollowUpPreview();
}

function followUpQuestions() {
  const questions = state.overview?.customer_follow_up_questions;
  const catalog = new Map((Array.isArray(questions) ? questions : []).map(row => [row.item_key, row.question]));
  return CUSTOMER_DETAIL_KEYS.every(key => catalog.has(key)) ? catalog : null;
}

function renderFollowUpPreview() {
  const c = state.selectedCase;
  const preview = document.getElementById('follow-up-preview');
  preview.hidden = !c || document.getElementById('update-target-state').value !== 'AWAITING_CUSTOMER';
  if (preview.hidden) return;
  const missing = missingCustomerDetails(readChecklistDraft());
  const catalog = followUpQuestions();
  document.getElementById('follow-up-recipient').textContent = c.contact_reference;
  const status = document.getElementById('follow-up-preview-status');
  const list = document.getElementById('follow-up-questions');
  list.replaceChildren();
  if (!missing.length) {
    status.textContent = 'All customer details are recorded. Review the checklist and send the case to SAFI review.';
  } else if (!catalog) {
    status.textContent = 'The approved follow-up questions could not be loaded. Refresh the workspace before scheduling.';
  } else {
    status.textContent = 'To continue onboarding, please reply with the following details:';
    for (const key of missing) {
      const item = document.createElement('li');
      item.textContent = catalog.get(key);
      list.appendChild(item);
    }
  }
}

function checklistCount(c) {
  return Object.entries(CHECKLIST_LABELS).filter(([key, meta]) => {
    const item = c?.checklist?.[key];
    return item?.[meta.boolKey] && item.verified_by_staff && String(item[meta.refKey] || '').trim();
  }).length;
}

function allChecklistReady(c) {
  return checklistCount(c) === Object.keys(CHECKLIST_LABELS).length;
}

function receiptVerified(c) {
  return (c.notifications || []).some(n => n.purpose === 'INVITATION' && n.delivery_state === 'DELIVERED_VERIFIED' && n.evidence_reference?.trim());
}

function updateCaseBrief(c) {
  const target = document.getElementById('update-target-state');
  const receipt = receiptVerified(c);
  const review = checklistReviewStatus(c, c.checklist);
  const canRequestDetails = receipt && review.missing.length > 0;
  const invite = (c.notifications || []).find(n => n.purpose === 'INVITATION' && ['SENT','DELIVERY_UNKNOWN'].includes(n.delivery_state));
  const edit = value => {
    showCaseTab('checklist');
    target.value = value;
    const next = document.getElementById('update-next-action');
    target.dispatchEvent(new Event('change'));
    (value === 'AWAITING_CUSTOMER' ? document.getElementById('followup-due') : next).focus();
  };
  const guidance = review.ready
    ? ['Customer information complete', 'Send the recorded details to SAFI for review.', 'Open SAFI review', openChecklistReview]
    : {
    NEW: ['Invite the customer', 'Confirm the recipient and send the onboarding invitation.', 'Send invitation', () => document.getElementById('btn-send-invite').click()],
    INVITED: receipt
      ? ['Set a customer follow-up', 'Choose the outstanding step and when the customer should hear from you.', 'Set follow-up', () => edit('AWAITING_CUSTOMER')]
      : ['Verify invitation receipt', 'Confirm delivery in the recipient mailbox and record a reference before scheduling follow-ups.', invite && 'Record receipt', () => openReconcileModal(c.case_id, invite.notification_id, invite.delivery_state)],
    AWAITING_CUSTOMER: ['Waiting for customer information', 'When a reply arrives, record the acknowledgement and evidence below.', 'Record reply', () => edit('IN_PROGRESS')],
    IN_PROGRESS: canRequestDetails
      ? ['Review the customer response', 'Record the answers received and preview a follow-up for the details still missing.', 'Request missing information', () => edit('AWAITING_CUSTOMER')]
      : ['Review the customer response', 'Record the customer acknowledgements and their evidence.', 'Open checklist', () => showCaseTab('checklist')],
    AWAITING_SAFI: allChecklistReady(c)
      ? ['Awaiting SAFI', 'All five requirements are verified. A staff member can approve the technical handoff.', 'Approve technical handoff', () => document.getElementById('btn-approve-handoff').click()]
      : ['Awaiting SAFI', 'Verify the remaining checklist items before approving handoff.', 'Review checklist', () => showCaseTab('checklist')],
    SUSPENDED: ['Case paused', 'Resume the case to continue onboarding.'],
    CANCELLED: ['Case cancelled', 'The activity history is available below.'],
    READY_FOR_TECHNICAL_HANDOFF: ['Ready for technical handoff', 'Staff approval is recorded in the activity history.']
  };
  const [heading, note, label, action] = guidance[c.state] || ['Review case', 'Check the latest case activity.'];
  document.getElementById('work-heading').textContent = heading;
  document.getElementById('work-note').textContent = note;
  const button = document.getElementById('work-action');
  button.hidden = !label;
  button.textContent = label || '';
  button.onclick = action || null;
  const secondary = document.getElementById('work-secondary');
  const secondaryAction = c.state === 'INVITED' && !review.ready ? ['Record reply', 'IN_PROGRESS'] : null;
  const waitingForCustomer = c.state === 'AWAITING_CUSTOMER';
  secondary.hidden = !secondaryAction && !waitingForCustomer;
  secondary.textContent = waitingForCustomer ? 'View reminders' : secondaryAction?.[0] || '';
  secondary.onclick = waitingForCustomer ? () => showCaseTab('emails') :
    secondaryAction ? () => edit(secondaryAction[1]) : null;
}

function openChecklistReview() {
  showCaseTab('checklist');
  const button = document.getElementById('btn-send-review');
  (button.disabled ? document.getElementById('update-target-state') : button).focus();
}

function renderReminderStatus(c) {
  const reason = reminderEligibilityReason(c);
  const button = document.getElementById('btn-run-reminder');
  button.disabled = Boolean(reason);
  button.title = reason || 'Run the due reminder for this eligible case.';
  const badge = document.getElementById('detail-reminder-status');
  badge.textContent = reason ? `Reminders · ${reason}` : 'Reminder is due';
  badge.className = `reminder-status${reason ? '' : ' due'}`;
}

function reminderEligibilityReason(c) {
  if (c.state === 'INVITED' && !receiptVerified(c)) return 'invitation receipt needs verification';
  if (c.state !== 'AWAITING_CUSTOMER') return 'only scheduled while awaiting the customer';
  if (!missingCustomerDetails(c.checklist).length) return 'all customer details are recorded';
  if (!c.authorized_contact_flag || c.opt_out_flag) return 'contact is not eligible';
  if (!receiptVerified(c)) return 'invitation receipt needs verification';
  const notifications = c.notifications || [];
  if (notifications.some((n) => n.pending_step === c.pending_step && n.delivery_state === 'DELIVERY_UNKNOWN')) {
    return 'delivery needs staff reconciliation';
  }
  const activeStates = ['CLAIMED', 'SENT', 'DELIVERED_VERIFIED', 'DELIVERY_UNKNOWN'];
  const reminders = notifications.filter((n) => n.purpose === 'REMINDER' && n.pending_step === c.pending_step && activeStates.includes(n.delivery_state));
  const max = Number(state.overview?.config?.reminder_max_count || 3);
  if (reminders.some(n => n.delivery_state === 'CLAIMED')) return 'a send is already pending';
  if (reminders.length >= max) return 'reminder limit reached';
  if (!c.due_at) return 'no due date is set';
  const due = new Date(c.due_at);
  if (Number.isNaN(due.getTime())) return 'due date is invalid';
  if (due.getTime() > Date.now()) return `scheduled for ${due.toLocaleString()}`;
  const cooldown = Number(state.overview?.config?.reminder_cooldown_seconds || 86400);
  const latest = reminders.reduce((found, item) => {
    const at = new Date(item.updated_at || item.created_at);
    return !Number.isNaN(at.getTime()) && (!found || at > found) ? at : found;
  }, null);
  if (latest && Date.now() - latest.getTime() < cooldown * 1000) return 'cooldown is active';
  return '';
}

function disablePreviousChatActions(activeBtn = null, doneLabel = null) {
  document.querySelectorAll('#chat-messages .msg-action-btn').forEach((b) => {
    b.disabled = true;
    if (activeBtn && b === activeBtn && doneLabel) {
      b.textContent = doneLabel;
    }
  });
}

function appendChatMessage(role, text, meta = '', actionBtn = null) {
  const wrap = document.getElementById('chat-messages');
  const msgDiv = document.createElement('div');
  msgDiv.className = `msg ${role}`;
  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.textContent = text;
  msgDiv.appendChild(bubble);
  if (meta) {
    const m = document.createElement('div');
    m.className = 'msg-meta';
    m.textContent = meta;
    msgDiv.appendChild(m);
  }
  if (actionBtn) {
    const b = document.createElement('button');
    b.className = 'btn primary small msg-action-btn';
    b.textContent = actionBtn.label;
    b.addEventListener('click', () => actionBtn.onClick(b));
    msgDiv.appendChild(b);
  }
  wrap.appendChild(msgDiv);
  wrap.scrollTop = wrap.scrollHeight;
}

async function runWf04Proposal() {
  if (!state.selectedCase) return toast('Select a case first', true);
  const caseId = state.selectedCaseId;
  const revision = state.selectedCase.revision;
  appendChatMessage('user', `Run WF04 structured AI guidance for ${state.selectedCase.case_id}`);
  const r = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/ai-guidance`, {
    method: 'POST',
    body: JSON.stringify({})
  });
  if (!r.ok) {
    return appendChatMessage('assistant', `WF04 failed cleanly (${r.status}): ${r.json.reason || r.json.message || 'error'}`, 'state_changed: false');
  }
  if (caseId !== state.selectedCaseId || revision !== state.selectedCase?.revision) return;
  const g = r.json.guidance || {};
  const handoffProposal = /handoff|staff.review/i.test(String(g.proposed_next_step || '') + ' ' + String(g.explanation || ''));
  const reviewReady = checklistReviewStatus(state.selectedCase, state.selectedCase.checklist).ready;
  if (r.json.case_guidance && (reviewReady || handoffProposal || r.json.verified_case_state === 'AWAITING_SAFI')) {
    const reviewShortcut = reviewReady ? { label: 'Open SAFI review', onClick: openChecklistReview } : null;
    appendChatMessage('assistant', r.json.case_guidance.reply, 'Based on the saved case', reviewShortcut);
    return;
  }
  const msg = `Proposed Step: ${g.proposed_next_step}\n\n${g.explanation}\n\nChecklist Keys: ${(g.suggested_checklist_keys || []).join(', ') || 'none'}`;
  const meta = `WF04 Schema-Validated · state_changed: ${r.json.state_changed} · verified revision stayed ${r.json.verified_case_revision}`;
  appendChatMessage('assistant', msg, meta, {
    label: `Confirm & Set next_action = "${g.proposed_next_step}"`,
    onClick: async (btn) => {
      if (caseId !== state.selectedCaseId || revision !== state.selectedCase?.revision) return;
      const upd = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/update`, {
        method: 'POST',
        body: JSON.stringify({
          expected_revision: state.selectedCase.revision,
          next_action: g.proposed_next_step
        })
      });
      if (!upd.ok) return toast(upd.json.status || 'Update failed', true);
      disablePreviousChatActions(btn, `✓ Applied "${g.proposed_next_step}"`);
      toast(`Confirmed AI suggestion (rev ${upd.json.revision})`);
      await selectCase(state.selectedCaseId);
    }
  });
  await selectCase(state.selectedCaseId);
}

async function sendChatPrompt(text) {
  if (!text.trim()) return;
  const caseId = state.selectedCaseId;
  const revision = state.selectedCase?.revision;
  appendChatMessage('user', text);
  const r = await api('/api/assistant/chat', {
    method: 'POST',
    body: JSON.stringify({ case_id: caseId, message: text, history: state.chatHistory })
  });
  if (state.selectedCaseId !== caseId || state.selectedCase?.revision !== revision) return;
  if (!r.ok) return appendChatMessage('assistant', r.json.message || `Assistant error (${r.status})`);
  state.chatHistory.push({ role: 'user', content: text }, { role: 'assistant', content: r.json.reply });

  const c = state.selectedCase;
  const action = r.json.recommended_action_type;
  let shortcut = null;
  if (action === 'ADVANCE_AWAITING_SAFI' && checklistReviewStatus(c, c?.checklist).ready) {
    shortcut = { label: 'Open SAFI review', onClick: openChecklistReview };
  } else if ((action === 'APPROVE_HANDOFF' && c?.state === 'AWAITING_SAFI' && allChecklistReady(c)) ||
      (action === 'SEND_INVITE' && c?.state === 'NEW')) {
    shortcut = {
      label: 'Go to next action',
      onClick: () => {
        const button = document.getElementById('work-action');
        if (!button.hidden) button.focus();
      }
    };
  } else if (action === 'RUN_REMINDER' && c && !reminderEligibilityReason(c)) {
    shortcut = { label: 'Open customer emails', onClick: () => showCaseTab('emails') };
  }

  appendChatMessage('assistant', r.json.reply, r.json.guidance_source === 'case_state' ? 'Based on the saved case' : 'AI suggestion', shortcut);
}

function renderOverviewTab() {
  const ov = state.overview;
  if (!ov) return;
  const healthWrap = document.getElementById('health-grid');
  healthWrap.innerHTML = Object.entries(ov.services || {})
    .map(
      ([name, s]) => `
    <div class="health-tile">
      <strong>${esc(name)}</strong>
      <div><span class="badge ${s.healthy ? 'PASS' : 'FAIL'}">${s.healthy ? 'HEALTHY' : 'DOWN'}</span></div>
    </div>`
    )
    .join('');

  const cfg = ov.config || {};
  document.getElementById('config-summary').innerHTML = `
    <div class="small">
      <div><strong>AI Endpoint:</strong> ${cfg.ai_configured ? `Configured (<code>${esc(cfg.ai_model)}</code>)` : '<span class="badge FAIL">UNCONFIGURED (never mocked)</span>'}</div>
      <div><strong>SMTP Host:</strong> <code>${esc(cfg.smtp_host)}</code></div>
      <div><strong>Reminder Policy:</strong> cooldown <code>${esc(cfg.reminder_cooldown_seconds)}s</code> · max <code>${esc(cfg.reminder_max_count)}</code> · cron <code>${esc(cfg.reminder_cron)}</code></div>
      <div><strong>Allowed Recipients:</strong> ${esc((cfg.allowed_test_recipients || []).join(', '))}</div>
    </div>`;

  const man = ov.manifest || {};
  const imgs = Object.entries(man.images || {})
    .map(([k, v]) => `<tr><td><code>${esc(k)}</code></td><td><code>${esc(v.tag)}</code></td><td><code>${esc(v.digest)}</code></td></tr>`)
    .join('');
  document.getElementById('manifest-summary').innerHTML = `
    <div class="small" style="margin-bottom:8px;">
      <strong>Release:</strong> <code>${esc(man.git_tag || man.release_version)}</code> · <strong>Git SHA:</strong> <code>${esc(man.git_sha || 'Unpinned')}</code> · <strong>Template SHA-256:</strong> <code>${esc(man.template?.digest_sha256)}</code>
    </div>
    <table><thead><tr><th>Service</th><th>Pinned Tag</th><th>Pinned Digest</th></tr></thead><tbody>${imgs}</tbody></table>`;

  const rep = ov.test_report || {};
  const recordedReleaseMatches = man.git_sha && rep.git_sha === man.git_sha;
  document.getElementById('evidence-match-note').textContent = recordedReleaseMatches
    ? 'The report Git SHA matches the manifest. Check the environment and verdicts before sign-off.'
    : 'Current release evidence is pending. Any results below are historical until their Git SHA matches a pinned manifest.';
  const rows = (rep.results || [])
    .map((r) => `<tr><td><strong>${esc(r.id)}</strong></td><td><span class="badge ${esc(r.status)}">${esc(r.status)}</span></td><td>${esc(r.expected)}</td><td>${esc(r.observed)}</td></tr>`)
    .join('');
  document.getElementById('evidence-meta').textContent = rep.generated_at_utc ? `Generated ${rep.generated_at_utc} · Git ${rep.git_sha || 'Unrecorded'}` : '';
  document.getElementById('evidence-table-wrap').innerHTML = `
    <table><thead><tr><th>ID</th><th>Verdict</th><th>Expected</th><th>Observed</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function openReconcileModal(caseId, notifId, currentState = 'DELIVERY_UNKNOWN') {
  document.getElementById('rec-case-id').value = caseId;
  document.getElementById('rec-notif-id').value = notifId;
  document.getElementById('rec-evidence-ref').value = '';
  const sel = document.getElementById('rec-resolution');
  const failOpt = sel.querySelector('option[value="FAILED_PRE_SEND"]');
  if (failOpt) failOpt.disabled = currentState !== 'DELIVERY_UNKNOWN';
  sel.value = 'DELIVERED_VERIFIED';
  document.getElementById('reconcile-modal').classList.remove('hidden');
}

function wireEvents() {
  // Login
  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('login-error');
    errEl.classList.add('hidden');
    const r = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: document.getElementById('login-email').value,
        password: document.getElementById('login-password').value
      })
    });
    if (!r.ok) {
      errEl.textContent = r.json.message || 'Sign-in failed';
      errEl.classList.remove('hidden');
      return;
    }
    await checkAuth();
  });

  document.getElementById('logout-btn').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST', body: '{}' });
    await checkAuth();
  });

  // Nav tabs
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll('.tab-view').forEach((t) => t.classList.add('hidden'));
      document.getElementById(`tab-${btn.dataset.tab}`).classList.remove('hidden');
      if (btn.dataset.tab === 'evidence') loadOverview();
    });
  });

  document.querySelectorAll('[data-case-tab]').forEach(button => button.addEventListener('click', () => showCaseTab(button.dataset.caseTab)));
  document.getElementById('case-stage-filter').addEventListener('change', renderCaseList);
  document.getElementById('case-search').addEventListener('input', renderCaseList);
  document.getElementById('refresh-cases-btn').addEventListener('click', () => loadCases(true));
  document.getElementById('refresh-overview-btn').addEventListener('click', loadOverview);

  // Create modal
  const createForm = document.getElementById('create-case-form');
  const toggleCreate = (show) => document.getElementById('create-modal').classList.toggle('hidden', !show);
  document.getElementById('open-create-btn').addEventListener('click', () => toggleCreate(true));
  document.getElementById('close-create-btn').addEventListener('click', () => toggleCreate(false));
  document.getElementById('cancel-create-btn').addEventListener('click', () => toggleCreate(false));

  createForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('create-error');
    errEl.classList.add('hidden');
    const needs = [...createForm.querySelectorAll('input[name="selected_needs"]:checked')].map(input => input.value);
    if (!needs.length) {
      errEl.textContent = 'Select at least one service requested by the customer.';
      errEl.classList.remove('hidden');
      createForm.querySelector('input[name="selected_needs"]').focus();
      return;
    }
    const r = await api('/api/cases', {
      method: 'POST',
      body: JSON.stringify({
        business_name: document.getElementById('create-business').value,
        contact_reference: document.getElementById('create-email').value,
        authorized_contact_flag: document.getElementById('create-consent').checked,
        selected_needs: needs,
        next_action: document.getElementById('create-next-action').value
      })
    });
    if (!r.ok) {
      errEl.textContent = JSON.stringify(r.json);
      errEl.classList.remove('hidden');
      return;
    }
    createForm.reset();
    toggleCreate(false);
    toast(`Created case ${r.json.case_id} (NEW · rev 1)`);
    await selectCase(r.json.case_id);
    await loadCases(false);
  });

  // Reconcile modal
  const toggleRec = (show) => document.getElementById('reconcile-modal').classList.toggle('hidden', !show);
  document.getElementById('close-reconcile-btn').addEventListener('click', () => toggleRec(false));
  document.getElementById('cancel-reconcile-btn').addEventListener('click', () => toggleRec(false));
  document.getElementById('reconcile-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const r = await api('/api/notifications/reconcile', {
      method: 'POST',
      body: JSON.stringify({
        case_id: document.getElementById('rec-case-id').value,
        notification_id: document.getElementById('rec-notif-id').value,
        resolution: document.getElementById('rec-resolution').value,
        evidence_ref: document.getElementById('rec-evidence-ref').value,
        reason: document.getElementById('rec-reason').value
      })
    });
    if (!r.ok) return toast(r.json.message || r.json.status || 'Reconcile failed', true);
    toggleRec(false);
    toast(`Notification updated: ${r.json.delivery_state}`);
    await selectCase(state.selectedCaseId);
  });

  // Case actions
  document.getElementById('btn-send-invite').addEventListener('click', async () => {
    if (!state.selectedCase) return;
    const r = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/invite`, {
      method: 'POST',
      body: JSON.stringify({ expected_revision: state.selectedCase.revision })
    });
    if (!r.ok) return toast(`${r.json.status || r.status}: ${r.json.message || 'Invite failed'}`, true);
    toast(`Invitation SENT (${r.json.notification_id})`);
    await selectCase(state.selectedCaseId);
  });

  document.getElementById('btn-run-reminder').addEventListener('click', async () => {
    if (!state.selectedCase) return;
    const r = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/reminders/run`, {
      method: 'POST',
      body: JSON.stringify({})
    });
    const resItem = r.json.results?.[0];
    toast(`Reminder outcome: ${resItem?.status || r.status}`);
    await selectCase(state.selectedCaseId);
  });

  document.getElementById('btn-suspend-resume').addEventListener('click', async () => {
    if (!state.selectedCase) return;
    const action = state.selectedCase.state === 'SUSPENDED' ? 'RESUME' : 'SUSPEND';
    const r = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/control`, {
      method: 'POST',
      body: JSON.stringify({ expected_revision: state.selectedCase.revision, action })
    });
    if (!r.ok) return toast(r.json.status || 'Control action failed', true);
    toast(`Case ${r.json.state} (rev ${r.json.revision})`);
    await selectCase(state.selectedCaseId);
  });

  // Correction modal
  const toggleCorr = (show) => document.getElementById('correction-modal').classList.toggle('hidden', !show);
  document.getElementById('close-correction-btn').addEventListener('click', () => toggleCorr(false));
  document.getElementById('cancel-correction-btn').addEventListener('click', () => toggleCorr(false));
  document.getElementById('correction-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.selectedCase) return;
    const body = {
      expected_revision: state.selectedCase.revision,
      is_correction: true,
      earlier_record_id: document.getElementById('corr-earlier-id').value,
      reason: document.getElementById('corr-reason').value.trim()
    };
    const nextAct = document.getElementById('corr-next-action').value.trim();
    if (nextAct) body.next_action = nextAct;
    const r = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/update`, {
      method: 'POST',
      body: JSON.stringify(body)
    });
    if (!r.ok) return toast(r.json.status || 'Correction failed', true);
    toggleCorr(false);
    toast(`Correction appended (rev ${r.json.revision})`);
    await selectCase(state.selectedCaseId);
  });

  document.getElementById('btn-cancel-case').addEventListener('click', async () => {
    if (!state.selectedCase) return;
    if (!window.confirm(`Permanently cancel case "${state.selectedCase.business_name}"? Cancelled cases cannot be resumed.`)) return;
    const r = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/control`, {
      method: 'POST',
      body: JSON.stringify({ expected_revision: state.selectedCase.revision, action: 'CANCEL' })
    });
    if (!r.ok) return toast(r.json.status || 'Cancel failed', true);
    toast(`Case CANCELLED (rev ${r.json.revision})`);
    await selectCase(state.selectedCaseId);
  });

  document.getElementById('btn-toggle-optout').addEventListener('click', async () => {
    if (!state.selectedCase) return;
    const nextFlag = !state.selectedCase.opt_out_flag;
    const r = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/update`, {
      method: 'POST',
      body: JSON.stringify({ expected_revision: state.selectedCase.revision, opt_out_flag: nextFlag })
    });
    if (!r.ok) return toast(r.json.status || 'Opt-out update failed', true);
    toast(`opt_out_flag set to ${nextFlag}`);
    await selectCase(state.selectedCaseId);
  });

  document.getElementById('checklist-grid').addEventListener('input', renderChecklistActions);
  document.getElementById('update-target-state').addEventListener('change', e => {
    const followUp = e.target.value === 'AWAITING_CUSTOMER';
    document.getElementById('due-field').hidden = !followUp;
    if (followUp) {
      const step = document.getElementById('update-pending-step');
      if (!step.value || ['invitation', 'staff_review', 'handoff'].includes(step.value)) step.value = 'acknowledgements';
      document.getElementById('update-next-action').value = 'Collect outstanding customer details';
    }
    document.getElementById('btn-save-checklist').textContent = {
      AWAITING_CUSTOMER: 'Save follow-up',
      IN_PROGRESS: 'Save customer reply'
    }[e.target.value] || 'Save checklist';
    renderChecklistActions();
  });
  const saveButton = document.getElementById('btn-save-checklist');
  const sendReviewButton = document.getElementById('btn-send-review');
  let updatingChecklist = false;
  async function saveChecklist(sendToReview = false) {
    const current = state.selectedCase;
    if (!current || updatingChecklist || saveButton.disabled) return;
    const patch = readChecklistDraft();
    const ts = sendToReview ? 'AWAITING_SAFI' : document.getElementById('update-target-state').value;
    if (sendToReview && !checklistReviewStatus(current, patch).ready) {
      return toast('Add the customer acknowledgements and their evidence before sending to SAFI review.', true);
    }
    const body = {
      expected_revision: current.revision,
      target_state: ts || undefined,
      pending_step: sendToReview ? 'staff_review' : document.getElementById('update-pending-step').value,
      next_action: sendToReview ? REVIEW_NEXT_ACTION : document.getElementById('update-next-action').value.trim() || undefined,
      checklist_patch: patch
    };
    const newEvidence = Object.entries(patch).some(([key,item]) => {
      const old = current.checklist?.[key] || {};
      return Object.entries(item).some(([field,value]) => value !== old[field] && Boolean(value));
    });
    if (current.state === 'AWAITING_CUSTOMER' && ts === 'IN_PROGRESS' && !newEvidence && missingCustomerDetails(current.checklist).length)
      return toast('Record the customer response in the checklist before starting staff work.', true);
    if (body.target_state === 'AWAITING_CUSTOMER') {
      if (!receiptVerified(current)) return toast('Verify invitation receipt before scheduling a follow-up.', true);
      if (!missingCustomerDetails(patch).length) return toast('All customer details are recorded. Use Save and send to SAFI review.', true);
      if (!followUpQuestions()) return toast('Refresh the workspace to load the approved follow-up questions.', true);
      const due = new Date(document.getElementById('followup-due').value);
      if (!(due.getTime() > Date.now())) return toast('Choose a future follow-up date and time.', true);
      body.due_at = due.toISOString();
      if (!body.next_action || body.pending_step === 'invitation') return toast('Choose an outstanding checklist step and describe what is needed.', true);
    }
    if (current.state === 'INVITED' && ['IN_PROGRESS', 'AWAITING_CUSTOMER'].includes(body.target_state)) {
      const hasNewAcknowledgement = Object.entries(patch).some(([key, item]) => {
        const label = CHECKLIST_LABELS[key];
        const wasAcknowledged = Boolean(current.checklist?.[key]?.acknowledged);
        return label.boolKey === 'acknowledged' && item.acknowledged && !wasAcknowledged && String(item.evidence_ref || '').trim();
      });
      const stepAdvanced = body.pending_step !== current.pending_step
        || (body.next_action && body.next_action !== current.next_action);
      if (!hasNewAcknowledgement && !stepAdvanced && !body.due_at) {
        return toast('Record a customer acknowledgement with its evidence, or move the pending step / next action forward before starting work.', true);
      }
    }
    updatingChecklist = true;
    saveButton.disabled = true;
    sendReviewButton.disabled = true;
    try {
      const r = await api(`/api/cases/${encodeURIComponent(current.case_id)}/update`, {
        method: 'POST',
        body: JSON.stringify(body)
      });
      if (!r.ok) return toast(`${r.json.status || r.status}`, true);
      toast(ts === 'AWAITING_CUSTOMER' ? 'Follow-up scheduled' : `Checklist saved · ${displayLabel(r.json.state)}`);
      if (state.selectedCaseId === current.case_id) await selectCase(current.case_id);
    } finally {
      updatingChecklist = false;
      if (state.selectedCase === current) saveButton.disabled = false;
      renderChecklistActions();
    }
  }
  saveButton.addEventListener('click', () => saveChecklist());
  sendReviewButton.addEventListener('click', () => saveChecklist(true));

  document.getElementById('btn-approve-handoff').addEventListener('click', async () => {
    if (state.selectedCase?.state !== 'AWAITING_SAFI' || !allChecklistReady(state.selectedCase)) {
      return toast('Handoff requires SAFI review and all five verified checklist items.', true);
    }
    const r = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/handoff`, {
      method: 'POST',
      body: JSON.stringify({ expected_revision: state.selectedCase.revision })
    });
    if (!r.ok) return toast(`${r.json.status || r.status}: complete all checklist gates & state first`, true);
    toast(`Approved ${r.json.state} (rev ${r.json.revision})`);
    await selectCase(state.selectedCaseId);
  });

  // AI Assistant
  document.getElementById('btn-wf04-proposal').addEventListener('click', runWf04Proposal);
  document.querySelectorAll('.chip-btn').forEach((chip) => {
    chip.addEventListener('click', () => sendChatPrompt(chip.dataset.prompt));
  });
  document.getElementById('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('chat-input');
    const txt = input.value.trim();
    input.value = '';
    sendChatPrompt(txt);
  });

  // Guards tab probes
  document.querySelectorAll('[data-guard]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const g = btn.dataset.guard;
      const outEl = document.getElementById(`guard-out-${g}`);
      outEl.textContent = 'Running...';
      if (g === 'unauth') {
        const r = await api('/api/guards/unauth-probe', { method: 'POST', body: JSON.stringify({ case_id: state.selectedCaseId }) });
        outEl.textContent = JSON.stringify(r.json, null, 2);
      } else if (g === 'dbdelete') {
        const r = await api('/api/guards/db-delete-probe', { method: 'POST', body: JSON.stringify({ case_id: state.selectedCaseId }) });
        outEl.textContent = JSON.stringify(r.json, null, 2);
      } else if (g === 'stale') {
        if (!state.selectedCaseId) { outEl.textContent = 'Select a case first.'; return; }
        const r = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/update`, {
          method: 'POST',
          body: JSON.stringify({ expected_revision: 0, next_action: 'Should fail stale revision' })
        });
        outEl.textContent = `HTTP ${r.status}\n${JSON.stringify(r.json, null, 2)}`;
      } else if (g === 'allowlist') {
        const c = await api('/api/cases', {
          method: 'POST',
          body: JSON.stringify({
            business_name: 'Unapproved Guard Probe',
            contact_reference: 'blocked-demo@outside.invalid',
            authorized_contact_flag: true,
            selected_needs: ['safi-office-base']
          })
        });
        const inv = await api(`/api/cases/${encodeURIComponent(c.json.case_id)}/invite`, {
          method: 'POST',
          body: JSON.stringify({ expected_revision: 1 })
        });
        outEl.textContent = `HTTP ${inv.status}\n${JSON.stringify(inv.json, null, 2)}`;
        await loadCases(true);
      } else if (g === 'statemachine') {
        const c = await api('/api/cases', {
          method: 'POST',
          body: JSON.stringify({
            business_name: 'State Guard Probe',
            contact_reference: (state.overview?.config?.allowed_test_recipients || ['test@example.com'])[0],
            authorized_contact_flag: true,
            selected_needs: ['safi-office-base']
          })
        });
        const jump = await api(`/api/cases/${encodeURIComponent(c.json.case_id)}/update`, {
          method: 'POST',
          body: JSON.stringify({ expected_revision: 1, target_state: 'READY_FOR_TECHNICAL_HANDOFF' })
        });
        outEl.textContent = `HTTP ${jump.status}\n${JSON.stringify(jump.json, null, 2)}`;
        await loadCases(true);
      } else if (g === 'handoff') {
        const current = state.selectedCase;
        if (!current || allChecklistReady(current) || ['CANCELLED', 'READY_FOR_TECHNICAL_HANDOFF'].includes(current.state)) {
          outEl.textContent = 'Select a pending QA case with an incomplete checklist in Workspace, then try again.';
          return;
        }
        const r = await api(`/api/cases/${encodeURIComponent(current.case_id)}/handoff`, {
          method: 'POST',
          body: JSON.stringify({ expected_revision: current.revision })
        });
        outEl.textContent = `Target: ${current.case_id}\nHTTP ${r.status}\n${JSON.stringify(r.json, null, 2)}`;
      } else if (g === 'duplicate') {
        const dupKey = `dup-probe-${Date.now()}`;
        const payload = {
          business_name: 'Duplicate Guard Probe',
          contact_reference: (state.overview?.config?.allowed_test_recipients || ['test@example.com'])[0],
          authorized_contact_flag: true,
          selected_needs: ['safi-office-base'],
          idempotency_key: dupKey
        };
        const first = await api('/api/cases', { method: 'POST', body: JSON.stringify(payload) });
        const second = await api('/api/cases', { method: 'POST', body: JSON.stringify({ ...payload, case_id: `local-case-dup-${Date.now()}` }) });
        outEl.textContent = `1st Call: HTTP ${first.status} (${first.json.case_id})\n2nd Replay (same idempotency_key): HTTP ${second.status}\n${JSON.stringify(second.json, null, 2)}`;
        await loadCases(true);
      }
    });
  });
}

document.addEventListener('DOMContentLoaded', () => {
  wireEvents();
  checkAuth();
  setInterval(() => { if (state.selectedCase) renderReminderStatus(state.selectedCase); }, 10000);
});
