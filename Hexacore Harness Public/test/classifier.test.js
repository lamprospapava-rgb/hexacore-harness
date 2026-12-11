import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.HARNESS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-cls-'));
const { createClassifier, decisionsUrl } = await import('../src/classifier.js');
const { Agent } = await import('../src/agent.js');
const { Memory } = await import('../src/memory.js');
const { escalate } = await import('../src/router.js');
const config = await import('../src/config.js');

async function serve(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}/api/v1`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
const reply = (res, choice, confidence) => res.end(JSON.stringify({ answers: { level: { choice, confidence } } }));

test('classifier: διεύθυνση, αίτημα και αντιστοίχιση σε βαθμίδα', async () => {
  assert.equal(decisionsUrl('https://openrouter.ai/api/v1'), 'https://openrouter.ai/api/alpha/decisions');
  let seen;
  await serve(
    (req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        seen = { url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) };
        reply(res, 'hard', 0.9);
      });
    },
    async (baseUrl) => {
      const r = await createClassifier({ apiKey: 'k', baseUrl }).classify('ναι κάνε το', 'Θέλεις redesign;');
      assert.deepEqual(r, { tier: 'strong', confidence: 0.9 });
    },
  );
  assert.equal(seen.url, '/api/alpha/decisions');
  assert.equal(seen.auth, 'Bearer k');
  assert.match(seen.body.state, /Θέλεις redesign;[\s\S]*ναι κάνε το/);
  assert.equal(seen.body.questions.level.type, 'choice');
});

test('classifier: χαμηλή βεβαιότητα και αποτυχίες δίνουν null, με παύση μετά από τρεις', async () => {
  await serve(
    (req, res) => reply(res, 'simple', 0.2),
    async (baseUrl) => assert.equal((await createClassifier({ apiKey: 'k', baseUrl }).classify('x')).tier, null),
  );
  let calls = 0;
  await serve(
    (req, res) => {
      calls++;
      res.statusCode = 500;
      res.end();
    },
    async (baseUrl) => {
      const c = createClassifier({ apiKey: 'k', baseUrl });
      for (let i = 0; i < 5; i++) assert.equal((await c.classify('x')).tier, null);
    },
  );
  assert.equal(calls, 3);
});

test('agent: η κατάταξη διαλέγει μοντέλο, ανεβαίνει σε αποτυχία και έχει εφεδρεία τους κανόνες', async () => {
  assert.equal(escalate('fast', 1), 'balanced');
  assert.equal(escalate('balanced', 5), 'strong');
  const catalog = ['fast', 'balanced', 'strong'].map((tier) => ({ provider: 'p', model: tier, tier }));
  const run = async (classification, responses) => {
    const used = [];
    const provider = {
      async chat({ model }) {
        used.push(model);
        return responses.shift() ?? { text: 'ok', toolCalls: [] };
      },
    };
    const agent = new Agent({
      providers: { p: provider },
      catalog,
      memory: new Memory(fs.mkdtempSync(path.join(os.tmpdir(), 'm-'))),
      io: { print() {}, log() {}, confirm: async () => 'n' },
      classifier: { classify: async () => classification },
    });
    await agent.run('γεια');
    return used;
  };
  const failing = { text: '', toolCalls: [{ id: '1', name: 'nope', input: {} }] };
  assert.deepEqual(await run({ tier: 'balanced', confidence: 1 }, [failing]), ['balanced', 'strong']);
  assert.deepEqual(await run({ tier: null, reason: 'x' }, []), ['fast']);
});

test('ρυθμίσεις: ο classifier ενεργοποιείται με κλειδί OpenRouter και κλείνει με false', () => {
  assert.equal(config.loadConfig({}).classifier, null);
  assert.equal(config.loadConfig({ OPENROUTER_API_KEY: 'k' }).classifier.model, 'antdigital/lingdt-decision-fast-1.0:free');
  fs.writeFileSync(path.join(process.env.HARNESS_HOME, 'config.json'), JSON.stringify({ defaults: { classifier: false } }));
  assert.equal(config.loadConfig({ OPENROUTER_API_KEY: 'k' }).classifier, null);
});
