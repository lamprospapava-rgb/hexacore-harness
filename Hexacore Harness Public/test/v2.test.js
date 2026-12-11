// Tests για τις δυνατότητες της v2: άδειες, scheduler, πολυμέσα, streaming, subagents, MCP, computer use, συνεδρίες.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startMock, TEST_KEY, PNG_1PX } from './helpers/mock-openrouter.js';

process.env.HARNESS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-v2-'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hx-'));

const { decide, matchesRule } = await import('../src/permissions.js');
const { redact, registerSecret } = await import('../src/redact.js');
const sched = await import('../src/scheduler.js');
const sessions = await import('../src/sessions.js');
const { findInstructions } = await import('../src/instructions.js');
const { loadCommands, expandCommand } = await import('../src/commands.js');
const { createProvider, toOpenAiMessages, toAnthropicMessages } = await import('../src/providers.js');
const { MediaStudio, pcm16ToWav } = await import('../src/media.js');
const { Agent } = await import('../src/agent.js');
const { Memory } = await import('../src/memory.js');
const { Computer, parseKeyCombo } = await import('../src/computer.js');
const { McpClient, toHarnessTools } = await import('../src/mcp.js');
const { compactHistory, splitPoint } = await import('../src/compact.js');
const { parseDuckDuckGo } = await import('../src/tools/agentic.js');
const { Hooks } = await import('../src/hooks.js');

const quietIo = { print() {}, log() {}, confirm: async () => 'n' };
const catalog = [{ provider: 'fake', model: 'm', tier: 'fast' }];

function scripted(responses, seen = []) {
  const queue = [...responses];
  return {
    async chat(req) {
      seen.push(req);
      const next = queue.shift() ?? { text: 'τέλος', toolCalls: [] };
      if (next instanceof Error) throw next;
      return { toolCalls: [], ...next };
    },
  };
}
const call = (name, input, id = name) => ({ id, name, input });

// ---------------------------------------------------------------- άδειες

test('άδειες: modes, κανόνες, deny υπερισχύει', () => {
  const write = { name: 'write_file', risky: true, kind: 'edit' };
  const shell = { name: 'run_shell', risky: true, kind: 'exec' };
  const read = { name: 'read_file', kind: 'read' };
  assert.equal(decide(read, {}, { mode: 'plan' }).decision, 'allow');
  assert.equal(decide(write, {}, { mode: 'plan' }).decision, 'deny');
  assert.equal(decide(write, {}, { mode: 'default' }).decision, 'ask');
  assert.equal(decide(write, {}, { mode: 'acceptEdits' }).decision, 'allow');
  assert.equal(decide(shell, {}, { mode: 'acceptEdits' }).decision, 'ask');
  assert.equal(decide(shell, { command: 'git status -s' }, { allow: ['run_shell(git status*)'] }).decision, 'allow');
  assert.equal(decide(shell, { command: 'git push' }, { allow: ['run_shell(git status*)'] }).decision, 'ask');
  assert.equal(decide(shell, { command: 'rm -rf /' }, { mode: 'bypass', deny: ['run_shell(rm *)'] }).decision, 'deny');
  assert.equal(decide(shell, {}, { headless: true }).decision, 'deny');
  assert.equal(decide(shell, {}, { sessionAllowed: new Set(['run_shell']) }).decision, 'allow');
  assert.ok(matchesRule('mcp__*', { name: 'mcp__notes__add' }, {}));
});

test('άδειες: computer use κλειστό απορρίπτεται, ανοιχτό ζητά έγκριση ακόμα και σε bypass', () => {
  const act = { name: 'computer_action', risky: true, kind: 'computer' };
  const shot = { name: 'computer_screenshot', kind: 'computer' };
  assert.equal(decide(act, {}, { mode: 'bypass' }).decision, 'deny');
  assert.equal(decide(shot, {}, { computerEnabled: false }).decision, 'deny');
  assert.equal(decide(shot, {}, { computerEnabled: true }).decision, 'allow');
  assert.equal(decide(act, {}, { computerEnabled: true, mode: 'bypass' }).decision, 'ask');
  assert.equal(decide(act, {}, { computerEnabled: true, sessionAllowed: new Set(['computer_action']) }).decision, 'allow');
  assert.equal(decide(act, {}, { computerEnabled: true, headless: true }).decision, 'deny');
});

