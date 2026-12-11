// Φορτώνει providers και τον κατάλογο μοντέλων.
// Πηγές: περιβάλλον (API keys) + ρυθμίσεις: harness.config.json (φάκελος εργασίας) και ~/.harness/config.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inferTier, tierFromParams } from './router.js';
import { DEFAULT_CLASSIFIER } from './classifier.js';
import { loadBenchmarks, findBenchmark, tierFromScore, parseCustomBenchmark, CUSTOM_THRESHOLDS } from './benchmarks.js';

// Υπολογίζεται κάθε φορά (όχι μία φορά στη φόρτωση), ώστε να αλλάζει με το περιβάλλον στα tests.
export function harnessHome() {
  // Το || (όχι ??): μια κενή μεταβλητή δεν πρέπει να δείχνει στον τρέχοντα φάκελο.
  return process.env.HARNESS_HOME || path.join(os.homedir(), '.harness');
}
export const HARNESS_HOME = harnessHome();

const TIERS = ['fast', 'balanced', 'strong'];

// Δεν υπάρχει προεπιλεγμένος κατάλογος: ο agent χρησιμοποιεί μόνο τα μοντέλα που πρόσθεσες
// (Ρυθμίσεις → Μοντέλα, ή "models" στο harness.config.json / ~/.harness/config.json).

