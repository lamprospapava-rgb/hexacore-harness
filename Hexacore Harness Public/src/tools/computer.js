// Εργαλεία computer use. Είναι κλειστά μέχρι ο χρήστης να τα ανοίξει για τη συνεδρία,
// και κάθε ενέργεια ποντικιού/πληκτρολογίου ζητά έγκριση (εκτός από «πάντα σε αυτή τη συνεδρία»).
const obj = (properties, required = []) => ({ type: 'object', properties, required });

export const COMPUTER_ACTIONS = ['click', 'double_click', 'right_click', 'middle_click', 'move', 'drag', 'scroll', 'type', 'key', 'wait', 'cursor_position'];

async function shot(ctx) {
  const img = await ctx.computer.screenshot();
  return {
    content: `Στιγμιότυπο ${img.width}x${img.height} (οθόνη ${img.screenW}x${img.screenH}). Δώσε συντεταγμένες πάνω σε αυτή την εικόνα.`,
    images: [{ mediaType: img.mediaType, data: img.data }],
  };
}

export const computerTools = [
  {
    name: 'computer_screenshot',
    kind: 'computer',
    description: 'Παίρνει στιγμιότυπο της κύριας οθόνης για να δεις τι υπάρχει. Κάνε το πριν από κάθε ενέργεια με το ποντίκι.',
    parameters: obj({}),
    async run(_args, ctx) {
      if (!ctx.computer) throw new Error('Το computer use δεν είναι διαθέσιμο.');
      return shot(ctx);
    },
  },
  {
    name: 'computer_action',
    kind: 'computer',
    risky: true,
    description:
      'Ελέγχει ποντίκι και πληκτρολόγιο. Οι συντεταγμένες x,y είναι πάνω στο τελευταίο στιγμιότυπο. Ενέργειες: ' +
      'click, double_click, right_click, middle_click, move, drag (x2,y2), scroll (direction up/down, amount), type (text), ' +
      'key (keys, π.χ. "ctrl+s", "alt+tab", "enter"), wait (seconds), cursor_position. ' +
      'Μετά από κάθε ενέργεια επιστρέφει νέο στιγμιότυπο (εκτός αν screenshot_after=false).',
    parameters: obj(
      {
        action: { type: 'string', enum: COMPUTER_ACTIONS },
        x: { type: 'number' },
        y: { type: 'number' },
        x2: { type: 'number' },
        y2: { type: 'number' },
        text: { type: 'string', description: 'Κείμενο για type' },
        keys: { type: 'string', description: 'Συνδυασμός για key' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        direction: { type: 'string', enum: ['up', 'down'] },
        amount: { type: 'number', description: 'Βήματα κύλισης' },
        seconds: { type: 'number', description: 'Δευτερόλεπτα για wait' },
        screenshot_after: { type: 'boolean', description: 'Νέο στιγμιότυπο μετά (προεπιλογή true)' },
      },
      ['action'],
    ),
    subject: ({ action }) => action,
    describe: ({ action, x, y, text, keys }) => {
      if (action === 'type') return `πληκτρολόγηση «${String(text ?? '').slice(0, 80)}»`;
      if (action === 'key') return `πλήκτρα ${keys}`;
      return `${action}${x !== undefined ? ` στο ${x},${y}` : ''}`;
    },
    async run(args, ctx) {
      if (!ctx.computer) throw new Error('Το computer use δεν είναι διαθέσιμο.');
      const done = await ctx.computer.act(args);
      if (args.screenshot_after === false || args.action === 'cursor_position') return done;
      await new Promise((r) => setTimeout(r, 400)); // λίγος χρόνος να αντιδράσει η οθόνη
      const s = await shot(ctx);
      return { content: `${done}\n${s.content}`, images: s.images };
    },
  },
];