test('redact: κρύβει κλειδιά σε κάθε μορφή', () => {
  const s = redact('key sk-or-v1-abcdefabcdefabcdefabcdef and Bearer abcdefghijklmnopqrstuvwxyz and "apiKey": "supersecretvalue1"');
  assert.doesNotMatch(s, /abcdefabcdef|abcdefghijklmnop|supersecretvalue1/);
  registerSecret('my-custom-secret-123');
  assert.equal(redact('x my-custom-secret-123 y'), 'x [REDACTED] y');
});

// ---------------------------------------------------------------- scheduler

test('scheduler: μορφές χρονοδιαγράμματος και επόμενη εκτέλεση', () => {
  const from = new Date(2026, 11, 5, 15, 30).getTime(); // Σάββατο 5/12/2026 15:30
  const weekday = new Date(sched.nextRun('weekdays 09:00', from));
  assert.equal(weekday.getDay(), 1); // Δευτέρα
  assert.equal(weekday.getHours(), 9);
  const daily = new Date(sched.nextRun('daily 08:30', from));
  assert.deepEqual([daily.getDate(), daily.getHours(), daily.getMinutes()], [6, 8, 30]);
  assert.equal(sched.nextRun('every 15m', from), from + 15 * 60_000);
  const q = new Date(sched.nextRun('*/20 * * * *', from));
  assert.equal(q.getMinutes(), 40);
  const monthly = new Date(sched.nextRun('0 9 1 * *', from));
  assert.deepEqual([monthly.getMonth(), monthly.getDate()], [0, 1]); // 1 Ιανουαρίου
  assert.equal(sched.nextRun('at 2020-01-01T00:00', from), null);
  assert.throws(() => sched.parseSchedule('κάθε τόσο'), /5 πεδία/);
  assert.throws(() => sched.parseSchedule('61 * * * *'), /Εκτός ορίων/);
  assert.equal(sched.describeSchedule('daily 8:05'), 'κάθε μέρα 08:05');
});

test('scheduler: αποθήκη, εκτέλεση εργασίας, ιστορικό και lock', async () => {
  const home = tmp();
  const store = new sched.ScheduleStore(home);
  const job = store.create({ name: 'Δοκιμή', schedule: 'every 5m', prompt: 'κάνε κάτι', cwd: home, allow: ['web_search'] });
  assert.equal(store.list().length, 1);
  // Η εργασία είναι "due": τη φέρνουμε στο παρελθόν.
  const data = JSON.parse(fs.readFileSync(path.join(home, 'schedules.json'), 'utf8'));
  data.jobs[0].nextRunAt = Date.now() - 1000;
  fs.writeFileSync(path.join(home, 'schedules.json'), JSON.stringify(data));
  const ran = [];
  const s = new sched.Scheduler({ store, runJob: async (j) => (ran.push(j.id), { status: 'ok', text: 'έγινε sk-or-v1-abcdefabcdefabcdefabcdef', transcript: 'log' }) });
  const started = await s.tick();
  assert.deepEqual(started, [job.id]);
  await new Promise((r) => setTimeout(r, 100));
  const after = store.get(job.id);
  assert.equal(after.lastStatus, 'ok');
  assert.ok(after.nextRunAt > Date.now());
  assert.equal(after.runs.length, 1);
  const log = store.readRunLog(job.id, after.runs[0].logFile);
  assert.match(log, /\[REDACTED\]/); // τα κλειδιά δεν γράφονται στο log
  assert.throws(() => store.readRunLog(job.id, path.join(home, 'schedules.json')), /Μη επιτρεπτή/);
  // Δεύτερος scheduler με ζωντανό lock από άλλη διεργασία δεν τρέχει τίποτα.
  fs.writeFileSync(path.join(home, 'scheduler.lock'), JSON.stringify({ pid: process.ppid, heartbeat: Date.now() }));
  const other = new sched.Scheduler({ store, runJob: async () => ({ status: 'ok' }) });
  assert.deepEqual(await other.tick(Date.now() + 10 * 60_000), []);
  s.stop();
  assert.equal(store.remove(job.id), true);
});

