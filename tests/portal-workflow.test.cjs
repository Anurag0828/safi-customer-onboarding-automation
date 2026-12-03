const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const client = readFileSync(join(__dirname, '../portal/public/app.js'), 'utf8');
const html = readFileSync(join(__dirname, '../portal/public/index.html'), 'utf8');
const server = readFileSync(join(__dirname, '../portal/server.js'), 'utf8');
const customerKeys = ['owner_funded_aws', 'billing_budget', 'delegated_iam', 'service_needs'];
const services = ['safi-office-base', 'aws-account-setup', 'billing-budget-alerts', 'delegated-iam-access', 'transactional-email-guidance'];
const draft = Object.fromEntries(customerKeys.map(key =>
  [key, { acknowledged: true, verified_by_staff: true, evidence_ref: 'QA mailbox reference' }]));
draft.next_technical_action = { defined: true, verified_by_staff: true, summary: 'QA technical action' };

function makeHarness() {
  const elements = new Map();
  const requests = [];
  const notices = [];
  const selected = [];
  const globals = {
    requests, notices, selected,
    captureRequest: (route, body) => requests.push({ route, body: JSON.parse(body) })
  };
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      value: '', checked: false, hidden: false, disabled: false, listeners: {},
      classList: { add() {}, remove() {}, toggle() {} }, focus() { this.focused = true; },
      addEventListener(event, fn) { this.listeners[event] = fn; },
      querySelectorAll() { return this.items || []; },
      querySelector() { return element(id + '/child'); },
      reset() { this.wasReset = true; }
    });
    return elements.get(id);
  }
  globals.document = { getElementById: element, addEventListener() {}, querySelectorAll: () => [], querySelector: element };
  const env = vm.createContext(globals);
  vm.runInContext(client + `
    globalThis.state = state;
    readChecklistDraft = () => globalThis.draft;
    toast = (message, error) => notices.push({ message, error });
    api = async (route, opts) => {
      captureRequest(route, opts.body);
      return { ok: true, json: { case_id: 'local-case-new', state: requests.at(-1).body.target_state } };
    };
    selectCase = async id => selected.push(id);
    loadCases = async () => {};
    wireEvents();
    globalThis.renderActions = renderChecklistActions;
  `, env);
  element('update-pending-step').value = 'aws_readiness';
  const click = id => element(id).listeners.click();
  return { env, element, click, requests, notices, selected };
}

for (const source of ['INVITED', 'AWAITING_CUSTOMER', 'IN_PROGRESS']) {
  test(`customer evidence goes straight from ${source} to SAFI review`, async () => {
    const h = makeHarness();
    h.env.state.selectedCaseId = 'local-case-qa';
    h.env.state.selectedCase = { case_id: 'local-case-qa', state: source, revision: 6, checklist: {} };
    h.env.draft = structuredClone(draft);
    h.element('update-target-state').value = 'AWAITING_CUSTOMER';
    h.element('follow-up-questions').replaceChildren = () => {};
    h.env.renderActions();
    assert.equal(h.element('btn-send-review').disabled, false);
    await h.click('btn-send-review');
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.requests[0], {
      route: '/api/cases/local-case-qa/update',
      body: {
        expected_revision: 6,
        target_state: 'AWAITING_SAFI',
        pending_step: 'staff_review',
        next_action: 'Review customer evidence and confirm technical handoff readiness',
        checklist_patch: draft
      }
    });
    assert.equal(h.selected[0], 'local-case-qa');
  });
}

test('missing evidence blocks review submission and incomplete staff verification blocks handoff', async () => {
  const h = makeHarness();
  const c = { case_id: 'local-case-qa', state: 'INVITED', revision: 6, checklist: {} };
  h.env.state.selectedCase = c;
  h.env.draft = structuredClone(draft);
  h.env.draft.billing_budget.evidence_ref = ' ';
  h.env.renderActions();
  assert.equal(h.element('btn-send-review').disabled, true);
  await h.click('btn-send-review');
  c.state = 'AWAITING_SAFI';
  c.checklist = structuredClone(draft);
  c.checklist.next_technical_action.verified_by_staff = false;
  await h.click('btn-approve-handoff');
  assert.equal(h.requests.length, 0);
  assert.equal(h.notices.every(n => n.error), true);
});

test('an invited case with incomplete details can still schedule a follow-up after receipt', async () => {
  const h = makeHarness();
  h.env.state.selectedCase = {
    case_id: 'local-case-qa', state: 'INVITED', revision: 6, checklist: {},
    notifications: [{ purpose: 'INVITATION', delivery_state: 'DELIVERED_VERIFIED', evidence_reference: 'fixture' }]
  };
  h.env.state.overview = { customer_follow_up_questions: customerKeys.map(item_key => ({ item_key, question: item_key })) };
  h.env.draft = {};
  h.element('update-target-state').value = 'AWAITING_CUSTOMER';
  h.element('update-next-action').value = 'Collect details';
  h.element('followup-due').value = '2099-01-01T12:00';
  h.element('follow-up-questions').replaceChildren = () => {};
  h.element('follow-up-questions').appendChild = () => {};
  h.env.document.createElement = () => ({});
  await h.click('btn-save-checklist');
  assert.equal(h.requests[0].body.target_state, 'AWAITING_CUSTOMER');
  assert.ok(h.requests[0].body.due_at);
});

test('intake presents the five checkboxes, rejects zero selections, and posts only checked services', async () => {
  const h = makeHarness();
  const inputs = [...html.matchAll(/<input type="checkbox" name="selected_needs" value="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(inputs, services);
  const form = h.element('create-case-form');
  const submit = () => form.listeners.submit({ preventDefault() {} });
  await submit();
  assert.equal(h.requests.length, 0);
  assert.match(h.element('create-error').textContent, /Select at least one service/);
  form.items = [{ value: services[1] }, { value: services[3] }];
  await submit();
  assert.deepEqual(h.requests[0].body.selected_needs, [services[1], services[3]]);
  assert.equal(form.wasReset, true);
  assert.equal(h.selected[0], 'local-case-new');
});

test('case assistant offers an accurate review action for already recorded customer details', () => {
  const source = server.slice(server.indexOf('function caseActionGuidance('), server.indexOf('\n}', server.indexOf('function caseActionGuidance(')) + 2);
  const guide = vm.runInNewContext(source + '\ncaseActionGuidance');
  const checklist = Object.fromEntries(customerKeys.map(key => [key, { acknowledged: true, has_evidence_ref: true }]));
  for (const state of ['INVITED', 'AWAITING_CUSTOMER', 'IN_PROGRESS']) {
    assert.equal(guide({ state, checklist }).recommended_action_type, 'ADVANCE_AWAITING_SAFI');
  }
  assert.equal(guide({ state: 'INVITED', checklist: {} }).recommended_action_type, 'NONE');
});
