import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// Απομονώνει τον φάκελο ρυθμίσεων πριν φορτωθούν τα modules που τον διαβάζουν.
process.env.HARNESS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-fix-'));
const { buildTools, isSecretPath, runShell } = await import('../src/tools.js');
const { Memory } = await import('../src/memory.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'harness-fixtest-'));
const tool = (name) => buildTools().find((t) => t.name === name);

test('ασφάλεια: το harness.config.json του φακέλου είναι μυστικό', () => {
  assert.equal(isSecretPath(path.join(tmp(), 'harness.config.json')), true);
  // Ένα κανονικό αρχείο με παρόμοιο όνομα μένει διαθέσιμο.
  assert.equal(isSecretPath(path.join(tmp(), 'harness.config.example.json')), false);
});

test('shell: timeout δεν κρέμεται όταν το παιδί κρατά ανοιχτή την έξοδο', async () => {
  const dir = tmp();
  const script = path.join(dir, 'spawn-child.mjs');
  // Το script ξεκινά ένα εγγονό που κληρονομεί την έξοδο και μένει ζωντανό.
  fs.writeFileSync(
    script,
    "import { spawn } from 'node:child_process';\n" +
      "spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { stdio: 'inherit' });\n" +
      'setTimeout(() => {}, 30000);\n',
  );
  const started = Date.now();
  const out = await runShell(`node "${script}"`, { cwd: dir, timeoutMs: 1500 });
  assert.match(out, /timeout μετά από/);
  assert.ok(Date.now() - started < 8000, `άργησε ${Date.now() - started} ms`);
});

test('shell: κανονική εντολή επιστρέφει έξοδο και κωδικό', async () => {
  const out = await runShell('node -e "console.log(40+2)"', { cwd: tmp(), timeoutMs: 20_000 });
  assert.match(out, /42/);
  assert.match(out, /exit code: 0/);
});

test('web_fetch: μεγάλη σελίδα κόβεται στο όριο', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('a'.repeat(3_000_000));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const out = await tool('web_fetch').run({ url: `http://127.0.0.1:${port}/` });
    assert.match(out, /κομμένο/);
    assert.ok(out.length < 2_100_000, `μήκος ${out.length}`);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('μνήμη: όνομα με αλλαγή γραμμής δεν σπάει το frontmatter', () => {
  const m = new Memory(tmp());
  m.save({ name: 'Πρώτη γραμμή\nδεύτερη', description: 'περιγραφή\nσε δύο γραμμές', type: 'user', content: 'κείμενο' });
  const [saved] = m.list();
  assert.equal(saved.name, 'Πρώτη γραμμή δεύτερη');
  assert.equal(saved.description, 'περιγραφή σε δύο γραμμές');
  assert.equal(saved.body, 'κείμενο');
});