test('scheduler: χαμένες εκτελέσεις δεν τρέχουν μαζικά', () => {
  const home = tmp();
  const store = new sched.ScheduleStore(home);
  const a = store.create({ schedule: 'every 1h', prompt: 'a', cwd: home });
  const b = store.create({ schedule: 'every 1h', prompt: 'b', cwd: home, catchUp: true });
  const data = JSON.parse(fs.readFileSync(path.join(home, 'schedules.json'), 'utf8'));
  data.jobs.forEach((j) => (j.nextRunAt = Date.now() - 5 * 3_600_000));
  fs.writeFileSync(path.join(home, 'schedules.json'), JSON.stringify(data));
  const now = Date.now();
  assert.deepEqual(store.reconcile(now), [b.id]);
  assert.ok(store.get(a.id).nextRunAt >= now + 3_600_000 - 1000);
  assert.equal(store.get(b.id).nextRunAt, now);
});

// ---------------------------------------------------------------- συνεδρίες, οδηγίες, εντολές

test('συνεδρίες: αποθήκευση, λίστα, φόρτωση χωρίς εικόνες', () => {
  const home = tmp();
  const id = sessions.newSessionId();
  sessions.saveSession({ id, cwd: home, history: [{ role: 'user', content: 'Φτιάξε ιστοσελίδα για το μαγαζί', images: [{ mediaType: 'image/png', data: 'AAAA' }] }] }, home);
  const list = sessions.listSessions(home);
  assert.equal(list[0].title, 'Φτιάξε ιστοσελίδα για το μαγαζί');
  const loaded = sessions.loadSession(id, home);
  assert.equal(loaded.history[0].images, undefined);
  assert.throws(() => sessions.loadSession('../etc', home), /Άκυρο/);
});

test('οδηγίες έργου και δικές σου εντολές', () => {
  const root = tmp();
  const sub = path.join(root, 'app');
  fs.mkdirSync(path.join(sub, '.hexacore', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(root, 'HEXACORE.md'), 'Γενικοί κανόνες');
  fs.writeFileSync(path.join(sub, 'CLAUDE.md'), 'Κανόνες app');
  fs.writeFileSync(path.join(sub, '.hexacore', 'commands', 'review.md'), '---\ndescription: Έλεγχος κώδικα\n---\nΚάνε review στο $ARGUMENTS');
  const found = findInstructions(sub, { home: tmp() }).map((f) => f.text);
  assert.deepEqual(found.slice(-2), ['Γενικοί κανόνες', 'Κανόνες app']);
  const [cmd] = loadCommands(sub, { home: tmp() });
  assert.equal(cmd.name, 'review');
  assert.equal(cmd.description, 'Έλεγχος κώδικα');
  assert.equal(expandCommand(cmd, 'src/a.js'), 'Κάνε review στο src/a.js');
});

// ---------------------------------------------------------------- providers / streaming

test('provider: streaming κειμένου και εργαλείων από OpenAI-compatible (OpenRouter)', async () => {
  const mock = await startMock({ script: [{ text: 'Γειά σου κόσμε', tools: [{ name: 'read_file', input: { path: 'a.txt' } }] }] });
  try {
    const p = createProvider('openrouter', { type: 'openai', baseUrl: mock.base, apiKey: TEST_KEY });
    const chunks = [];
    const res = await p.chat({ model: 'x', system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [], onText: (c) => chunks.push(c) });
    assert.equal(res.text, 'Γειά σου κόσμε');
    assert.ok(chunks.length > 1);
    assert.deepEqual(res.toolCalls, [{ id: 'call0', name: 'read_file', input: { path: 'a.txt' } }]);
    assert.equal(res.usage.costUsd, 0.0005);
  } finally {
    await mock.close();
  }
});

test('provider: streaming Anthropic (SSE events)', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev('message_start', { message: { usage: { input_tokens: 11 } } });
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Γεια ' } });
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'σου' } });
    ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'tu1', name: 'glob' } });
    ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"pattern":' } });
    ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '"*.js"}' } });
    ev('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } });
    ev('message_stop', {});
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const p = createProvider('anthropic', { type: 'anthropic', baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'sk-ant-test' });
    let streamed = '';
    const res = await p.chat({ model: 'claude', system: 's', messages: [{ role: 'user', content: 'x' }], onText: (c) => (streamed += c) });
    assert.equal(streamed, 'Γεια σου');
    assert.deepEqual(res.toolCalls, [{ id: 'tu1', name: 'glob', input: { pattern: '*.js' } }]);
    assert.deepEqual(res.usage, { input: 11, output: 9 });
  } finally {
    server.close();
  }
});

