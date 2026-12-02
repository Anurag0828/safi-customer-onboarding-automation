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
  if (changedStage) document.querySelector('.detail-panel').scrollTop = 0;
}

function renderCaseList() {
  const filter = (document.getElementById('case-search').value || '').toLowerCase().trim();
  const wrap = document.getElementById('case-list');
  const filtered = state.cases.filter((c) => {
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
      <div class="case-item ${c.case_id === state.selectedCaseId ? 'active' : ''}" data-case-id="${esc(c.case_id)}">
        <div class="case-item-top">
          <span class="case-item-name">${esc(c.business_name)}</span>
          <span class="badge ${esc(c.state)}">${esc(c.state)}</span>
        </div>
        <div class="case-item-sub">
          <span><code>${esc(c.case_id.slice(0, 22))}</code></span>
          <span>rev ${esc(c.revision)}</span>
        </div>
      </div>`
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
  stPill.textContent = c.state;
  stPill.className = `badge ${c.state}`;
  document.getElementById('detail-rev-pill').textContent = `revision ${c.revision}`;
  document.getElementById('detail-optout-pill').classList.toggle('hidden', !c.opt_out_flag);
  document.getElementById('detail-case-id').textContent = c.case_id;
  document.getElementById('detail-contact').textContent = c.contact_reference;
  document.getElementById('detail-pending-step').textContent = c.pending_step || '-';
  document.getElementById('detail-next-action').textContent = c.next_action || '-';

  // Lifecycle stepper
  const stages = ['NEW', 'INVITED', 'IN_PROGRESS', 'AWAITING_CUSTOMER', 'AWAITING_SAFI', 'READY_FOR_TECHNICAL_HANDOFF'];
  const displayState = c.state === 'SUSPENDED' ? c.suspended_from_state : c.state;
  const visited = new Set((c.evidence || []).flatMap(e => [e.details?.from_state, e.details?.to_state]));
  visited.add('NEW');
  const labels = ['Intake', 'Invited', 'In progress', 'Customer reply', 'Staff review', 'Handoff'];
  updateCaseBrief(c);
  document.getElementById('lifecycle-stepper').innerHTML = stages
    .map((st, idx) => {
      let cls = 'step-box';
      if (displayState === st) cls += ' current';
      else if (visited.has(st)) cls += ' done';
      return `<div class="${cls}">${labels[idx]}</div>`;
    })
    .join('');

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
  document.getElementById('update-target-state').value = '__AUTO__';
  document.getElementById('followup-due').value = '';
  document.getElementById('due-field').hidden = true;
  document.getElementById('update-pending-step').disabled = locked;
  document.getElementById('update-next-action').disabled = locked;
  document.getElementById('update-target-state').disabled = locked;

  // Notifications list
  const notifs = c.notifications || [];
  const notifWrap = document.getElementById('notifications-list');
  if (notifs.length === 0) {
    notifWrap.innerHTML = '<div class="muted small">No emails sent yet. Click <strong>Send Invitation (WF02)</strong> when ready.</div>';
  } else {
    notifWrap.innerHTML = notifs
      .map(
        (n) => `
      <div class="notif-row">
        <div>
          <strong>${esc(n.purpose)}</strong> · step <code>${esc(n.pending_step)}</code>
          <span class="badge ${esc(n.delivery_state)}">${esc(n.delivery_state)}</span>
          <div class="muted small">Key: <code>${esc(n.notification_key)}</code> ${n.evidence_reference ? `· Ref: <code>${esc(n.evidence_reference)}</code>` : ''}</div>
        </div>
        ${
          n.delivery_state === 'SENT' || n.delivery_state === 'DELIVERY_UNKNOWN'
            ? `<button class="btn small secondary rec-open-btn" data-notif="${esc(n.notification_id)}" data-state="${esc(n.delivery_state)}">${
                n.delivery_state === 'DELIVERY_UNKNOWN' ? 'Reconcile Timeout' : 'Verify Mailbox Receipt'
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
        <div class="chk-flags">
          <strong>${esc(meta.label)}</strong>
          <label><input type="checkbox" class="chk-bool" ${boolVal ? 'checked' : ''} ${locked ? 'disabled' : ''} /> ${esc(meta.boolKey === 'defined' ? 'Defined' : 'Customer Acknowledged')}</label>
          <label><input type="checkbox" class="chk-ver" ${verVal ? 'checked' : ''} ${locked ? 'disabled' : ''} /> Staff Verified</label>
        </div>
        <div class="chk-ref">
          <input type="text" class="chk-ref-input" placeholder="${esc(meta.refKey)} (required before handoff)" value="${esc(refVal)}" ${locked ? 'disabled' : ''} />
        </div>
      </div>`;
    })
    .join('');

  // Evidence list
  const evList = [...(c.evidence || [])].reverse();
  const evWrap = document.getElementById('evidence-list');
  evWrap.innerHTML = evList
    .map(
      (ev) => `
    <div class="ev-row ${esc(ev.result)}">
      <div>
        <strong>${esc(ev.operation)}</strong> · <span class="badge ${esc(ev.result)}">${esc(ev.result)}</span>
        · rev ${esc(ev.revision)} · by <code>${esc(ev.actor)}</code>
        <div class="muted small">${esc(ev.created_at)} · record <code>${esc(ev.record_id)}</code>${ev.earlier_record_id ? ` · corrects <code>${esc(ev.earlier_record_id)}</code>` : ''}</div>
      </div>
      ${!locked ? `<button class="btn ghost xs corr-open-btn" data-rec="${esc(ev.record_id)}">Record Correction</button>` : ''}
    </div>`
    )
    .join('');
  evWrap.querySelectorAll('.corr-open-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('corr-earlier-id').value = btn.dataset.rec;
      document.getElementById('corr-reason').value = '';
      document.getElementById('corr-next-action').value = '';
      document.getElementById('correction-modal').classList.remove('hidden');
    });
  });
}

