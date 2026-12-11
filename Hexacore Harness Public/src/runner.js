// Συναρμολόγηση agent από τις ρυθμίσεις (κοινή για CLI, dashboard και προγραμματισμένες εργασίες)
// και headless εκτέλεση χωρίς άνθρωπο.
import { loadConfig, harnessHome } from './config.js';
import { createProvider } from './providers.js';
import { createClassifier } from './classifier.js';
import { Memory } from './memory.js';
import { Agent } from './agent.js';
import { MediaStudio } from './media.js';
import { Computer } from './computer.js';
import { ScheduleStore } from './scheduler.js';
import { Hooks } from './hooks.js';
import { connectMcpServers } from './mcp.js';
import { redact } from './redact.js';

// Οι MCP servers ξεκινούν μία φορά ανά διεργασία και μοιράζονται σε όλες τις συνεδρίες.
let mcpState = null;
export async function ensureMcp(cfg, { log = () => {} } = {}) {
  const key = JSON.stringify(cfg.mcpServers ?? {});
  if (mcpState?.key === key) return mcpState.result;
  mcpState?.result.clients.forEach((c) => c.close());
  const result = await connectMcpServers(cfg.mcpServers ?? {}, { log });
  mcpState = { key, result };
  return result;
}

export function closeMcp() {
  mcpState?.result.clients.forEach((c) => c.close());
  mcpState = null;
}

export function mcpStatus() {
  if (!mcpState) return [];
  const ok = mcpState.result.clients.map((c) => ({ name: c.name, ok: true, tools: c.tools.length }));
  const bad = mcpState.result.errors.map((e) => ({ name: e.name, ok: false, error: e.error }));
  return [...ok, ...bad];
}

export function buildProviders(cfg) {
  return Object.fromEntries(Object.entries(cfg.providers).map(([n, c]) => [n, createProvider(n, c)]));
}

// Φτιάχνει agent με όλα τα εργαλεία. Επιστρέφει null αν δεν υπάρχει κανένας provider.
export function createAgent({
  cfg = loadConfig(),
  io,
  cwd = process.cwd(),
  memory = new Memory(),
  mcpTools = [],
  permissionMode = null,
  headless = false,
  persist = true,
  source = 'chat',
  extraAllow = [],
  modelId = null,
  sessionAllowed = null,
} = {}) {
  if (!Object.keys(cfg.providers).length) return null;
  const providers = buildProviders(cfg);
  const media = new MediaStudio({ providers: cfg.providers, config: cfg.media });
  const agent = new Agent({
    providers,
    catalog: cfg.catalog,
    memory,
    io,
    cwd,
    mode: cfg.defaults.mode ?? 'auto',
    permissionMode: permissionMode ?? cfg.defaults.permissionMode ?? 'default',
    permissions: { allow: [...(cfg.permissions.allow ?? []), ...extraAllow], deny: cfg.permissions.deny ?? [] },
    classifier: cfg.classifier && createClassifier(cfg.classifier),
    media,
    computer: cfg.defaults.computerUse === false ? null : new Computer(),
    computerEnabled: false, // ανοίγει μόνο ρητά, ανά συνεδρία
    schedules: new ScheduleStore(harnessHome()),
    extraTools: mcpTools,
    hooks: Object.keys(cfg.hooks ?? {}).length ? new Hooks(cfg.hooks, { cwd, log: (t) => io.log(t) }) : null,
    headless,
    persist,
    source,
    sessionAllowed,
  });
  if (modelId) {
    const hit = findModel(cfg.catalog, modelId);
    if (!hit) throw new Error(`Το μοντέλο "${modelId}" δεν υπάρχει στον κατάλογο.`);
    agent.modelOverride = hit;
  }
  return agent;
}

// Δέχεται "model" ή "provider/model".
export function findModel(catalog, id) {
  return catalog.find((m) => m.model === id) ?? catalog.find((m) => `${m.provider}/${m.model}` === id) ?? null;
}

// Εκτελεί ένα prompt χωρίς άνθρωπο. Ό,τι θέλει έγκριση και δεν επιτρέπεται ρητά απορρίπτεται.
export async function runHeadless({ prompt, cwd, model = null, permissionMode = 'default', allow = [], signal, source = 'schedule', onEvent = () => {}, mcp = true } = {}) {
  const cfg = loadConfig();
  const lines = [];
  const stamp = () => new Date().toISOString().slice(11, 19);
  const io = {
    print: (t) => lines.push(`[${stamp()}] ${t}`),
    log: (t) => lines.push(`[${stamp()}] ${String(t).trim()}`),
    confirm: async (q) => {
      lines.push(`[${stamp()}] ✗ απορρίφθηκε (χωρίς άνθρωπο): ${q}`);
      return 'n';
    },
    event: onEvent,
  };
  const mcpTools = mcp ? (await ensureMcp(cfg, { log: io.log })).tools : [];
  const agent = createAgent({ cfg, io, cwd, mcpTools, permissionMode, headless: true, persist: true, source, extraAllow: allow, modelId: model });
  if (!agent) return { status: 'error', text: 'Δεν υπάρχει API key.', transcript: '' };
  if (signal) signal.addEventListener('abort', () => agent.abort(), { once: true });
  let text = null;
  let status = 'ok';
  try {
    text = await agent.run(prompt);
    if (text === null) status = signal?.aborted ? 'timeout' : 'error';
  } catch (err) {
    status = 'error';
    lines.push(`Σφάλμα: ${err.message}`);
  }
  return {
    status,
    text: text ?? lines.filter((l) => l.includes('⚠')).slice(-3).join('\n'),
    transcript: redact(lines.join('\n')),
    costUsd: agent.usage.costUsd,
    sessionId: agent.sessionId,
  };
}