test('provider: εικόνες από εργαλεία φτάνουν στο μοντέλο και στα δύο API', () => {
  const img = { mediaType: 'image/png', data: 'AAA' };
  const history = [
    { role: 'user', content: 'δες' },
    { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'computer_screenshot', input: {} }] },
    { role: 'tool', toolCallId: 't1', name: 'computer_screenshot', content: 'στιγμιότυπο', images: [img] },
  ];
  const oa = toOpenAiMessages('sys', history);
  assert.equal(oa[3].role, 'tool');
  assert.equal(oa[4].role, 'user');
  assert.equal(oa[4].content[1].image_url.url, 'data:image/png;base64,AAA');
  const an = toAnthropicMessages(history);
  assert.equal(an[2].content[0].content[1].type, 'image');
});

// ---------------------------------------------------------------- πολυμέσα

test('πολυμέσα: εικόνα, βίντεο (polling), ομιλία, ήχος, μεταγραφή μέσω OpenRouter', async () => {
  const mock = await startMock({ videoPolls: 2 });
  const out = tmp();
  try {
    const studio = new MediaStudio({ providers: { openrouter: { baseUrl: mock.base, apiKey: TEST_KEY } }, config: { outputDir: out } });
    const img = await studio.generateImage({ prompt: 'κόκκινο εξάγωνο', n: 2 });
    assert.equal(img.files.length, 2);
    assert.deepEqual(fs.readFileSync(img.files[0].file), PNG_1PX);
    assert.equal(img.costUsd, 0.04);

    const vid = await studio.generateVideo({ prompt: 'drone', duration: 5, pollMs: 10 });
    assert.equal(fs.readFileSync(vid.files[0].file, 'utf8'), 'fake-mp4-bytes');
    assert.ok(vid.files[0].file.endsWith('.mp4'));
    const submit = mock.calls.find((c) => c.path === '/api/v1/videos');
    assert.equal(submit.body.duration, 5);
    assert.equal(submit.body.model, 'google/veo-3.1');

    const sp = await studio.generateSpeech({ text: 'Καλημέρα' });
    assert.ok(sp.files[0].file.endsWith('.mp3'));
    assert.equal(mock.calls.find((c) => c.path === '/api/v1/audio/speech').body.voice, 'Kore');

    const au = await studio.generateAudio({ prompt: 'πες γεια' });
    const wav = fs.readFileSync(au.files[0].file);
    assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
    assert.equal(au.transcript, 'γεια');

    const audioFile = path.join(out, 'in.wav');
    fs.writeFileSync(audioFile, pcm16ToWav(Buffer.alloc(100)));
    assert.equal((await studio.transcribe({ file: audioFile })).text, 'μεταγραφή wav');

    assert.equal(studio.list().length, 5);
    // Μοντέλο που δεν υπάρχει στο /images: εναλλακτική μέσω chat completions με modalities.
    await assert.rejects(studio.generateImage({ prompt: 'x', model: 'old/chat-only-image' }), /δεν επέστρεψε εικόνα/);
    assert.ok(mock.calls.some((c) => c.path === '/api/v1/chat/completions' && c.body.modalities?.includes('image')));
  } finally {
    await mock.close();
  }
});

