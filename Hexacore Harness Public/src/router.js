// Αυτόματη επιλογή μοντέλου. Βαθμολογεί την πολυπλοκότητα της δουλειάς και διαλέγει tier.
// Οι αποτυχίες μέσα στο ίδιο turn ανεβάζουν το tier (escalation).

const TIER_ORDER = {
  fast: ['fast', 'balanced', 'strong'],
  balanced: ['balanced', 'strong', 'fast'],
  strong: ['strong', 'balanced', 'fast'],
};

const HARD_HINTS =
  /(architect|refactor|debug|race condition|deadlock|security|vulnerab|prove|migrat|design|optimi[sz]e|multi-?step|αρχιτεκτον|σχεδιασ|ασφάλει|ασφαλει|απόδει|αποδει|βελτιστο|αποσφαλμάτωσ|αποσφαλματωσ|επανασχεδ)/i;

export function scoreComplexity({ prompt = '', historyLength = 0, failures = 0, toolsUsed = 0 }) {
  let score = 0;
  if (prompt.length > 600) score += 2;
  else if (prompt.length > 200) score += 1;
  if (HARD_HINTS.test(prompt)) score += 2;
  if (historyLength > 20) score += 1;
  if (toolsUsed > 8) score += 1;
  score += Math.min(failures, 3) * 2;
  return score;
}

// Ανεβάζει τη βαθμίδα κατά ένα σκαλί για κάθε αποτυχία (fast → balanced → strong).
export function escalate(tier, steps) {
  const order = ['fast', 'balanced', 'strong'];
  return order[Math.min(order.indexOf(tier) + Math.max(steps, 0), order.length - 1)];
}

export function pickTier(score) {
  if (score >= 4) return 'strong';
  if (score >= 2) return 'balanced';
  return 'fast';
}

// Επιστρέφει το καλύτερο διαθέσιμο μοντέλο για το tier, με fallback σε γειτονικά tiers.
export function pickModel(catalog, tier) {
  for (const t of TIER_ORDER[tier] ?? TIER_ORDER.balanced) {
    // Μέσα στην ίδια βαθμίδα κερδίζει το φθηνότερο. Άγνωστη τιμή πάει τελευταία· σε ισοπαλία μένει η σειρά του καταλόγου.
    const cost = (m) => m.price ?? Number.MAX_VALUE;
    const [hit] = catalog.filter((m) => m.tier === t).sort((a, b) => cost(a) - cost(b));
    if (hit) return hit;
  }
  return null;
}

// Ο advisor είναι πάντα το ισχυρότερο διαθέσιμο μοντέλο.
export function pickAdvisor(catalog) {
  return pickModel(catalog, 'strong');
}

// Βαθμίδα από το ΟΝΟΜΑ του μοντέλου, όταν ο χρήστης δεν έχει ορίσει μία.
// Σειρά ελέγχου: λέξεις "μικρού" μοντέλου, λέξεις "ισχυρού", μέγεθος σε δισεκατομμύρια παραμέτρους, αλλιώς balanced.
const FAST_WORDS = /(?<![a-z])(haiku|mini|nano|flash|lite|small|tiny|instant)(?![a-z])/;
const STRONG_WORDS = /(?<![a-z])(opus|ultra|pro|reasoning|reasoner|thinking|max|r1|o1|o3|o4)(?![a-z])/;

// Επιστρέφει τις παραμέτρους σε δισεκατομμύρια, π.χ. "7b" → 7, "8x7b" → 56, "e2b" → 2.
function paramsInBillions(id) {
  const moe = id.match(/(?<![\d.])(\d+)x(\d+(?:\.\d+)?)b(?![a-z0-9])/);
  if (moe) return Number(moe[1]) * Number(moe[2]);
  const single = id.match(/(?<![\d.])(\d+(?:\.\d+)?)b(?![a-z0-9])/);
  return single ? Number(single[1]) : null;
}

export function tierFromParams(billions) {
  return billions < 10 ? 'fast' : billions >= 40 ? 'strong' : 'balanced';
}

export function inferTier(modelId = '') {
  const id = String(modelId).toLowerCase().split('/').pop(); // αγνοεί τον πάροχο του OpenRouter, π.χ. "anthropic/..."
  if (FAST_WORDS.test(id)) return 'fast';
  if (STRONG_WORDS.test(id)) return 'strong';
  const size = paramsInBillions(id);
  if (size !== null) return tierFromParams(size);
  return 'balanced';
}
