import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.HARNESS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-bench-'));
const bench = await import('../src/benchmarks.js');
const config = await import('../src/config.js');

const model = (id, score, tools = true) => ({
  id,
  supported_parameters: tools ? ['tools'] : [],
  benchmarks: score === null ? undefined : { artificial_analysis: { intelligence_index: score } },
});

async function serve(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

test('benchmarks: όρια βαθμίδων', () => {
  assert.equal(bench.tierFromScore(34.9), 'fast');
  assert.equal(bench.tierFromScore(35), 'balanced');
  assert.equal(bench.tierFromScore(55), 'strong');
  assert.equal(bench.tierFromScore(40, { strong: 38 }), 'strong');
});

test('benchmarks: το benchmark υπερισχύει του ονόματος, η ρητή βαθμίδα υπερισχύει όλων', async () => {
  const data = [
    model('vendor/tiny-genius-mini', 60),
    model('anthropic/claude-haiku-5.5', 36.5),
    model('anthropic/claude-haiku-5.5:batch', null),
    model('x/no-tools-pro', null, false),
  ];
  await serve(
    (req, res) => res.end(JSON.stringify({ data })),
    async (url) => assert.deepEqual(await bench.refreshBenchmarks(process.env.HARNESS_HOME, { url }), { updated: true }),
  );
  config.saveApiKey('openrouter', 'sk-test');
  config.saveApiKey('anthropic', 'sk-test');
  config.addUserModel({ provider: 'openrouter', model: 'vendor/tiny-genius-mini' });
  config.addUserModel({ provider: 'openrouter', model: 'x/no-tools-pro' });
  config.addUserModel({ provider: 'anthropic', model: 'claude-haiku-5-5' });
  config.addUserModel({ provider: 'openrouter', model: 'anthropic/claude-haiku-5.5', tier: 'strong' });
  const find = (id) => config.loadConfig({}).catalog.find((m) => m.model === id);

  assert.equal(find('vendor/tiny-genius-mini').tier, 'strong');
  assert.equal(find('claude-haiku-5-5').tier, 'balanced', 'αντιστοίχιση με όνομα σε άλλον πάροχο');
  assert.equal(find('anthropic/claude-haiku-5.5').tierSource, 'manual');
  assert.equal(find('x/no-tools-pro').tierSource, 'name');
  assert.equal(find('x/no-tools-pro').tools, false);
});

test('benchmarks: δικό σου benchmark σε άλλη κλίμακα, με προτεραιότητα στο αυτόματο', () => {
  const find = (id) => config.loadConfig({}).catalog.find((m) => m.model === id);
  const add = (model, benchmark) => config.addUserModel({ provider: 'openrouter', model, benchmark });
  add('x/unscored', { score: '1380', average: '1200' }); // π.χ. Elo
  assert.equal(find('x/unscored').tier, 'strong');
  add('x/unscored', { score: '5,5', average: 5.4 });
  assert.equal(find('x/unscored').tier, 'balanced');
  add('x/unscored', { score: 20, average: 40 });
  assert.equal(find('x/unscored').tier, 'fast');
  add('vendor/tiny-genius-mini', { score: 1, average: 100 });
  assert.equal(find('vendor/tiny-genius-mini').tier, 'strong', 'το αυτόματο υπερισχύει');
  for (const bad of [{ score: 11 }, { score: -1, average: 5 }, { score: 'abc', average: 5 }, { score: 1, average: 0 }]) {
    assert.throws(() => add('x/unscored', bad), /Άκυρο benchmark/);
  }
});

test('router: παράμετροι δίνουν βαθμίδα και στην ίδια βαθμίδα κερδίζει το φθηνότερο', async () => {
  const { pickModel } = await import('../src/router.js');
  config.addUserModel({ provider: 'openrouter', model: 'p/expensive', params: '70', price: '5' });
  config.addUserModel({ provider: 'openrouter', model: 'p/cheap', params: 70, price: '0,5' });
  config.addUserModel({ provider: 'openrouter', model: 'p/unknown-price', params: 70 });
  const mine = config.loadConfig({}).catalog.filter((m) => m.model.startsWith('p/'));
  assert.deepEqual(mine.map((m) => m.tier), ['strong', 'strong', 'strong']);
  assert.equal(pickModel(mine, 'strong').model, 'p/cheap');
  assert.equal(bench.blendedPrice({ prompt: '0.000001', completion: '0.000003' }), 2);
  assert.equal(bench.blendedPrice({ prompt: '-1', completion: '-1' }), null);
  assert.throws(() => config.addUserModel({ provider: 'openrouter', model: 'p/bad', params: 0 }), /παράμετροι/);
  assert.throws(() => config.addUserModel({ provider: 'openrouter', model: 'p/bad', price: -2 }), /τιμή/);
});

test('benchmarks: αποτυχία δικτύου κρατά την παλιά cache', async () => {
  await serve(
    (req, res) => {
      res.statusCode = 500;
      res.end();
    },
    async (url) => {
      const r = await bench.refreshBenchmarks(process.env.HARNESS_HOME, { url, force: true });
      assert.match(r.error, /500/);
    },
  );
  assert.equal(bench.findBenchmark(bench.loadBenchmarks(process.env.HARNESS_HOME), 'vendor/tiny-genius-mini').score, 60);
});
