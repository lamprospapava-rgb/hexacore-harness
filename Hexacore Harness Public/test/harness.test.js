import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scoreComplexity, pickTier, pickModel, pickAdvisor, inferTier } from '../src/router.js';
import { buildTools, isSecretPath } from '../src/tools.js';
import http from 'node:http';
import { toAnthropicMessages, createProvider } from '../src/providers.js';
import { Agent } from '../src/agent.js';

// Απομονώνει τον φάκελο ρυθμίσεων πριν φορτωθούν τα modules που τον διαβάζουν.
process.env.HARNESS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-cfg-'));
const { Memory } = await import('../src/memory.js');
const { loadConfig } = await import('../src/config.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'harness-test-'));
const tool = (name) => buildTools().find((t) => t.name === name);

test('μνήμη: αποθήκευση, ευρετήριο, αναζήτηση, διαγραφή', () => {
  const m = new Memory(tmp());
  m.save({ name: 'Προτίμηση tabs', description: 'Χρήση tabs για indent', type: 'feedback', content: 'Να χρησιμοποιώ tabs.' });
  m.save({ name: 'Hexacore 3D', description: 'Έργο εκτυπώσεων', type: 'project', content: 'Πωλήσεις στο Skroutz.' });
  assert.equal(m.list().length, 2);
  assert.match(m.indexText(), /\[Hexacore 3D\]\(hexacore-3d\.md\)/);
  assert.equal(m.search('skroutz')[0].name, 'Hexacore 3D');
  // Η ίδια μνήμη ξαναγράφεται χωρίς να διπλασιάζεται στο ευρετήριο.
  m.save({ name: 'Hexacore 3D', description: 'Ενημερωμένο', type: 'project', content: 'Νέο.' });
  assert.equal(m.indexText().split('hexacore-3d.md').length - 1, 1);
  assert.equal(m.remove('Hexacore 3D'), true);
  assert.equal(m.list().length, 1);
});

test('μνήμη: απορρίπτει άγνωστο τύπο', () => {
  const m = new Memory(tmp());
  assert.throws(() => m.save({ name: 'x', type: 'bogus', content: 'y' }), /Άγνωστος τύπος/);
});

test('router: βαθμολόγηση και επιλογή tier', () => {
  assert.equal(pickTier(scoreComplexity({ prompt: 'γεια' })), 'fast');
  assert.equal(pickTier(scoreComplexity({ prompt: 'κάνε refactor το auth module' })), 'balanced');
  assert.equal(pickTier(scoreComplexity({ prompt: 'debug race condition', failures: 2 })), 'strong');
});

test('router: βαθμίδα από το όνομα του μοντέλου, χωρίς να τη βάζει ο χρήστης', () => {
  assert.equal(inferTier('claude-haiku-5-5'), 'fast');
  assert.equal(inferTier('claude-sonnet-5-5'), 'balanced');
  assert.equal(inferTier('claude-opus-5-5'), 'strong');
  assert.equal(inferTier('gpt-5-mini'), 'fast');
  assert.equal(inferTier('gemini-2.5-flash-lite'), 'fast');
  assert.equal(inferTier('gemini-2.5-pro'), 'strong');
  assert.equal(inferTier('deepseek-r1'), 'strong');
  assert.equal(inferTier('gemma-4-e2b'), 'fast');
  assert.equal(inferTier('qwen2.5-coder-7b-instruct'), 'fast');
  assert.equal(inferTier('llama-3.3-70b-instruct'), 'strong');
  assert.equal(inferTier('qwen2.5-14b-instruct'), 'balanced');
  assert.equal(inferTier('anthropic/claude-haiku-5-5'), 'fast', 'ο πάροχος του OpenRouter αγνοείται');
  assert.equal(inferTier('x-ai/grok-4.20-multi-agent'), 'balanced', 'η έκδοση 4.20 δεν είναι μέγεθος μοντέλου');
  assert.equal(inferTier(''), 'balanced');
});

test('router: fallback σε γειτονικό tier και advisor = strong', () => {
  const catalog = [{ provider: 'p', model: 'big', tier: 'strong' }];
  assert.equal(pickModel(catalog, 'fast').model, 'big');
  assert.equal(pickAdvisor(catalog).model, 'big');
  assert.equal(pickModel([], 'fast'), null);
});

test('εργαλεία: edit_file απαιτεί μοναδικό απόσπασμα', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\nx\n');
  await assert.rejects(tool('edit_file').run({ path: 'a.txt', old_string: 'x', new_string: 'y' }, { cwd: dir }), /2 φορές/);
  await tool('edit_file').run({ path: 'a.txt', old_string: 'x', new_string: 'y', replace_all: true }, { cwd: dir });
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'y\ny\n');
});