function allChecklistReady(c) {
  if (!c || !c.checklist) return false;
  const gates = ['owner_funded_aws', 'billing_budget', 'delegated_iam', 'service_needs'];
  const gatesOk = gates.every((k) => {
    const v = c.checklist[k] || {};
    return Boolean(v.acknowledged) && Boolean(v.verified_by_staff) && Boolean(String(v.evidence_ref || '').trim());
  });
  const nta = c.checklist.next_technical_action || {};
  return gatesOk && Boolean(nta.defined) && Boolean(nta.verified_by_staff) && Boolean(String(nta.summary || '').trim());
}

function receiptVerified(c) {
  return (c.notifications || []).some(n => n.purpose === 'INVITATION' && n.delivery_state === 'DELIVERED_VERIFIED' && n.evidence_reference?.trim());
}

function updateCaseBrief(c) {
  const target = document.getElementById('update-target-state');
  const receipt = receiptVerified(c);
  const invite = (c.notifications || []).find(n => n.purpose === 'INVITATION' && ['SENT','DELIVERY_UNKNOWN'].includes(n.delivery_state));
  const edit = value => {
    target.value = value;
    target.dispatchEvent(new Event('change'));
    document.getElementById('update-next-action').focus();
  };
  const guidance = {
    NEW: ['Invite the customer', 'Review the contact and send the onboarding invitation.'],
    INVITED: receipt
      ? ['Set a customer follow-up', 'Choose the outstanding step and when the customer should hear from you.', 'Set follow-up', () => edit('AWAITING_CUSTOMER')]
      : ['Verify invitation receipt', 'Confirm delivery in the recipient mailbox and record a reference before scheduling follow-ups.', invite && 'Record receipt', () => openReconcileModal(c.case_id, invite.notification_id, invite.delivery_state)],
    AWAITING_CUSTOMER: ['Waiting for customer information', 'When a reply arrives, record the acknowledgement and evidence below.', 'Record reply', () => edit('IN_PROGRESS')],
    IN_PROGRESS: ['Review the customer response', 'Save the evidence received. Request missing information or submit the case for internal review.', 'Prepare SAFI review', () => edit('AWAITING_SAFI')],
    AWAITING_SAFI: ['SAFI staff review', 'Verify the five checklist items, then approve the technical handoff.'],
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
}

function renderReminderStatus(c) {
  const reason = reminderEligibilityReason(c);
  const button = document.getElementById('btn-run-reminder');
  button.disabled = Boolean(reason);
  button.title = reason || 'Run the due reminder for this eligible case.';
  const badge = document.getElementById('detail-reminder-status');
  badge.textContent = reason ? `Reminders · ${reason}` : 'Reminder is due';
  badge.className = `badge ${reason ? 'neutral' : 'INVITED'}`;
}

function reminderEligibilityReason(c) {
  if (c.state === 'INVITED' && !receiptVerified(c)) return 'invitation receipt needs verification';
  if (c.state !== 'AWAITING_CUSTOMER') return 'only scheduled while awaiting the customer';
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
  appendChatMessage('user', `Run WF04 structured AI guidance for ${state.selectedCase.case_id}`);
  const r = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/ai-guidance`, {
    method: 'POST',
    body: JSON.stringify({})
  });
  if (!r.ok) {
    return appendChatMessage('assistant', `WF04 failed cleanly (${r.status}): ${r.json.reason || r.json.message || 'error'}`, 'state_changed: false');
  }
  const g = r.json.guidance || {};
  const msg = `Proposed Step: ${g.proposed_next_step}\n\n${g.explanation}\n\nChecklist Keys: ${(g.suggested_checklist_keys || []).join(', ') || 'none'}`;
  const meta = `WF04 Schema-Validated · state_changed: ${r.json.state_changed} · verified revision stayed ${r.json.verified_case_revision}`;
  appendChatMessage('assistant', msg, meta, {
    label: `Confirm & Set next_action = "${g.proposed_next_step}"`,
    onClick: async (btn) => {
      if (!state.selectedCase) return;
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
  appendChatMessage('user', text);
  state.chatHistory.push({ role: 'user', content: text });
  const r = await api('/api/assistant/chat', {
    method: 'POST',
    body: JSON.stringify({
      case_id: state.selectedCaseId,
      message: text,
      history: state.chatHistory
    })
  });
  if (!r.ok) {
    return appendChatMessage('assistant', r.json.message || `Assistant error (${r.status})`);
  }
  state.chatHistory.push({ role: 'assistant', content: r.json.reply });
  const type = r.json.recommended_action_type;
  const label = r.json.recommended_action_label;
  let btnCfg = null;
  if (type === 'SEND_INVITE' && state.selectedCase?.state === 'NEW') {
    btnCfg = {
      label: label || 'Send Invitation (WF02)',
      onClick: async (btn) => {
        document.getElementById('btn-send-invite').click();
        disablePreviousChatActions(btn, '✓ Invitation Triggered');
      }
    };
  } else if (type === 'WF04_GUIDANCE' && state.selectedCase) {
    btnCfg = {
      label: label || 'Run WF04 Proposal',
      onClick: async (btn) => {
        disablePreviousChatActions(btn, '✓ Proposal Requested');
        await runWf04Proposal();
      }
    };
  } else if (type === 'MARK_IN_PROGRESS' && state.selectedCase?.state === 'INVITED') {
    btnCfg = {
      label: 'Record progress before starting work',
      onClick: () => {
        document.getElementById('update-target-state').value = '__AUTO__';
        document.getElementById('checklist-grid').scrollIntoView({ behavior: 'smooth', block: 'center' });
        toast('Record an acknowledgement with evidence or advance the pending step, then save progress.');
      }
    };
  } else if ((type === 'ADVANCE_AWAITING_SAFI' || type === 'MARK_IN_PROGRESS') && state.selectedCase) {
    const target = type === 'ADVANCE_AWAITING_SAFI' ? 'AWAITING_SAFI' : 'IN_PROGRESS';
    btnCfg = {
      label: label || `Advance State to ${target}`,
      onClick: async (btn) => {
        const upd = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/update`, {
          method: 'POST',
          body: JSON.stringify({ expected_revision: state.selectedCase.revision, target_state: target })
        });
        if (!upd.ok) return toast(upd.json.status || 'State advance failed', true);
        disablePreviousChatActions(btn, `✓ Moved to ${upd.json.state}`);
        toast(`Advanced to ${upd.json.state} (rev ${upd.json.revision})`);
        await selectCase(state.selectedCaseId);
        const ready = allChecklistReady(state.selectedCase);
        appendChatMessage(
          'assistant',
          ready
            ? `Case moved to ${upd.json.state} (rev ${upd.json.revision}). All 5 checklist gates are verified—ready to approve technical handoff.`
            : `Case moved to ${upd.json.state} (rev ${upd.json.revision}). Complete and verify any remaining checklist gates before handoff.`,
          `Live update confirmed · state: ${upd.json.state} · rev: ${upd.json.revision}`,
          ready
            ? {
                label: 'Approve Technical Handoff (WF07)',
                onClick: async (hBtn) => {
                  const hRes = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/handoff`, {
                    method: 'POST',
                    body: JSON.stringify({ expected_revision: state.selectedCase.revision })
                  });
                  if (!hRes.ok) return toast(hRes.json.status || 'Handoff failed', true);
                  disablePreviousChatActions(hBtn, '✓ Technical Handoff Approved');
                  toast(`Approved ${hRes.json.state} (rev ${hRes.json.revision})`);
                  await selectCase(state.selectedCaseId);
                  appendChatMessage(
                    'assistant',
                    'Technical handoff approved (READY_FOR_TECHNICAL_HANDOFF). Reminders are stopped and the SAFI technical team coordinates the next stage.',
                    `Live update confirmed · rev ${hRes.json.revision}`
                  );
                }
              }
            : null
        );
      }
    };
  } else if (type === 'APPROVE_HANDOFF' && state.selectedCase?.state === 'AWAITING_SAFI' && allChecklistReady(state.selectedCase)) {
    btnCfg = {
      label: label || 'Approve Technical Handoff (WF07)',
      onClick: async (btn) => {
        const hRes = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/handoff`, {
          method: 'POST',
          body: JSON.stringify({ expected_revision: state.selectedCase.revision })
        });
        if (!hRes.ok) return toast(`${hRes.json.status || hRes.status}: complete all checklist gates & state first`, true);
        disablePreviousChatActions(btn, '✓ Technical Handoff Approved');
        toast(`Approved ${hRes.json.state} (rev ${hRes.json.revision})`);
        await selectCase(state.selectedCaseId);
        appendChatMessage(
          'assistant',
          'Technical handoff approved (READY_FOR_TECHNICAL_HANDOFF). Reminders are stopped and the SAFI technical team coordinates the next stage.',
          `Live update confirmed · rev ${hRes.json.revision}`
        );
      }
    };
  } else if (type === 'RUN_REMINDER' && state.selectedCase && !reminderEligibilityReason(state.selectedCase)) {
    btnCfg = {
      label: label || 'Run Reminder Check (WF05)',
      onClick: async (btn) => {
        disablePreviousChatActions(btn, '✓ Reminder Checked');
        document.getElementById('btn-run-reminder').click();
      }
    };
  }
  appendChatMessage(
    'assistant',
    r.json.reply,
    `Model: ${r.json.model} · state_changed: false · PII stripped`,
    btnCfg
  );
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
      <strong>Release:</strong> <code>${esc(man.git_tag || man.release_version)}</code> · <strong>Git SHA:</strong> <code>${esc(man.git_sha)}</code> · <strong>Template SHA-256:</strong> <code>${esc(man.template?.digest_sha256)}</code>
    </div>
    <table><thead><tr><th>Service</th><th>Pinned Tag</th><th>Pinned Digest</th></tr></thead><tbody>${imgs}</tbody></table>`;

  const rep = ov.test_report || {};
  const rows = (rep.results || [])
    .map((r) => `<tr><td><strong>${esc(r.id)}</strong></td><td><span class="badge ${esc(r.status)}">${esc(r.status)}</span></td><td>${esc(r.expected)}</td><td>${esc(r.observed)}</td></tr>`)
    .join('');
  document.getElementById('evidence-meta').textContent = rep.generated_at_utc ? `Generated ${rep.generated_at_utc} · Git ${rep.git_sha}` : '';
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

  document.getElementById('case-search').addEventListener('input', renderCaseList);
  document.getElementById('refresh-cases-btn').addEventListener('click', () => loadCases(true));
  document.getElementById('refresh-overview-btn').addEventListener('click', loadOverview);

  // Create modal
  const toggleCreate = (show) => document.getElementById('create-modal').classList.toggle('hidden', !show);
  document.getElementById('open-create-btn').addEventListener('click', () => toggleCreate(true));
  document.getElementById('close-create-btn').addEventListener('click', () => toggleCreate(false));
  document.getElementById('cancel-create-btn').addEventListener('click', () => toggleCreate(false));

  document.getElementById('create-case-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('create-error');
    errEl.classList.add('hidden');
    const r = await api('/api/cases', {
      method: 'POST',
      body: JSON.stringify({
        business_name: document.getElementById('create-business').value,
        contact_reference: document.getElementById('create-email').value,
        authorized_contact_flag: document.getElementById('create-consent').checked,
        selected_needs: Array.from(document.getElementById('create-needs').selectedOptions).map((option) => option.value),
        next_action: document.getElementById('create-next-action').value
      })
    });
    if (!r.ok) {
      errEl.textContent = JSON.stringify(r.json);
      errEl.classList.remove('hidden');
      return;
    }
    toggleCreate(false);
    toast(`Created case ${r.json.case_id} (NEW · rev 1)`);
    state.selectedCaseId = r.json.case_id;
    await loadCases(true);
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

  document.getElementById('update-target-state').addEventListener('change', e => {
    document.getElementById('due-field').hidden = e.target.value !== 'AWAITING_CUSTOMER';
  });
  document.getElementById('btn-save-checklist').addEventListener('click', async () => {
    if (!state.selectedCase) return;
    const patch = {};
    document.querySelectorAll('#checklist-grid .chk-row').forEach((row) => {
      const key = row.dataset.key;
      const meta = CHECKLIST_LABELS[key];
      const boolVal = row.querySelector('.chk-bool').checked;
      const verVal = row.querySelector('.chk-ver').checked;
      const refVal = row.querySelector('.chk-ref-input').value.trim();
      patch[key] = { [meta.boolKey]: boolVal, verified_by_staff: verVal };
      if (refVal) patch[key][meta.refKey] = refVal;
    });
    const body = {
      expected_revision: state.selectedCase.revision,
      pending_step: document.getElementById('update-pending-step').value,
      next_action: document.getElementById('update-next-action').value.trim() || undefined,
      checklist_patch: patch
    };
    const ts = document.getElementById('update-target-state').value;
    const newEvidence = Object.entries(patch).some(([key,item]) => {
      const old = state.selectedCase.checklist?.[key] || {};
      return Object.entries(item).some(([field,value]) => value !== old[field] && Boolean(value));
    });
    if (state.selectedCase.state === 'AWAITING_CUSTOMER' && (ts === '__AUTO__' || ts === 'IN_PROGRESS') && !newEvidence)
      return toast('Record the customer response in the checklist before starting staff work.', true);
    if (ts === '__AUTO__') {
      if (['INVITED', 'AWAITING_CUSTOMER'].includes(state.selectedCase.state)) {
        body.target_state = 'IN_PROGRESS';
      }
    } else if (ts) {
      body.target_state = ts;
    }
    if (body.target_state === 'AWAITING_CUSTOMER') {
      if (!receiptVerified(state.selectedCase)) return toast('Verify invitation receipt before scheduling a follow-up.', true);
      const due = new Date(document.getElementById('followup-due').value);
      if (!(due.getTime() > Date.now())) return toast('Choose a future follow-up date and time.', true);
      body.due_at = due.toISOString();
      if (!body.next_action || body.pending_step === 'invitation') return toast('Choose an outstanding checklist step and describe what is needed.', true);
    }
    if (state.selectedCase.state === 'INVITED' && ['IN_PROGRESS', 'AWAITING_CUSTOMER', 'AWAITING_SAFI'].includes(body.target_state)) {
      const hasNewAcknowledgement = Object.entries(patch).some(([key, item]) => {
        const label = CHECKLIST_LABELS[key];
        const wasAcknowledged = Boolean(state.selectedCase.checklist?.[key]?.acknowledged);
        return label.boolKey === 'acknowledged' && item.acknowledged && !wasAcknowledged && String(item.evidence_ref || '').trim();
      });
      const stepAdvanced = body.pending_step !== state.selectedCase.pending_step
        || (body.next_action && body.next_action !== state.selectedCase.next_action);
      if (!hasNewAcknowledgement && !stepAdvanced && !body.due_at) {
        return toast('Record a customer acknowledgement with its evidence, or move the pending step / next action forward before starting work.', true);
      }
    }
    const r = await api(`/api/cases/${encodeURIComponent(state.selectedCaseId)}/update`, {
      method: 'POST',
      body: JSON.stringify(body)
    });
    if (!r.ok) return toast(`${r.json.status || r.status}`, true);
    toast(`Saved (${r.json.state} · rev ${r.json.revision})`);
    await selectCase(state.selectedCaseId);
  });

  document.getElementById('btn-approve-handoff').addEventListener('click', async () => {
    if (!state.selectedCase) return;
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
        let targetId = null;
        let targetRev = null;
        const selectedForReview = state.selectedCase?.state === 'AWAITING_SAFI' && !allChecklistReady(state.selectedCase);
        if (selectedForReview) {
          targetId = state.selectedCase.case_id;
          targetRev = state.selectedCase.revision;
        }
        if (!targetId) {
          const reviewCase = state.cases.find((c) => c.state === 'AWAITING_SAFI' && c.case_id !== state.selectedCaseId);
          if (reviewCase) {
            const stRes = await api(`/api/cases/${encodeURIComponent(reviewCase.case_id)}`);
            if (stRes.ok && stRes.json.case && !allChecklistReady(stRes.json.case)) {
              targetId = stRes.json.case.case_id;
              targetRev = stRes.json.case.revision;
            }
          }
        }
        if (!targetId) {
          const c = await api('/api/cases', {
            method: 'POST',
            body: JSON.stringify({
              business_name: 'Incomplete Handoff Probe',
              contact_reference: (state.overview?.config?.allowed_test_recipients || ['test@example.com'])[0],
              authorized_contact_flag: true,
              selected_needs: ['safi-office-base']
            })
          });
          if (!c.ok) { outEl.textContent = JSON.stringify(c.json, null, 2); return; }
          const inv = await api(`/api/cases/${encodeURIComponent(c.json.case_id)}/invite`, {
            method: 'POST',
            body: JSON.stringify({ expected_revision: 1 })
          });
          if (!inv.ok) { outEl.textContent = JSON.stringify(inv.json, null, 2); return; }
          const mv = await api(`/api/cases/${encodeURIComponent(c.json.case_id)}/update`, {
            method: 'POST',
            body: JSON.stringify({
              expected_revision: inv.json.revision || 2,
              target_state: 'IN_PROGRESS',
              pending_step: 'aws_readiness',
              next_action: 'Record the first customer progress update'
            })
          });
          if (!mv.ok) { outEl.textContent = JSON.stringify(mv.json, null, 2); return; }
          const review = await api(`/api/cases/${encodeURIComponent(c.json.case_id)}/update`, {
            method: 'POST',
            body: JSON.stringify({ expected_revision: mv.json.revision, target_state: 'AWAITING_SAFI' })
          });
          if (!review.ok) { outEl.textContent = JSON.stringify(review.json, null, 2); return; }
          targetId = c.json.case_id;
          targetRev = review.json.revision;
          await loadCases(true);
        }
        const r = await api(`/api/cases/${encodeURIComponent(targetId)}/handoff`, {
          method: 'POST',
          body: JSON.stringify({ expected_revision: targetRev })
        });
        outEl.textContent = `Target: ${targetId}\nHTTP ${r.status}\n${JSON.stringify(r.json, null, 2)}`;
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