// Οι βασικοί providers ενεργοποιούνται μόνο αν υπάρχει το αντίστοιχο env var ή κλειδί στις ρυθμίσεις.
const ENV_PROVIDERS = [
  { name: 'anthropic', env: 'ANTHROPIC_API_KEY', type: 'anthropic', baseUrl: 'https://api.anthropic.com' },
  { name: 'openai', env: 'OPENAI_API_KEY', type: 'openai', baseUrl: 'https://api.openai.com/v1' },
  { name: 'openrouter', env: 'OPENROUTER_API_KEY', type: 'openai', baseUrl: 'https://openrouter.ai/api/v1' },
  { name: 'groq', env: 'GROQ_API_KEY', type: 'openai', baseUrl: 'https://api.groq.com/openai/v1' },
  { name: 'deepseek', env: 'DEEPSEEK_API_KEY', type: 'openai', baseUrl: 'https://api.deepseek.com/v1' },
  { name: 'gemini', env: 'GEMINI_API_KEY', type: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { name: 'ollama', env: 'OLLAMA_URL', type: 'openai', baseUrl: 'http://localhost:11434/v1', optionalKey: true },
];

export const KEY_PROVIDERS = ENV_PROVIDERS.filter((p) => !p.optionalKey).map((p) => p.name);

const homeFile = () => path.join(harnessHome(), 'config.json');
const projectFile = () => path.join(process.cwd(), 'harness.config.json');

function readJsonFile(file) {
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Μη έγκυρο JSON στο ${file}: ${err.message}`);
  }
}

function writeHomeConfig(data) {
  fs.mkdirSync(harnessHome(), { recursive: true });
  fs.writeFileSync(homeFile(), JSON.stringify(data, null, 2) + '\n', 'utf8');
}

// Συγχωνεύει το harness.config.json του φακέλου εργασίας με το ~/.harness/config.json.
// Το αρχείο του φακέλου υπερισχύει σε κοινά πεδία· τα μοντέλα και των δύο ισχύουν.
function readUserConfig() {
  const project = readJsonFile(projectFile());
  const home = readJsonFile(homeFile());
  const file = [projectFile(), homeFile()].find((f) => fs.existsSync(f)) ?? null;
  return {
    file,
    data: {
      ...home,
      ...project,
      providers: { ...home.providers, ...project.providers },
      apiKeys: { ...home.apiKeys, ...project.apiKeys },
      defaults: { ...home.defaults, ...project.defaults },
      models: [...(project.models ?? []), ...(home.models ?? [])],
      media: { ...home.media, ...project.media },
      mcpServers: { ...home.mcpServers, ...project.mcpServers },
      hooks: { ...home.hooks, ...project.hooks },
      permissions: {
        allow: [...(home.permissions?.allow ?? []), ...(project.permissions?.allow ?? [])],
        deny: [...(home.permissions?.deny ?? []), ...(project.permissions?.deny ?? [])],
      },
    },
  };
}

// Διαβάζει μόνο το ~/.harness/config.json (για τις Ρυθμίσεις του dashboard).
export function readHomeConfig() {
  return readJsonFile(homeFile());
}

// Αλλάζει το ~/.harness/config.json με μια συνάρτηση, κρατώντας ό,τι άλλο υπάρχει.
export function updateHomeConfig(fn) {
  const data = readJsonFile(homeFile());
  const next = fn(data) ?? data;
  writeHomeConfig(next);
  return next;
}

export const homeConfigFile = () => homeFile();

// Αποθηκεύει κλειδί στο ~/.harness/config.json (στο "apiKeys"), διατηρώντας τα υπόλοιπα.
export function saveApiKey(name, key) {
  const data = readJsonFile(homeFile());
  data.apiKeys = { ...(data.apiKeys ?? {}), [name]: key };
  writeHomeConfig(data);
  return homeFile();
}

// Μάσκα κλειδιού για εμφάνιση: "sk-or-v1-…abcd". Ποτέ ολόκληρο το κλειδί.
export function maskKey(key) {
  const k = String(key ?? '').trim();
  if (k.length < 16) return '••••';
  // Μόνο ένα σύντομο, γνωστό πρόθεμα (π.χ. "sk-or-v1-"), αλλιώς οι 4 πρώτοι χαρακτήρες.
  const m = k.match(/^[a-z]+(?:-[a-z0-9]+){0,2}-/i)?.[0];
  const prefix = m && m.length <= 13 && m.length <= k.length - 12 ? m : k.slice(0, 4);
  return `${prefix}…${k.slice(-4)}`;
}

// Τα κλειδιά που έχουν αποθηκευτεί ή βρεθεί, με μάσκα και πηγή.
// source: "settings" (~/.harness/config.json, διαγράφεται), "project" (harness.config.json), "env" (μεταβλητή περιβάλλοντος).
export function listApiKeys(env = process.env) {
  const home = readJsonFile(homeFile()).apiKeys ?? {};
  const project = readJsonFile(projectFile()).apiKeys ?? {};
  const out = [];
  for (const p of ENV_PROVIDERS) {
    if (p.optionalKey) continue;
    const sources = [];
    if (env[p.env]) sources.push({ source: 'env', key: env[p.env], where: p.env });
    if (project[p.name]) sources.push({ source: 'project', key: project[p.name], where: projectFile() });
    if (home[p.name]) sources.push({ source: 'settings', key: home[p.name], where: homeFile() });
    sources.forEach((s, i) =>
      out.push({ provider: p.name, masked: maskKey(s.key), source: s.source, where: s.where, active: i === 0, deletable: s.source === 'settings' })
    );
  }
  return out;
}

// Διαγράφει το κλειδί ενός παρόχου από το ~/.harness/config.json. Επιστρέφει true αν υπήρχε.
export function deleteApiKey(name) {
  const data = readJsonFile(homeFile());
  if (!data.apiKeys || !Object.hasOwn(data.apiKeys, name)) return false;
  const { [name]: _removed, ...rest } = data.apiKeys;
  data.apiKeys = rest;
  writeHomeConfig(data);
  return true;
}

// Μοντέλα που πρόσθεσε ο χρήστης από τις Ρυθμίσεις (στο ~/.harness/config.json, πεδίο "models").
export function listUserModels() {
  return readJsonFile(homeFile()).models ?? [];
}

// Προαιρετικός αριθμός από τον χρήστη (δέχεται και κόμμα). Κενό → undefined.
function optionalNumber(value, label, { allowZero }) {
  if (value === undefined || value === null || String(value).trim() === '') return undefined;
  const n = Number(String(value).trim().replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) throw new Error(`Άκυρη τιμή στο πεδίο "${label}".`);
  return n;
}

export function addUserModel({ provider, model, tier, benchmark, params, price }) {
  if (!model) throw new Error('Λείπει το όνομα μοντέλου.');
  // Χωρίς βαθμίδα ή με "auto": ο router την υπολογίζει από το όνομα του μοντέλου.
  const explicit = !!tier && tier !== 'auto';
  if (explicit && !TIERS.includes(tier)) {
    throw new Error(`Άκυρη βαθμίδα "${tier}". Επιτρέπονται: auto, ${TIERS.join(', ')}`);
  }
  const data = readJsonFile(homeFile());
  const models = (data.models ?? []).filter((m) => !(m.provider === provider && m.model === model));
  const entry = explicit ? { provider, model, tier } : { provider, model };
  if (benchmark) entry.benchmark = parseCustomBenchmark(benchmark);
  const billions = optionalNumber(params, 'παράμετροι', { allowZero: false });
  if (billions !== undefined) entry.params = billions;
  const cost = optionalNumber(price, 'τιμή', { allowZero: true });
  if (cost !== undefined) entry.price = cost;
  models.push(entry);
  writeHomeConfig({ ...data, models });
}

export function removeUserModel(provider, model) {
  const data = readJsonFile(homeFile());
  const models = (data.models ?? []).filter((m) => !(m.provider === provider && m.model === model));
  writeHomeConfig({ ...data, models });
}

export function loadConfig(env = process.env) {
  const { file, data } = readUserConfig();
  const providers = {};

  for (const p of ENV_PROVIDERS) {
    // Προτεραιότητα: μεταβλητή περιβάλλοντος, μετά το "apiKeys" των ρυθμίσεων.
    const value = env[p.env] || data.apiKeys?.[p.name];
    if (!value && !p.optionalKey) continue;
    if (p.optionalKey && !value && !env.HARNESS_ENABLE_OLLAMA) continue;
    providers[p.name] = {
      type: p.type,
      baseUrl: p.env === 'OLLAMA_URL' && value ? value : p.baseUrl,
      apiKey: p.optionalKey ? undefined : value,
    };
  }

  // Custom providers από το config αρχείο: { "providers": { "lmstudio": { "type":"openai", "baseUrl":"...", "apiKeyEnv":"X" } } }
  for (const [name, p] of Object.entries(data.providers ?? {})) {
    providers[name] = {
      type: p.type ?? 'openai',
      baseUrl: p.baseUrl,
      apiKey: p.apiKeyEnv ? env[p.apiKeyEnv] : p.apiKey,
    };
  }

  // Μοντέλα: μόνο όσα πρόσθεσε ο χρήστης (η σειρά έχει σημασία: στο ίδιο tier προτιμάται το πρώτο).
  const models = [...(data.models ?? [])];
  // Η βαθμίδα που έχει γραφτεί ρητά υπερισχύει· αλλιώς υπολογίζεται από το όνομα.
  // Σειρά: ρητή βαθμίδα, αυτόματο benchmark, δικό σου benchmark, δικές σου παράμετροι, όνομα.
  const cache = loadBenchmarks(harnessHome());
  const thresholds = data.defaults?.benchmarkThresholds;
  const catalog = models
    .filter((m) => m.provider in providers)
    .map((m) => {
      const bench = findBenchmark(cache, m.model);
      const entry = { ...m };
      if (TIERS.includes(m.tier)) entry.tierSource = 'manual';
      else if (typeof bench?.score === 'number') {
        entry.tier = tierFromScore(bench.score, thresholds);
        entry.tierSource = `benchmark ${bench.score}`;
      } else if (m.benchmark) {
        // Δικό σου benchmark: μόνο όταν δεν υπάρχει αυτόματο. Συγκρίνεται με τον μέσο όρο των μοντέλων.
        const { score, average } = parseCustomBenchmark(m.benchmark);
        entry.tier = tierFromScore(score / average, { ...CUSTOM_THRESHOLDS, ...data.defaults?.customThresholds });
        entry.tierSource = `δικό σου ${score} (μ.ό. ${average})`;
      } else if (m.params > 0) {
        entry.tier = tierFromParams(m.params);
        entry.tierSource = `${m.params}B παράμετροι`;
      } else {
        entry.tier = inferTier(m.model);
        entry.tierSource = 'name';
      }
      // Τιμή: η δική σου υπερισχύει, μετά του OpenRouter. Τα τοπικά μοντέλα είναι δωρεάν.
      // Σε άλλους παρόχους η τιμή του OpenRouter είναι εκτίμηση, και το 0 (δωρεάν εκδοχή) δεν μεταφέρεται.
      if (typeof m.price !== 'number') {
        if (m.provider === 'ollama' || m.provider === 'lmstudio') entry.price = 0;
        else if (typeof bench?.price === 'number' && (m.provider === 'openrouter' || bench.price > 0)) entry.price = bench.price;
      }
      // Μόνο για OpenRouter: αν δηλώνει ότι δεν έχει εργαλεία, το ξέρουμε πριν την πρώτη κλήση.
      if (m.provider === 'openrouter' && bench?.tools === false) entry.tools = false;
      if (typeof m.context !== 'number' && typeof bench?.context === 'number') entry.context = bench.context;
      return entry;
    });

    // Μοντέλο αποφάσεων για την κατάταξη των αιτημάτων. Απενεργοποίηση: "defaults": { "classifier": false }.
  const or = providers.openrouter;
  const choice = data.defaults?.classifier;
  const classifier =
    or?.apiKey && choice !== false ? { apiKey: or.apiKey, baseUrl: or.baseUrl, model: choice || DEFAULT_CLASSIFIER } : null;

  return {
    providers,
    catalog,
    classifier,
    configFile: file,
    defaults: data.defaults ?? {},
    media: data.media ?? {},
    mcpServers: data.mcpServers ?? {},
    hooks: data.hooks ?? {},
    permissions: data.permissions ?? { allow: [], deny: [] },
  };
}
