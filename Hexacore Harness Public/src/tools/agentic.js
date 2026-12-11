// Εργαλεία οργάνωσης: λίστα εργασιών (todo), subagents (task) και αναζήτηση στο web.
const obj = (properties, required = []) => ({ type: 'object', properties, required });
const str = (description) => ({ type: 'string', description });

export const TODO_STATUSES = ['pending', 'in_progress', 'completed'];

export function formatTodos(todos) {
  if (!todos.length) return '(κενή λίστα)';
  const mark = { pending: '☐', in_progress: '◐', completed: '☑' };
  return todos.map((t) => `${mark[t.status] ?? '☐'} ${t.content}`).join('\n');
}

export const todoTool = {
  name: 'todo_write',
  kind: 'read',
  description:
    'Κρατά τη λίστα εργασιών της τρέχουσας δουλειάς (τη βλέπει ο χρήστης). Χρησιμοποίησέ τη για δουλειές με 3+ βήματα: ' +
    'γράψε όλη τη λίστα κάθε φορά, με ένα μόνο βήμα in_progress, και σημείωσε completed μόλις τελειώνει κάθε βήμα.',
  parameters: obj(
    {
      todos: {
        type: 'array',
        items: obj({ content: str('Το βήμα'), status: { type: 'string', enum: TODO_STATUSES } }, ['content', 'status']),
      },
    },
    ['todos'],
  ),
  async run({ todos = [] }, ctx) {
    const clean = todos
      .filter((t) => t && String(t.content ?? '').trim())
      .slice(0, 50)
      .map((t) => ({ content: String(t.content).trim().slice(0, 300), status: TODO_STATUSES.includes(t.status) ? t.status : 'pending' }));
    ctx.agent.setTodos(clean);
    return `Λίστα ενημερώθηκε:\n${formatTodos(clean)}`;
  },
};

export const taskTool = {
  name: 'task',
  kind: 'agent',
  description:
    'Αναθέτει μια αυτόνομη υπο-εργασία σε subagent με δικό του, καθαρό context. Ιδανικό για έρευνα σε πολλά αρχεία ' +
    '(type "explore": μόνο ανάγνωση) ή για ξεχωριστή δουλειά (type "general"). Ο subagent επιστρέφει μόνο την τελική αναφορά του, ' +
    'οπότε δώσε του πλήρεις οδηγίες και πες του τι να αναφέρει.',
  parameters: obj(
    {
      description: str('Σύντομη περιγραφή (3-6 λέξεις)'),
      prompt: str('Πλήρεις οδηγίες για τον subagent'),
      type: { type: 'string', enum: ['explore', 'general'], description: 'explore = μόνο ανάγνωση' },
    },
    ['description', 'prompt'],
  ),
  async run({ description, prompt, type = 'explore' }, ctx) {
    if (!ctx.spawnSubagent) throw new Error('Οι subagents δεν είναι διαθέσιμοι εδώ (μέγιστο βάθος).');
    const text = await ctx.spawnSubagent({ description, prompt, type });
    return text?.trim() ? text : '(ο subagent δεν επέστρεψε απάντηση)';
  },
};

function decodeEntities(s) {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Αναλύει τη σελίδα αποτελεσμάτων του DuckDuckGo (html.duckduckgo.com).
export function parseDuckDuckGo(html, limit = 8) {
  const results = [];
  const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<\/div>)/g;
  let m;
  while ((m = re.exec(html)) && results.length < limit) {
    let url = m[1].replace(/&amp;/g, '&');
    const uddg = url.match(/[?&]uddg=([^&]+)/);
    if (uddg) url = decodeURIComponent(uddg[1]);
    if (url.startsWith('//')) url = `https:${url}`;
    if (/duckduckgo\.com\/y\.js/.test(url)) continue; // διαφήμιση
    results.push({ title: decodeEntities(m[2]), url, snippet: decodeEntities(m[3] ?? '') });
  }
  return results;
}

export const webSearchTool = {
  name: 'web_search',
  kind: 'network',
  risky: true,
  describe: ({ query }) => query,
  subject: ({ query }) => query,
  description: 'Αναζήτηση στο web (DuckDuckGo). Επιστρέφει τίτλους, URLs και αποσπάσματα. Για πλήρες κείμενο σελίδας χρησιμοποίησε web_fetch.',
  parameters: obj({ query: str('Η αναζήτηση') }, ['query']),
  async run({ query }) {
    const q = String(query ?? '').trim();
    if (!q) throw new Error('Κενή αναζήτηση');
    const res = await fetch('https://html.duckduckgo.com/html/', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'Mozilla/5.0 (Hexacore Harness)' },
      body: new URLSearchParams({ q }).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`Η αναζήτηση απέτυχε: HTTP ${res.status}`);
    const results = parseDuckDuckGo(await res.text());
    if (!results.length) return 'Κανένα αποτέλεσμα.';
    return results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join('\n');
  },
};
