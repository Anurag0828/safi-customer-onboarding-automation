'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Ajv2020 = require('ajv/dist/2020');
const addFormats = require('ajv-formats');

const PORT = Number(process.env.VALIDATOR_PORT || 3001);
const SCHEMAS_DIR = process.env.SCHEMAS_DIR || path.join(__dirname, 'schemas');
const TEMPLATE_PATH = process.env.TEMPLATE_PATH || path.join(__dirname, 'template', 'customer-onboarding.template.json');

const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);

function loadJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

const validators = {
  template: ajv.compile(loadJson(path.join(SCHEMAS_DIR, 'template.schema.json'))),
  bindings: ajv.compile(loadJson(path.join(SCHEMAS_DIR, 'directed-bindings.schema.json'))),
  caseIntake: ajv.compile(loadJson(path.join(SCHEMAS_DIR, 'case-intake.schema.json'))),
  checklistUpdate: ajv.compile(loadJson(path.join(SCHEMAS_DIR, 'checklist-update.schema.json'))),
  aiGuidance: ajv.compile(loadJson(path.join(SCHEMAS_DIR, 'ai-guidance-response.schema.json')))
};

const SECRET_KEY_PATTERN = /(password|secret|token|api_key|private_key|credential|auth_key)/i;

function validateDirectedBindings(payload) {
  const validSchema = validators.bindings(payload);
  if (!validSchema) {
    return { valid: false, errors: validators.bindings.errors };
  }

  const errors = [];
  const allowed = new Set(payload.allowed_guests || []);
  const graph = new Map();

  for (const b of payload.bindings) {
    if (!allowed.has(b.target_guid) && b.target_guid !== 'local:case') {
      errors.push({ message: `Unauthorized target_guid: ${b.target_guid}` });
    }
    if (!allowed.has(b.source_guid)) {
      errors.push({ message: `Unauthorized source_guid: ${b.source_guid}` });
    }
    if (SECRET_KEY_PATTERN.test(b.target_path) || SECRET_KEY_PATTERN.test(b.source_path)) {
      errors.push({ message: `Binding credentials/secrets is prohibited: ${b.source_path} -> ${b.target_path}` });
    }
    const targetNode = `${b.target_guid}${b.target_path}`;
    const sourceNode = `${b.source_guid}${b.source_path}`;
    if (targetNode === sourceNode) {
      errors.push({ message: `Self-referential binding rejected: ${targetNode}` });
    }
    if (!graph.has(targetNode)) graph.set(targetNode, []);
    graph.get(targetNode).push(sourceNode);
  }

  // Detect cycles via DFS
  const visiting = new Set();
  const visited = new Set();
  function hasCycle(node) {
    if (visiting.has(node)) return true;
    if (visited.has(node)) return false;
    visiting.add(node);
    for (const next of graph.get(node) || []) {
      if (hasCycle(next)) return true;
    }
    visiting.delete(node);
    visited.add(node);
    return false;
  }

  for (const node of graph.keys()) {
    if (hasCycle(node)) {
      errors.push({ message: `Cyclic directed binding detected involving ${node}` });
      break;
    }
  }

  return { valid: errors.length === 0, errors };
}

function getTemplateSummary() {
  const raw = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const tpl = JSON.parse(raw);
  const digest = crypto.createHash('sha256').update(JSON.stringify(tpl)).digest('hex');
  return {
    template_id: tpl.identity.template_id,
    version: tpl.identity.version,
    local_marker: tpl.identity.local_marker,
    digest,
    valid: validators.template(tpl)
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 256 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      const tpl = getTemplateSummary();
      return sendJson(res, tpl.valid ? 200 : 500, { status: 'ok', template: tpl });
    }
    if (req.method === 'GET' && req.url === '/template') {
      return sendJson(res, 200, getTemplateSummary());
    }
    if (req.method !== 'POST') {
      return sendJson(res, 405, { valid: false, error: 'Method not allowed' });
    }

    const body = await readBody(req);

    if (req.url === '/validate/case-intake') {
      const valid = validators.caseIntake(body);
      return sendJson(res, valid ? 200 : 400, { valid, errors: validators.caseIntake.errors || [] });
    }
    if (req.url === '/validate/checklist-update') {
      const valid = validators.checklistUpdate(body);
      return sendJson(res, valid ? 200 : 400, { valid, errors: validators.checklistUpdate.errors || [] });
    }
    if (req.url === '/validate/ai-guidance') {
      const valid = validators.aiGuidance(body);
      return sendJson(res, valid ? 200 : 400, { valid, errors: validators.aiGuidance.errors || [] });
    }
    if (req.url === '/validate/directed-bindings') {
      const result = validateDirectedBindings(body);
      return sendJson(res, result.valid ? 200 : 400, result);
    }
    if (req.url === '/validate/template') {
      const valid = validators.template(body);
      return sendJson(res, valid ? 200 : 400, { valid, errors: validators.template.errors || [] });
    }

    return sendJson(res, 404, { valid: false, error: 'Unknown validation endpoint' });
  } catch (err) {
    return sendJson(res, 400, { valid: false, error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(JSON.stringify({ service: 'validator', status: 'listening', port: PORT }));
});