test('εργαλεία: glob και grep', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'deep', 'b.js'), 'const needle = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'c.md'), 'nothing\n');
  const files = await tool('glob').run({ pattern: '**/*.js', path: dir }, { cwd: dir });
  assert.equal(files, 'src/deep/b.js');
  const hits = await tool('grep').run({ pattern: 'needle', path: dir }, { cwd: dir });
  assert.match(hits, /needle/);
});

test('μορφοποίηση Anthropic: tool results ομαδοποιούνται σε ένα user μήνυμα', () => {
  const out = toAnthropicMessages([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'a', input: {} }, { id: 't2', name: 'b', input: {} }] },
    { role: 'tool', toolCallId: 't1', content: 'ok' },
    { role: 'tool', toolCallId: 't2', content: 'ok' },
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[2].content.length, 2);
  assert.equal(out[2].content[0].type, 'tool_result');
});

test('config: με κλειδί αλλά χωρίς δικά σου μοντέλα ο κατάλογος είναι άδειος', () => {
  const cfg = loadConfig({ OPENROUTER_API_KEY: 'test', ANTHROPIC_API_KEY: 'test' });
  assert.ok(cfg.providers.openrouter && cfg.providers.anthropic);
  assert.equal(cfg.catalog.length, 0, 'δεν υπάρχουν προεπιλεγμένα μοντέλα');
});

test('config: χωρίς keys δεν υπάρχει provider', () => {
  const cfg = loadConfig({});
  assert.deepEqual(cfg.providers, {});
  assert.equal(cfg.catalog.length, 0);
});

// ---- Ασφάλεια αρχείων ------------------------------------------------------

test('ασφάλεια: μυστικά και ρυθμίσεις του harness είναι αποκλεισμένα', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, '.env'), 'KEY=abc\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'needle here\n');
  await assert.rejects(tool('read_file').run({ path: '.env' }, { cwd: dir }), /αποκλεισμένη/);
  await assert.rejects(tool('write_file').run({ path: '.env', content: 'x' }, { cwd: dir }), /αποκλεισμένη/);
  // Η αναζήτηση δεν διαβάζει μυστικά, αλλά διαβάζει κανονικά αρχεία.
  const hits = await tool('grep').run({ pattern: 'KEY|needle', path: dir }, { cwd: dir });
  assert.match(hits, /needle/);
  assert.doesNotMatch(hits, /KEY=abc/);
});

test('ασφάλεια: isSecretPath καλύπτει φάκελο ρυθμίσεων, SSH και κλειδιά', () => {
  assert.equal(isSecretPath(path.join(process.env.HARNESS_HOME, 'config.json')), true);
  assert.equal(isSecretPath(path.join(os.homedir(), '.ssh', 'config')), true);
  assert.equal(isSecretPath(path.join(tmp(), 'server.pem')), true);
  assert.equal(isSecretPath(path.join(tmp(), 'app.js')), false);
});

// ---- Agent: σταθερότητα ιστορικού και μετρητές αποτυχιών ------------------

const quietIo = { print() {}, log() {}, confirm: async () => 'n' };
const fastCatalog = [{ provider: 'fake', model: 'm', tier: 'fast' }];

