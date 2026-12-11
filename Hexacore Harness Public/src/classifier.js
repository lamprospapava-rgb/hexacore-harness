// Κατατάσσει κάθε αίτημα σε βαθμίδα με μοντέλο αποφάσεων του OpenRouter (Decisions API, alpha).
// Αν αποτύχει ή δεν είναι σίγουρο, επιστρέφει null και ο router χρησιμοποιεί τους δικούς του κανόνες.
export const DEFAULT_CLASSIFIER = 'antdigital/lingdt-decision-fast-1.0:free';

const TIER_OF = { simple: 'fast', moderate: 'balanced', hard: 'strong' };
const MIN_CONFIDENCE = 0.5;
const MAX_STATE = 6000; // χαρακτήρες: αρκούν για κατάταξη και χωράνε άνετα στο μοντέλο
const MAX_ERRORS = 3;
const PAUSE_MS = 5 * 60 * 1000;

const QUESTION = {
  type: 'choice',
  question: 'How difficult is the new request for an AI coding assistant?',
  criteria: {
    simple: 'Greeting, thanks, short factual question, explanation of a term, trivial lookup or tiny edit.',
    moderate: 'Ordinary coding or writing task: add a feature, refactor one module, fix a bug with a clear cause.',
    hard: 'Architecture or design of a system, security, elusive or critical bug, application crash, or multi-step work across many files.',
  },
};

// Το προηγούμενο κομμάτι της συνομιλίας χρειάζεται για αιτήματα όπως "ναι, κάνε το".
function buildState(prompt, previous) {
  const request = prompt.length > MAX_STATE ? `${prompt.slice(0, MAX_STATE / 2)}\n…\n${prompt.slice(-MAX_STATE / 2)}` : prompt;
  return previous ? `Previous assistant reply (excerpt):\n${previous.slice(-800)}\n\nNew request:\n${request}` : request;
}

// "https://openrouter.ai/api/v1" → "https://openrouter.ai/api/alpha/decisions"
export const decisionsUrl = (baseUrl) => `${baseUrl.replace(/\/$/, '').replace(/\/v1$/, '')}/alpha/decisions`;

export function createClassifier({ apiKey, baseUrl, model = DEFAULT_CLASSIFIER, timeoutMs = 8000 }) {
  let errors = 0;
  let pausedUntil = 0;

  return {
    model,
    // → { tier, confidence } ή { tier: null, reason }
    async classify(prompt, previous = '') {
      if (Date.now() < pausedUntil) return { tier: null, reason: 'προσωρινά ανενεργό μετά από αποτυχίες' };
      try {
        const res = await fetch(decisionsUrl(baseUrl), {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, state: buildState(prompt, previous), questions: { level: QUESTION } }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const answer = (await res.json()).answers?.level;
        const tier = TIER_OF[answer?.choice];
        if (!tier) throw new Error('μη αναμενόμενη απάντηση');
        errors = 0;
        const confidence = Number(answer.confidence ?? 1);
        if (confidence < MIN_CONFIDENCE) return { tier: null, reason: 'χαμηλή βεβαιότητα' };
        return { tier, confidence };
      } catch (err) {
        if (++errors >= MAX_ERRORS) {
          pausedUntil = Date.now() + PAUSE_MS;
          errors = 0;
        }
        return { tier: null, reason: err.message };
      }
    },
  };
}
