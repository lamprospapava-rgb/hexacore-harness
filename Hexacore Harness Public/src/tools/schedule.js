// Εργαλεία προγραμματισμού: ο agent μπορεί να δημιουργήσει εργασίες που θα τρέχουν μόνες τους.
import { describeSchedule } from '../scheduler.js';

const obj = (properties, required = []) => ({ type: 'object', properties, required });
const str = (description) => ({ type: 'string', description });

const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString('el-GR') : '—');

export function formatJob(j) {
  return `• ${j.id} «${j.name}» — ${describeSchedule(j.schedule)}${j.enabled ? '' : ' (απενεργοποιημένη)'} · επόμενη: ${fmtTime(j.nextRunAt)} · τελευταία: ${j.lastStatus ?? '—'}`;
}

function store(ctx) {
  if (!ctx.schedules) throw new Error('Ο προγραμματισμός δεν είναι διαθέσιμος εδώ.');
  return ctx.schedules;
}

export const scheduleTools = [
  {
    name: 'schedule_create',
    kind: 'schedule',
    risky: true,
    description:
      'Δημιουργεί προγραμματισμένη εργασία: ο agent θα τρέχει μόνος του το prompt στο χρονοδιάγραμμα. ' +
      'Χρονοδιάγραμμα: cron 5 πεδίων ("0 8 * * 1-5"), "every 30m", "daily 08:30", "weekdays 09:00", "hourly", "at 2026-12-24T09:00". ' +
      'Στις εργασίες δεν υπάρχει άνθρωπος για εγκρίσεις: όποιο risky εργαλείο χρειάζεται πρέπει να μπει στο allow (π.χ. ["write_file", "run_shell(git *)"]).',
    parameters: obj(
      {
        name: str('Σύντομο όνομα'),
        schedule: str('Χρονοδιάγραμμα'),
        prompt: str('Πλήρεις οδηγίες για τον agent κάθε φορά που τρέχει'),
        cwd: str('Φάκελος εργασίας (προεπιλογή: ο τρέχων)'),
        allow: { type: 'array', items: { type: 'string' }, description: 'Κανόνες εργαλείων που επιτρέπονται χωρίς ερώτηση' },
        permission_mode: { type: 'string', enum: ['default', 'acceptEdits', 'plan', 'bypass'] },
        model: str('Προαιρετικό: συγκεκριμένο μοντέλο'),
      },
      ['schedule', 'prompt'],
    ),
    subject: ({ schedule }) => schedule,
    describe: ({ name, schedule, allow }) => `νέα εργασία «${name ?? ''}» ${schedule}${allow?.length ? ` · allow: ${allow.join(', ')}` : ''}`,
    async run({ name, schedule, prompt, cwd, allow = [], permission_mode = 'default', model }, ctx) {
      const job = store(ctx).create({ name, schedule, prompt, cwd: cwd || ctx.cwd, allow, permissionMode: permission_mode, model: model ?? null });
      ctx.agent?.emitEvent?.({ type: 'schedules' });
      return `Δημιουργήθηκε η εργασία:\n${formatJob(job)}\n(τρέχει όσο είναι ανοιχτό το Hexacore Harness ή ο daemon)`;
    },
  },
  {
    name: 'schedule_list',
    kind: 'read',
    description: 'Λίστα προγραμματισμένων εργασιών με την επόμενη και την τελευταία εκτέλεση.',
    parameters: obj({}),
    async run(_args, ctx) {
      const jobs = store(ctx).list();
      return jobs.length ? jobs.map(formatJob).join('\n') : 'Δεν υπάρχουν προγραμματισμένες εργασίες.';
    },
  },
  {
    name: 'schedule_delete',
    kind: 'schedule',
    risky: true,
    description: 'Διαγράφει μια προγραμματισμένη εργασία.',
    parameters: obj({ id: str('Το id της εργασίας') }, ['id']),
    describe: ({ id }) => `διαγραφή εργασίας ${id}`,
    async run({ id }, ctx) {
      const ok = store(ctx).remove(id);
      ctx.agent?.emitEvent?.({ type: 'schedules' });
      return ok ? `Διαγράφηκε η εργασία ${id}.` : `Δεν βρέθηκε εργασία ${id}.`;
    },
  },
];
