import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// Ο φάκελος ρυθμίσεων πρέπει να οριστεί πριν φορτωθεί το config.js.
process.env.HARNESS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-models-'));
const config = await import('../src/config.js');
const { listProviderModels } = await import('../src/providers.js');

function mockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}
const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;

test('ρυθμίσεις: κλειδί και μοντέλα χρήστη αποθηκεύονται, διαβάζονται και αφαιρούνται', () => {
  config.saveApiKey('openai', 'sk-test');
  config.addUserModel({ provider: 'openai', model: 'gpt-test', tier: 'strong' });
  // Ίδιο μοντέλο ξανά: αντικαθιστά τη βαθμίδα, δεν διπλασιάζεται.
  config.addUserModel({ provider: 'openai', model: 'gpt-test', tier: 'fast' });
  assert.deepEqual(config.listUserModels(), [{ provider: 'openai', model: 'gpt-test', tier: 'fast' }]);

  const cfg = config.loadConfig({});
  assert.ok(cfg.providers.openai, 'ο provider με το αποθηκευμένο κλειδί είναι ενεργός');
  assert.ok(cfg.catalog.some((m) => m.provider === 'openai' && m.model === 'gpt-test'));

  config.removeUserModel('openai', 'gpt-test');
  assert.deepEqual(config.listUserModels(), []);
  assert.ok(config.loadConfig({}).providers.openai, 'η αφαίρεση μοντέλου δεν σβήνει το κλειδί');
});

test('ρυθμίσεις: μοντέλο χωρίς βαθμίδα παίρνει αυτόματα βαθμίδα από το όνομα', () => {
  config.saveApiKey('openrouter', 'sk-test-or');
  config.addUserModel({ provider: 'openrouter', model: 'anthropic/claude-haiku-5-5' });
  config.addUserModel({ provider: 'openrouter', model: 'some/llama-70b-test', tier: 'auto' });
  // Αποθηκεύονται χωρίς πεδίο tier, ώστε να υπολογίζεται κάθε φορά.
  assert.deepEqual(config.listUserModels(), [
    { provider: 'openrouter', model: 'anthropic/claude-haiku-5-5' },
    { provider: 'openrouter', model: 'some/llama-70b-test' },
  ]);
  const catalog = config.loadConfig({}).catalog;
  assert.equal(catalog.find((m) => m.model === 'anthropic/claude-haiku-5-5').tier, 'fast');
  assert.equal(catalog.find((m) => m.model === 'some/llama-70b-test').tier, 'strong');
  config.removeUserModel('openrouter', 'anthropic/claude-haiku-5-5');
  config.removeUserModel('openrouter', 'some/llama-70b-test');
});

test('ρυθμίσεις: άκυρη βαθμίδα απορρίπτεται', () => {
  assert.throws(() => config.addUserModel({ provider: 'openai', model: 'x', tier: 'huge' }), /Άκυρη βαθμίδα/);
});

test('λίστα μοντέλων Anthropic: ακολουθεί σελίδες και ταξινομεί', async () => {
  const seen = [];
  const server = await mockServer((req, res) => {
    seen.push({ url: req.url, key: req.headers['x-api-key'], version: req.headers['anthropic-version'] });
    res.setHeader('content-type', 'application/json');
    if (req.url.includes('after_id=b')) return res.end(JSON.stringify({ data: [{ id: 'a' }], has_more: false }));
    res.end(JSON.stringify({ data: [{ id: 'b' }], has_more: true, last_id: 'b' }));
  });
  try {
    const ids = await listProviderModels({ type: 'anthropic', baseUrl: urlOf(server), apiKey: 'k1' });
    assert.deepEqual(ids, ['a', 'b']);
    assert.equal(seen[0].key, 'k1');
    assert.equal(seen[0].version, '2023-06-01');
    assert.match(seen[1].url, /after_id=b/);
  } finally {
    server.close();
  }
});

test('λίστα μοντέλων OpenAI-compatible: GET /models με Bearer, χωρίς διπλά', async () => {
  let auth = null;
  let reqPath = null;
  const server = await mockServer((req, res) => {
    auth = req.headers.authorization;
    reqPath = req.url;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'm2' }, { id: 'gpt-x' }, { id: 'gpt-x' }] }));
  });
  try {
    const ids = await listProviderModels({ type: 'openai', baseUrl: `${urlOf(server)}/v1`, apiKey: 'k2' });
    assert.deepEqual(ids, ['gpt-x', 'm2']);
    assert.equal(reqPath, '/v1/models');
    assert.equal(auth, 'Bearer k2');
  } finally {
    server.close();
  }
});

test('λίστα μοντέλων: σφάλμα πάροχου φτάνει ως μήνυμα', async () => {
  const server = await mockServer((req, res) => {
    res.statusCode = 401;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: { message: 'bad key' } }));
  });
  try {
    await assert.rejects(
      listProviderModels({ type: 'openai', baseUrl: `${urlOf(server)}/v1`, apiKey: 'x' }),
      /HTTP 401.*bad key/,
    );
  } finally {
    server.close();
  }
});
