// Κρύβει μυστικά (API keys, tokens) από κείμενο πριν γραφτεί σε log, run log ή εμφανιστεί.
// Πιάνει γνωστές μορφές κλειδιών και, επιπλέον, κάθε συγκεκριμένη τιμή που δηλώθηκε ως μυστικό.

const PATTERNS = [
  /sk-or-v1-[A-Za-z0-9]{16,}/g, // OpenRouter
  /sk-ant-[A-Za-z0-9_-]{16,}/g, // Anthropic
  /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, // OpenAI και παρόμοια
  /gsk_[A-Za-z0-9]{20,}/g, // Groq
  /AIza[0-9A-Za-z_-]{30,}/g, // Google
  /gh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub
  /xox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi,
  /("?(?:api[_-]?key|apiKey|token|secret|password|authorization)"?\s*[:=]\s*"?)([^"\s,}]{8,})/gi,
];

const known = new Set();

// Δηλώνει μια συγκεκριμένη τιμή ως μυστικό (π.χ. το κλειδί που φορτώθηκε από τις ρυθμίσεις).
export function registerSecret(value) {
  if (typeof value === 'string' && value.length >= 8) known.add(value);
}

export function redact(input) {
  if (input === null || input === undefined) return input;
  let text = typeof input === 'string' ? input : String(input);
  for (const secret of known) {
    if (text.includes(secret)) text = text.split(secret).join('[REDACTED]');
  }
  for (const re of PATTERNS) {
    text = text.replace(re, (match, prefix, value) => {
      // Τα μοτίβα με ομάδες κρατούν το πρόθεμα (π.χ. "Bearer " ή "apiKey": ) και κρύβουν μόνο την τιμή.
      if (typeof prefix === 'string' && typeof value === 'string') return `${prefix}[REDACTED]`;
      if (typeof prefix === 'string' && /^Bearer\s+$/i.test(prefix)) return `${prefix}[REDACTED]`;
      return '[REDACTED]';
    });
  }
  return text;
}
