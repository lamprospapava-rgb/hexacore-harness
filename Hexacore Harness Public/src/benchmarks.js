// Benchmarks μοντέλων από το δημόσιο API του OpenRouter (χωρίς κλειδί), με τοπική cache.
// Χρησιμοποιείται ο δείκτης "intelligence_index" της Artificial Analysis και η υποστήριξη εργαλείων.
import fs from 'node:fs';
import path from 'node:path';

export const BENCHMARKS_URL = 'https://openrouter.ai/api/v1/models';
const CACHE_FILE = 'benchmarks.json';
const CACHE_VERSION = 2; // αλλάζει όταν αλλάζει η μορφή, ώστε η παλιά cache να ξανακατεβαίνει
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Όρια βαθμίδων πάνω στο intelligence_index. Αλλάζουν από τις ρυθμίσεις: defaults.benchmarkThresholds.
export const THRESHOLDS = { balanced: 35, strong: 55 };

// Κοινή μορφή ονόματος, ώστε το "claude-haiku-5-5" να ταιριάζει με το "anthropic/claude-haiku-5.5".
export function normalizeId(id = '') {
  return String(id).toLowerCase().split('/').pop().split(':')[0].replace(/\./g, '-');
}

// Όρια για τα δικά σου benchmarks, ως λόγος βαθμού προς μέσο όρο (1 = μέσος όρος).
// Κάτω από 0,9 fast, από 1,1 strong. Ρυθμίζονται: defaults.customThresholds.
export const CUSTOM_THRESHOLDS = { balanced: 0.9, strong: 1.1 };

// Ελέγχει ένα benchmark του χρήστη χωρίς μέγιστο (π.χ. Elo): { score, average }.
export function parseCustomBenchmark(benchmark) {
  const toNumber = (v) => (typeof v === 'string' && v.trim() ? Number(v.trim().replace(',', '.')) : v);
  const score = toNumber(benchmark?.score);
  const average = toNumber(benchmark?.average);
  if (!Number.isFinite(score) || !Number.isFinite(average) || score < 0 || average <= 0) {
    throw new Error('Άκυρο benchmark: χρειάζονται βαθμός (0 ή μεγαλύτερος) και μέσος όρος των μοντέλων (πάνω από 0).');
  }
  return { score, average };
}

// Μέση τιμή εισόδου/εξόδου σε $ ανά εκατομμύριο tokens. null όταν δεν είναι γνωστή (π.χ. μεταβλητή τιμή, -1).
export function blendedPrice(pricing) {
  const input = Number.parseFloat(pricing?.prompt);
  const output = Number.parseFloat(pricing?.completion);
  if (!(input >= 0) || !(output >= 0)) return null;
  return Number((((input + output) / 2) * 1e6).toFixed(4));
}

export function tierFromScore(score, thresholds = THRESHOLDS) {
  const { balanced, strong } = { ...THRESHOLDS, ...thresholds };
  if (score >= strong) return 'strong';
  if (score >= balanced) return 'balanced';
  return 'fast';
}

export function loadBenchmarks(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, CACHE_FILE), 'utf8'));
    return data && typeof data.models === 'object' ? data : null;
  } catch {
    return null; // δεν υπάρχει ή είναι χαλασμένη: ο router πέφτει στο όνομα
  }
}

export function findBenchmark(cache, modelId) {
  if (!cache) return null;
  return cache.models[String(modelId).toLowerCase()] ?? cache.byName?.[normalizeId(modelId)] ?? null;
}

// Μετατρέπει την απάντηση του OpenRouter στη μορφή της cache.
export function parseModels(list) {
  const models = {};
  const byName = {};
  for (const m of list ?? []) {
    if (typeof m?.id !== 'string') continue;
    const score = m.benchmarks?.artificial_analysis?.intelligence_index;
    const entry = {
      score: typeof score === 'number' ? score : null,
      tools: Array.isArray(m.supported_parameters) ? m.supported_parameters.includes('tools') : null,
      price: blendedPrice(m.pricing),
      context: typeof m.context_length === 'number' ? m.context_length : null,
      vision: Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities.includes('image') : null,
    };
    const id = m.id.toLowerCase();
    models[id] = entry;
    const name = normalizeId(id);
    // Στην αντιστοίχιση με όνομα προτιμάται η βασική έκδοση (χωρίς ":free", ":batch") που έχει βαθμό.
    if (!byName[name] || (byName[name].score === null && entry.score !== null) || !id.includes(':')) {
      if (!(byName[name]?.score != null && entry.score === null)) byName[name] = entry;
    }
  }
  return { models, byName };
}

// Ανανεώνει την cache αν είναι παλιότερη από μία μέρα. Δεν πετάει ποτέ σφάλμα: επιστρέφει { updated, error }.
export async function refreshBenchmarks(dir, { url = BENCHMARKS_URL, force = false, timeoutMs = 20_000 } = {}) {
  const current = loadBenchmarks(dir);
  const fresh = current?.version === CACHE_VERSION && Date.now() - current.fetchedAt < MAX_AGE_MS;
  if (!force && fresh) return { updated: false };
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const parsed = parseModels((await res.json()).data);
    if (!Object.keys(parsed.models).length) throw new Error('άδεια λίστα μοντέλων');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, CACHE_FILE), JSON.stringify({ version: CACHE_VERSION, fetchedAt: Date.now(), ...parsed }), 'utf8');
    return { updated: true };
  } catch (err) {
    return { updated: false, error: err.message }; // κρατάμε την παλιά cache
  }
}