// Ψεύτικος provider: κάθε κλήση παίρνει το επόμενο στοιχείο. Error → πετάει σφάλμα.
function scriptedProvider(responses) {
  const queue = [...responses];
  return {
    async chat() {
      const next = queue.shift();
      if (!next) throw new Error('no more responses');
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

test('agent: αποτυχία provider γυρίζει το ιστορικό πίσω, χωρίς ορφανά μηνύματα', async () => {
  const dir = tmp();
  const agent = new Agent({
    providers: { fake: scriptedProvider([new Error('boom'), new Error('boom'), new Error('boom')]) },
    catalog: fastCatalog,
    memory: new Memory(tmp()),
    io: quietIo,
    cwd: dir,
    mode: 'fast',
  });
  assert.equal(await agent.run('γεια'), null);
  assert.equal(agent.history.length, 0);
});

test('agent: λάθη εργαλείων δεν μετρούν ως αποτυχίες provider', async () => {
  const dir = tmp();
  const badTool = (id) => ({ text: '', toolCalls: [{ id, name: 'does_not_exist', input: {} }] });
  const agent = new Agent({
    providers: {
      fake: scriptedProvider([
        badTool('a'),
        badTool('b'),
        badTool('c'), // τρία λάθη εργαλείων
        new Error('network hiccup'), // μία αποτυχία provider: δεν πρέπει να σταματήσει τη σειρά
        { text: 'τελικό', toolCalls: [] },
      ]),
    },
    catalog: fastCatalog,
    memory: new Memory(tmp()),
    io: quietIo,
    cwd: dir,
    mode: 'fast',
  });
  assert.equal(await agent.run('δοκίμασε'), 'τελικό');
});

test('agent: μακρά σειρά με πολλά εργαλεία δεν στέλνει ποτέ κενό ιστορικό', async () => {
  const seen = [];
  const provider = {
    async chat({ messages }) {
      seen.push(messages.length > 0 && messages[0].role === 'user');
      const n = seen.length;
      // Δύο κλήσεις εργαλείων ανά βήμα: μετά από ~20 βήματα το ιστορικό ξεπερνά τα 60 μηνύματα.
      return { text: '', toolCalls: [{ id: `a${n}`, name: 'nope', input: {} }, { id: `b${n}`, name: 'nope', input: {} }] };
    },
  };
  const agent = new Agent({
    providers: { fake: provider },
    catalog: fastCatalog,
    memory: new Memory(tmp()),
    io: quietIo,
    cwd: tmp(),
    mode: 'fast',
  });
  await agent.run('κάνε πολλά βήματα');
  assert.ok(seen.length > 25, 'πολλά βήματα έγιναν');
  assert.ok(seen.every(Boolean), 'κάθε αίτημα ξεκινά από μήνυμα χρήστη');
});

test('εργαλεία: edit_file με κενό old_string απορρίπτεται', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'abc');
  await assert.rejects(tool('edit_file').run({ path: 'a.txt', old_string: '', new_string: 'x', replace_all: true }, { cwd: dir }), /κενό/);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'abc');
});

test('provider: "no endpoints that support tool use" γίνεται NO_TOOLS', async () => {
  const server = http.createServer((req, res) => {
    res.statusCode = 404;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: { message: 'No endpoints found that support tool use.' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const p = createProvider('or', { type: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'k' });
    await assert.rejects(
      p.chat({
        model: 'm',
        system: 's',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'read_file', description: 'd', parameters: { type: 'object', properties: {} } }],
      }),
      (err) => err.code === 'NO_TOOLS',
    );
  } finally {
    server.close();
  }
});

test('agent: μοντέλο χωρίς tools συνεχίζει χωρίς εργαλεία και δεν μετρά ως αποτυχία', async () => {
  const toolsSeen = [];
  const provider = {
    async chat({ tools }) {
      toolsSeen.push(tools.length);
      if (toolsSeen.length === 1) {
        const e = new Error('no tools');
        e.code = 'NO_TOOLS';
        throw e;
      }
      return { text: 'απάντηση', toolCalls: [] };
    },
  };
  const agent = new Agent({
    providers: { fake: provider },
    catalog: fastCatalog,
    memory: new Memory(tmp()),
    io: quietIo,
    cwd: tmp(),
    mode: 'fast',
  });
  assert.equal(await agent.run('γεια'), 'απάντηση');
  assert.equal(toolsSeen[0], agent.toolSchemas.length);
  assert.equal(toolsSeen[1], 0);
});

test('ασφάλεια: επιπλέον μυστικά ονόματα και φάκελοι καλύπτονται', () => {
  assert.equal(isSecretPath(path.join(tmp(), '.npmrc')), true);
  assert.equal(isSecretPath(path.join(tmp(), '.kube', 'config')), true);
  assert.equal(isSecretPath(path.join(tmp(), 'notes.md')), false);
});
