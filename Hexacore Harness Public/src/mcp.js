// MCP client (Model Context Protocol, stdio). Φέρνει εργαλεία από εξωτερικούς servers στον agent,
// π.χ. έναν δικό σου MCP server. Ρύθμιση στο config, όπως στο Claude:
//   "mcpServers": { "notes": { "command": "node", "args": ["C:/.../mcp-server.js"], "env": {} } }
import { spawn } from 'node:child_process';
import { redact } from './redact.js';

const PROTOCOL = '2025-06-18';

function quoteWin(arg) {
  return /[\s"&|<>^]/.test(arg) ? `"${String(arg).replace(/"/g, '\\"')}"` : arg;
}

export class McpClient {
  constructor(name, { command, args = [], env = {}, cwd, timeoutMs = 60_000 }) {
    this.name = name;
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    this.tools = [];
  }

  async connect() {
    const win = process.platform === 'win32';
    const cmd = win ? [this.command, ...this.args].map(quoteWin).join(' ') : this.command;
    this.child = spawn(cmd, win ? [] : this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: win, // για npx.cmd κ.λπ.
    });
    this.child.stdout.on('data', (d) => this.#onData(d));
    this.child.stderr.on('data', (d) => {
      this.stderr = (this.stderr + d.toString('utf8')).slice(-4000);
    });
    this.child.on('exit', (code) => {
      for (const { reject } of this.pending.values()) reject(new Error(`Ο MCP server "${this.name}" τερμάτισε (κωδικός ${code}). ${redact(this.stderr.slice(-500))}`));
      this.pending.clear();
      this.closed = true;
    });
    this.child.on('error', (err) => {
      for (const { reject } of this.pending.values()) reject(err);
      this.pending.clear();
      this.closed = true;
    });
    const init = await this.request('initialize', {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'hexacore-harness', version: '2.0.0' },
    });
    this.serverInfo = init.serverInfo;
    this.notify('notifications/initialized', {});
    const tools = [];
    let cursor;
    for (let page = 0; page < 20; page++) {
      const res = await this.request('tools/list', cursor ? { cursor } : {});
      tools.push(...(res.tools ?? []));
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    this.tools = tools;
    return tools;
  }

  #onData(chunk) {
    this.buffer += chunk.toString('utf8');
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // μη-JSON έξοδος του server
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`MCP ${this.name}: ${msg.error.message ?? JSON.stringify(msg.error)}`));
        else resolve(msg.result ?? {});
      } else if (msg.id !== undefined && msg.method) {
        // Αίτημα από τον server (π.χ. sampling, roots): δεν υποστηρίζεται, απαντάμε με σφάλμα.
        this.#send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported by hexacore-harness' } });
      }
    }
  }

  #send(obj) {
    if (this.closed) throw new Error(`Ο MCP server "${this.name}" δεν τρέχει.`);
    this.child.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method, params, timeoutMs = this.timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${this.name}: timeout στο ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.#send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params) {
    this.#send({ jsonrpc: '2.0', method, params });
  }

  async callTool(name, args) {
    const res = await this.request('tools/call', { name, arguments: args ?? {} }, 300_000);
    const texts = [];
    const images = [];
    for (const c of res.content ?? []) {
      if (c.type === 'text') texts.push(c.text);
      else if (c.type === 'image') images.push({ mediaType: c.mimeType, data: c.data });
      else if (c.type === 'resource') texts.push(c.resource?.text ?? `[resource ${c.resource?.uri}]`);
      else texts.push(JSON.stringify(c));
    }
    if (res.structuredContent && !texts.length) texts.push(JSON.stringify(res.structuredContent, null, 2));
    const content = texts.join('\n') || '(κενό αποτέλεσμα)';
    if (res.isError) throw new Error(content);
    return images.length ? { content, images } : content;
  }

  close() {
    try {
      this.child?.stdin.end();
      this.child?.kill();
    } catch {
      // ήδη κλειστό
    }
  }
}

const safeName = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);

// Μετατρέπει τα εργαλεία ενός MCP server σε εργαλεία του harness.
export function toHarnessTools(client) {
  return client.tools.map((t) => ({
    name: `mcp__${safeName(client.name)}__${safeName(t.name)}`.slice(0, 64),
    kind: 'mcp',
    risky: !t.annotations?.readOnlyHint,
    description: `[MCP ${client.name}] ${t.description ?? t.name}`.slice(0, 1024),
    parameters: t.inputSchema?.type === 'object' ? t.inputSchema : { type: 'object', properties: {} },
    describe: (args) => `${client.name}: ${t.name} ${JSON.stringify(args).slice(0, 120)}`,
    async run(args) {
      return client.callTool(t.name, args);
    },
  }));
}

// Ξεκινά όλους τους servers του config. Όσοι αποτύχουν αναφέρονται, δεν σταματούν τον agent.
export async function connectMcpServers(servers = {}, { log = () => {} } = {}) {
  const clients = [];
  const errors = [];
  await Promise.all(
    Object.entries(servers).map(async ([name, cfg]) => {
      if (cfg?.disabled) return;
      const client = new McpClient(name, cfg);
      try {
        await client.connect();
        clients.push(client);
        log(`MCP ${name}: ${client.tools.length} εργαλεία`);
      } catch (err) {
        client.close();
        errors.push({ name, error: redact(err.message) });
        log(`MCP ${name}: ${redact(err.message)}`);
      }
    }),
  );
  return { clients, tools: clients.flatMap(toHarnessTools), errors };
}
