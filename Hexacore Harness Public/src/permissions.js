// Σύστημα αδειών: αποφασίζει αν ένα εργαλείο εκτελείται αμέσως, θέλει έγκριση ή απορρίπτεται.
//
// Modes (όπως στο Claude Code):
//   plan        μόνο ανάγνωση: κάθε risky εργαλείο απορρίπτεται
//   default     ερώτηση για κάθε risky εργαλείο
//   acceptEdits αυτόματα οι αλλαγές αρχείων, ερώτηση για τα υπόλοιπα
//   bypass      αυτόματα όλα (εκτός από το computer use, που ζητά πάντα έγκριση)
//
// Κανόνες: "run_shell(git status*)", "write_file(src/**)", "generate_image". Το deny υπερισχύει πάντα.

export const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'bypass'];

export const MODE_LABELS = {
  default: 'Ερώτηση για κάθε ενέργεια',
  acceptEdits: 'Αυτόματα οι αλλαγές αρχείων',
  plan: 'Μόνο ανάγνωση (σχέδιο)',
  bypass: 'Αυτόματα όλα',
};

// Ποιο όρισμα ενός εργαλείου συγκρίνεται με το μοτίβο ενός κανόνα.
export function ruleSubject(tool, args = {}) {
  if (tool.subject) return String(tool.subject(args) ?? '');
  return String(args.command ?? args.path ?? args.url ?? args.model ?? args.name ?? '');
}

function wildcardToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*?/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'is');
}

export function parseRule(rule) {
  const m = String(rule).trim().match(/^([\w.:*-]+)(?:\((.*)\))?$/s);
  if (!m) throw new Error(`Άκυρος κανόνας άδειας: "${rule}"`);
  return { tool: m[1], pattern: m[2] ?? null };
}

export function matchesRule(rule, tool, args) {
  let parsed;
  try { parsed = typeof rule === 'string' ? parseRule(rule) : rule; } catch { return false; } // άκυρος κανόνας στο config: αγνοείται
  const { tool: name, pattern } = parsed;
  const nameOk = name === '*' || name === tool.name || (name.endsWith('*') && tool.name.startsWith(name.slice(0, -1)));
  if (!nameOk) return false;
  if (pattern === null) return true;
  return wildcardToRegExp(pattern).test(ruleSubject(tool, args));
}

// Επιστρέφει { decision: 'allow' | 'ask' | 'deny', reason }.
export function decide(tool, args, ctx = {}) {
  const {
    mode = 'default',
    allow = [],
    deny = [],
    sessionAllowed = new Set(),
    computerEnabled = false,
    headless = false,
  } = ctx;

  for (const rule of deny) {
    if (matchesRule(rule, tool, args)) return { decision: 'deny', reason: `Απαγορεύεται από τον κανόνα "${rule}".` };
  }

  if (tool.kind === 'computer') {
    if (!computerEnabled) {
      return {
        decision: 'deny',
        reason: 'Το computer use είναι κλειστό σε αυτή τη συνεδρία. Ζήτα από τον χρήστη να το ανοίξει (/computer on ή διακόπτης στο dashboard).',
      };
    }
    if (mode === 'plan' && tool.risky) return { decision: 'deny', reason: 'Λειτουργία σχεδίου: δεν επιτρέπονται ενέργειες στην οθόνη.' };
    if (!tool.risky) return { decision: 'allow' };
    if (sessionAllowed.has(tool.name) || allow.some((r) => matchesRule(r, tool, args))) return { decision: 'allow' };
    return headless ? { decision: 'deny', reason: 'Χωρίς άνθρωπο για έγκριση (προγραμματισμένη εργασία).' } : { decision: 'ask' };
  }

  if (!tool.risky) return { decision: 'allow' };
  if (mode === 'plan') {
    return { decision: 'deny', reason: 'Λειτουργία σχεδίου (plan): μόνο ανάγνωση. Παρουσίασε το σχέδιο και περίμενε τον χρήστη να αλλάξει mode.' };
  }
  if (allow.some((r) => matchesRule(r, tool, args))) return { decision: 'allow' };
  if (sessionAllowed.has(tool.name)) return { decision: 'allow' };
  if (mode === 'bypass') return { decision: 'allow' };
  if (mode === 'acceptEdits' && tool.kind === 'edit') return { decision: 'allow' };
  if (headless) {
    return { decision: 'deny', reason: `Το ${tool.name} δεν επιτρέπεται σε αυτή την προγραμματισμένη εργασία (πρόσθεσέ το στο allow της).` };
  }
  return { decision: 'ask' };
}
