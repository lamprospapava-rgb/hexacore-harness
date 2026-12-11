import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Προσωρινός φάκελος δεδομένων: ο server και αυτό το test βλέπουν τις ίδιες προτάσεις, τίποτα άλλο.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-srv-'));
process.env.HARNESS_HOME = home;

let child;
let base;

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const post = (route, body, headers = { 'content-type': 'application/json' }) =>
  fetch(`${base}${route}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });


before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: home, // ώστε να μη διαβαστεί το harness.config.json του project
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_API_KEY$/.test(k))), HARNESS_HOME: home, HARNESS_PORT: String(port) },
    stdio: 'ignore',
    windowsHide: true,
  });
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${base}/api/status`)).ok) return;
    } catch {
      // ο server ακόμα ξεκινά
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Ο server δεν ξεκίνησε.');
});

after(() => child?.kill());

test('δημόσια έκδοση: δεν υπάρχει RSI', async () => {
  assert.equal((await fetch(`${base}/api/rsi`)).status, 404);
  assert.equal((await post('/api/rsi/apply', { id: 'x', approve: true })).status, 404);
  assert.ok(!fs.existsSync(path.join(ROOT, 'src', 'rsi.js')));
});

test('API keys: λίστα με μάσκα και διαγραφή από την αποθήκευση', async () => {
  const key = 'sk-or-v1-0123456789abcdef0123456789abcdefWXYZ';
  assert.equal((await post('/api/key', { provider: 'openrouter', key })).status, 200);

  const listRes = await fetch(`${base}/api/keys`);
  const listText = await listRes.text();
  assert.ok(!listText.includes(key), 'ολόκληρο το κλειδί δεν πρέπει να εμφανίζεται');
  assert.ok(!listText.includes('0123456789abcdef'), 'ούτε η μέση του');
  const entry = JSON.parse(listText).keys.find((k) => k.provider === 'openrouter' && k.source === 'settings');
  assert.equal(entry.masked, 'sk-or-v1-…WXYZ');
  assert.equal(entry.deletable, true);
  assert.ok(!(await (await fetch(`${base}/api/status`)).text()).includes(key));

  const del = await post('/api/key/delete', { provider: 'openrouter' });
  assert.equal(del.status, 200);
  assert.ok(!(await del.text()).includes(key));
  const after = (await (await fetch(`${base}/api/keys`)).json()).keys;
  assert.ok(!after.some((k) => k.provider === 'openrouter' && k.source === 'settings'));
  const stored = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(stored.apiKeys?.openrouter, undefined);
  assert.ok(!(await (await fetch(`${base}/api/status`)).json()).providers.includes('openrouter'));

  assert.equal((await post('/api/key/delete', { provider: 'openrouter' })).status, 404);
  assert.equal((await post('/api/key/delete', { provider: '../x' })).status, 400);
});

test('εκκίνηση: δεύτερος server ίδιας έκδοσης κλείνει ήσυχα και αφήνει τον πρώτο', async () => {
  const st = await (await fetch(`${base}/api/status`)).json();
  assert.match(st.build, /^[0-9a-f]{12}$/);
  assert.equal(st.stale, false);
  const port = new URL(base).port;
  const second = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: home,
    env: { ...process.env, HARNESS_HOME: home, HARNESS_PORT: port, HARNESS_NO_SCHEDULER: '1' },
    stdio: 'ignore',
    windowsHide: true,
  });
  const code = await new Promise((r) => second.on('exit', r));
  assert.equal(code, 0);
  assert.equal((await (await fetch(`${base}/api/status`)).json()).build, st.build);
});