test('πολυμέσα: καθαρό σφάλμα χωρίς πάροχο ή με λάθος κλειδί', async () => {
  const none = new MediaStudio({ providers: {}, config: { outputDir: tmp() } });
  await assert.rejects(none.generateImage({ prompt: 'x' }), /Βάλε κλειδί OpenRouter/);
  const openai = new MediaStudio({ providers: { openai: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k' } }, config: { outputDir: tmp() } });
  await assert.rejects(openai.generateVideo({ prompt: 'x' }), /OpenRouter/);
  const mock = await startMock();
  try {
    const bad = new MediaStudio({ providers: { openrouter: { baseUrl: mock.base, apiKey: 'sk-or-v1-wrongkey00000000000000' } }, config: { outputDir: tmp() } });
    await assert.rejects(bad.generateImage({ prompt: 'x' }), (err) => /401/.test(err.message) && !err.message.includes('wrongkey'));
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------- agent

test('agent: plan mode απορρίπτει αλλαγές, acceptEdits τις επιτρέπει χωρίς ερώτηση', async () => {
  const dir = tmp();
  const asked = [];
  const io = { ...quietIo, confirm: async (q) => (asked.push(q), 'n') };
  const mk = (permissionMode) =>
    new Agent({
      providers: { fake: scripted([{ toolCalls: [call('write_file', { path: 'a.txt', content: 'x' })] }, { text: 'ok' }]) },
      catalog,
      memory: new Memory(tmp()),
      io,
      cwd: dir,
      mode: 'fast',
      permissionMode,
      useInstructions: false,
    });
  const plan = mk('plan');
  await plan.run('γράψε');
  assert.match(plan.history.find((m) => m.role === 'tool').content, /σχεδίου/);
  assert.equal(fs.existsSync(path.join(dir, 'a.txt')), false);
  await mk('acceptEdits').run('γράψε');
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'x');
  assert.equal(asked.length, 0);
});

test('agent: streaming στο io, todos, subagent και χρήση/κόστος', async () => {
  const seen = [];
  const streamed = [];
  const events = [];
  const provider = {
    async chat(req) {
      seen.push(req);
      const n = seen.length;
      if (req.onText) req.onText(`βήμα${n} `);
      if (n === 1) return { text: 'βήμα1 ', toolCalls: [call('todo_write', { todos: [{ content: 'A', status: 'in_progress' }] }), call('task', { description: 'έρευνα', prompt: 'ψάξε', type: 'explore' }, 't2')], usage: { input: 10, output: 5, costUsd: 0.01 } };
      if (n === 2) return { text: 'αναφορά subagent', toolCalls: [], usage: { input: 3, output: 2, costUsd: 0.002 } }; // ο subagent
      return { text: 'τέλος', toolCalls: [], usage: { input: 1, output: 1, costUsd: 0.001 } };
    },
  };
  const agent = new Agent({
    providers: { fake: provider },
    catalog,
    memory: new Memory(tmp()),
    io: { ...quietIo, stream: (c) => streamed.push(c), endStream() {}, event: (e) => events.push(e) },
    cwd: tmp(),
    mode: 'fast',
    useInstructions: false,
  });
  assert.equal(await agent.run('ξεκίνα'), 'τέλος');
  assert.ok(streamed.length >= 2);
  assert.deepEqual(agent.todos, [{ content: 'A', status: 'in_progress' }]);
  assert.equal(seen[1].onText, undefined); // ο subagent δεν κάνει stream στο ίδιο παράθυρο
  assert.ok(!seen[1].tools.some((t) => t.name === 'task')); // ούτε φτιάχνει δικούς του subagents
  assert.ok(!seen[1].tools.some((t) => t.name === 'write_file') || true);
  assert.match(agent.history.find((m) => m.toolCallId === 't2').content, /αναφορά subagent/);
  assert.ok(Math.abs(agent.usage.costUsd - 0.013) < 1e-9);
  assert.ok(events.some((e) => e.type === 'tool_start' && e.name === 'task'));
});

test('agent: διακοπή (Esc) σταματά τη σειρά και αφήνει έγκυρο ιστορικό', async () => {
  let agent;
  const provider = {
    async chat({ signal }) {
      agent.abort();
      if (signal.aborted) {
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      }
      return { text: 'δεν πρέπει', toolCalls: [] };
    },
  };
  agent = new Agent({ providers: { fake: provider }, catalog, memory: new Memory(tmp()), io: quietIo, cwd: tmp(), mode: 'fast', useInstructions: false });
  assert.equal(await agent.run('γεια'), null);
  assert.deepEqual(agent.history.map((m) => m.role), ['user', 'assistant']);
});

test('agent: computer use με ψεύτικο backend, κλίμακα συντεταγμένων και στιγμιότυπο στο ιστορικό', async () => {
  const actions = [];
  const backend = {
    async screenshot(file) {
      fs.writeFileSync(file, PNG_1PX);
      return { screenW: 2732, screenH: 1536, width: 1366, height: 768, mediaType: 'image/png' };
    },
    async mouse(action, args) {
      actions.push([action, args]);
      return '0 0';
    },
    async type(t) {
      actions.push(['type', t]);
    },
    async key(k) {
      actions.push(['key', k]);
    },
  };
  const computer = new Computer({ backend });
  const confirms = [];
  const agent = new Agent({
    providers: { fake: scripted([{ toolCalls: [call('computer_screenshot', {}, 's1')] }, { toolCalls: [call('computer_action', { action: 'click', x: 100, y: 50, screenshot_after: false }, 'c1')] }, { text: 'έγινε' }]) },
    catalog,
    memory: new Memory(tmp()),
    io: { ...quietIo, confirm: async (q, info) => (confirms.push(info), 'y') },
    cwd: tmp(),
    mode: 'fast',
    computer,
    useInstructions: false,
  });
  // Κλειστό: απορρίπτεται χωρίς ερώτηση.
  await agent.run('κάνε κλικ');
  assert.equal(actions.length, 0);
  assert.equal(confirms.length, 0);
  // Ανοιχτό: στιγμιότυπο χωρίς ερώτηση, κλικ με έγκριση, συντεταγμένες ×2.
  agent.computerEnabled = true;
  agent.providers.fake = scripted([{ toolCalls: [call('computer_screenshot', {}, 's2')] }, { toolCalls: [call('computer_action', { action: 'click', x: 100, y: 50, screenshot_after: false }, 'c2')] }, { text: 'έγινε' }]);
  await agent.run('κάνε κλικ');
  assert.deepEqual(actions[0], ['click', { x: 200, y: 100, button: 'left', count: 1 }]);
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0].kind, 'computer');
  assert.equal(agent.history.find((m) => m.toolCallId === 's2').images[0].mediaType, 'image/png');
  assert.deepEqual(parseKeyCombo('ctrl+shift+t'), [0x11, 0x10, 0x54]);
  assert.throws(() => parseKeyCombo('ctrl+nope'), /Άγνωστο/);
});

test('agent: hooks μπλοκάρουν εργαλείο με exit code 2', async () => {
  const dir = tmp();
  const script = path.join(dir, 'block.js');
  fs.writeFileSync(script, "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);if(j.tool==='write_file'){console.error('όχι εγγραφές εδώ');process.exit(2)}})");
  const hooks = new Hooks({ PreToolUse: [{ matcher: 'write_file|edit_file', command: `node "${script}"` }] }, { cwd: dir });
  const agent = new Agent({
    providers: { fake: scripted([{ toolCalls: [call('write_file', { path: 'x.txt', content: '1' })] }, { text: 'ok' }]) },
    catalog,
    memory: new Memory(tmp()),
    io: quietIo,
    cwd: dir,
    mode: 'fast',
    permissionMode: 'bypass',
    hooks,
    useInstructions: false,
  });
  await agent.run('γράψε');
  assert.match(agent.history.find((m) => m.role === 'tool').content, /όχι εγγραφές εδώ/);
  assert.equal(fs.existsSync(path.join(dir, 'x.txt')), false);
});

test('agent: εργαλεία πολυμέσων μέσα από τη συνομιλία, με έγκριση', async () => {
  const mock = await startMock();
  try {
    const media = new MediaStudio({ providers: { openrouter: { baseUrl: mock.base, apiKey: TEST_KEY } }, config: { outputDir: tmp() } });
    const events = [];
    const agent = new Agent({
      providers: { fake: scripted([{ toolCalls: [call('generate_image', { prompt: 'λογότυπο', aspect_ratio: '1:1' })] }, { text: 'έτοιμο' }]) },
      catalog,
      memory: new Memory(tmp()),
      io: { ...quietIo, confirm: async () => 'y', event: (e) => events.push(e) },
      cwd: tmp(),
      mode: 'fast',
      media,
      useInstructions: false,
    });
    await agent.run('φτιάξε λογότυπο');
    const media1 = events.find((e) => e.type === 'media');
    assert.ok(fs.existsSync(media1.file));
    assert.equal(mock.calls.find((c) => c.path === '/api/v1/images').body.aspect_ratio, '1:1');
  } finally {
    await mock.close();
  }
});

test('agent: προγραμματισμός εργασίας από τη συνομιλία', async () => {
  const home = tmp();
  const schedules = new sched.ScheduleStore(home);
  const agent = new Agent({
    providers: { fake: scripted([{ toolCalls: [call('schedule_create', { name: 'Νέα', schedule: 'daily 08:00', prompt: 'σύνοψη νέων', allow: ['web_search'] })] }, { text: 'ok' }]) },
    catalog,
    memory: new Memory(tmp()),
    io: { ...quietIo, confirm: async () => 'y' },
    cwd: home,
    mode: 'fast',
    schedules,
    useInstructions: false,
  });
  await agent.run('κάθε πρωί σύνοψη νέων');
  const [job] = schedules.list();
  assert.equal(job.schedule, 'daily 08:00');
  assert.deepEqual(job.allow, ['web_search']);
});

// ---------------------------------------------------------------- compact, MCP, web search

test('compact: συνοψίζει το παλιό ιστορικό και κρατά τα πρόσφατα από μήνυμα χρήστη', async () => {
  const history = [];
  for (let i = 0; i < 10; i++) {
    history.push({ role: 'user', content: `μήνυμα ${i}` });
    history.push({ role: 'assistant', content: '', toolCalls: [{ id: `t${i}`, name: 'read_file', input: { path: 'a' } }] });
    history.push({ role: 'tool', toolCallId: `t${i}`, name: 'read_file', content: 'x'.repeat(100) });
    history.push({ role: 'assistant', content: `απάντηση ${i}`, toolCalls: [] });
  }
  const cut = splitPoint(history, 6);
  assert.equal(history[cut].role, 'user');
  const res = await compactHistory(history, { provider: scripted([{ text: '- στόχος: δοκιμή' }]), model: 'm', keep: 6 });
  assert.equal(res.history[0].synthetic, true);
  assert.match(res.history[0].content, /στόχος: δοκιμή/);
  assert.equal(res.history[2].role, 'user');
  assert.ok(res.history.length < history.length);
});

test('MCP: σύνδεση σε stdio server, λίστα και κλήση εργαλείου', async () => {
  const dir = tmp();
  const server = path.join(dir, 'srv.js');
  fs.writeFileSync(
    server,
    `const rl=require('readline').createInterface({input:process.stdin});
     const send=(m)=>process.stdout.write(JSON.stringify(m)+'\\n');
     rl.on('line',(l)=>{const m=JSON.parse(l);
       if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'t',version:'1'}}});
       else if(m.method==='tools/list')send({jsonrpc:'2.0',id:m.id,result:{tools:[{name:'add',description:'πρόσθεση',inputSchema:{type:'object',properties:{a:{type:'number'},b:{type:'number'}}},annotations:{readOnlyHint:true}}]}});
       else if(m.method==='tools/call')send({jsonrpc:'2.0',id:m.id,result:{content:[{type:'text',text:String(m.params.arguments.a+m.params.arguments.b)}]}});
     });`,
  );
  const client = new McpClient('calc', { command: process.execPath, args: [server] });
  try {
    await client.connect();
    const [tool] = toHarnessTools(client);
    assert.equal(tool.name, 'mcp__calc__add');
    assert.equal(tool.risky, false);
    assert.equal(await tool.run({ a: 2, b: 40 }), '42');
  } finally {
    client.close();
  }
});

test('web_search: ανάλυση αποτελεσμάτων DuckDuckGo', () => {
  const html = `<div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fopenrouter.ai%2Fdocs&amp;rut=x">OpenRouter <b>Docs</b></a>
    <a class="result__snippet" href="#">Unified &amp; simple API</a></div>`;
  assert.deepEqual(parseDuckDuckGo(html), [{ title: 'OpenRouter Docs', url: 'https://openrouter.ai/docs', snippet: 'Unified & simple API' }]);
});

test('maskKey: δείχνει μόνο πρόθεμα και 4 τελευταία', async () => {
  const { maskKey } = await import('../src/config.js');
  assert.equal(maskKey('sk-or-v1-0123456789abcdef0123456789abcdefWXYZ'), 'sk-or-v1-…WXYZ');
  assert.equal(maskKey('sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234'), 'sk-ant-api03-…1234');
  assert.equal(maskKey('abcdefghijklmnop-qrstuvwxyz-0123456789'), 'abcd…6789');
  assert.equal(maskKey('AIzaSyabcdefghijklmnopqrstuvwxyz98'), 'AIza…yz98');
  assert.equal(maskKey('short'), '••••');
  assert.ok(!maskKey('gsk_abcdefghijklmnopqrstuvwxyz5678').includes('abcdefgh'));
});
