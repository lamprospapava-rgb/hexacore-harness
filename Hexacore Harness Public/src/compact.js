// Διαχείριση context: εκτίμηση tokens και σύνοψη του παλιού ιστορικού όταν γεμίζει.

// Χοντρική εκτίμηση: ~3,5 χαρακτήρες ανά token για αγγλικά/κώδικα, λιγότεροι για ελληνικά.
export function estimateTokens(value) {
  if (!value) return 0;
  if (typeof value === 'string') {
    const greek = (value.match(/[Ͱ-Ͽἀ-῿]/g) ?? []).length;
    return Math.ceil((value.length - greek) / 3.5 + greek / 1.6);
  }
  if (Array.isArray(value)) return value.reduce((n, m) => n + estimateTokens(m), 0);
  let n = 4 + estimateTokens(value.content ?? '');
  for (const tc of value.toolCalls ?? []) n += estimateTokens(JSON.stringify(tc.input ?? {})) + 10;
  n += (value.images?.length ?? 0) * 1500;
  return n;
}

// Πού κόβεται το ιστορικό: κρατάμε τα τελευταία `keep` μηνύματα, ξεκινώντας πάντα από μήνυμα χρήστη.
export function splitPoint(history, keep = 12) {
  let start = Math.max(0, history.length - keep);
  while (start > 0 && !(history[start].role === 'user' && !history[start].synthetic)) start--;
  return start;
}

function transcript(messages, maxChars = 120_000) {
  const lines = [];
  for (const m of messages) {
    if (m.role === 'user') lines.push(`ΧΡΗΣΤΗΣ: ${m.content}`);
    else if (m.role === 'assistant') {
      if (m.content) lines.push(`AGENT: ${m.content}`);
      for (const tc of m.toolCalls ?? []) lines.push(`AGENT → ${tc.name}(${JSON.stringify(tc.input).slice(0, 300)})`);
    } else if (m.role === 'tool') lines.push(`ΑΠΟΤΕΛΕΣΜΑ ${m.name}${m.isError ? ' (σφάλμα)' : ''}: ${String(m.content).slice(0, 800)}`);
  }
  let text = lines.join('\n');
  if (text.length > maxChars) text = `…\n${text.slice(-maxChars)}`;
  return text;
}

export const COMPACT_PROMPT =
  'Συνόψισε την παρακάτω συνομιλία ενός AI agent με τον χρήστη, ώστε ο agent να συνεχίσει τη δουλειά χωρίς το πλήρες ιστορικό. ' +
  'Κράτησε: τον στόχο του χρήστη, αποφάσεις, αρχεία που διαβάστηκαν ή άλλαξαν (με διαδρομές), εντολές που έτρεξαν και αποτελέσματα, ' +
  'ανοιχτά προβλήματα και επόμενα βήματα. Γράψε σε σύντομες κουκκίδες, στη γλώσσα του χρήστη.';

// Συνοψίζει με το δοσμένο provider. Επιστρέφει το νέο ιστορικό.
export async function compactHistory(history, { provider, model, keep = 12, instructions = '', signal } = {}) {
  const cut = splitPoint(history, keep);
  if (cut <= 0) return { history, summarized: 0 };
  const old = history.slice(0, cut);
  const res = await provider.chat({
    model,
    system: COMPACT_PROMPT + (instructions ? `\nΕπιπλέον οδηγίες: ${instructions}` : ''),
    messages: [{ role: 'user', content: transcript(old) }],
    maxTokens: 2000,
    signal,
  });
  const summary = (res.text ?? '').trim() || '(κενή σύνοψη)';
  return {
    history: [
      { role: 'user', content: `[Σύνοψη της προηγούμενης συνομιλίας]\n${summary}`, synthetic: true },
      { role: 'assistant', content: 'Εντάξει, έχω τη σύνοψη. Συνεχίζω από εκεί.', toolCalls: [] },
      ...history.slice(cut),
    ],
    summarized: old.length,
    usage: res.usage,
  };
}
