// The dashboard's part for warnings, timeouts, kicks, bans, the history and slow mode. Who may do what is judged by the server; this only asks and shows.
// Names that come from Discord go into the page as text only.

const units = [['60000', 'minutes'], ['3600000', 'hours'], ['86400000', 'days']];
const kinds = { warn: 'Warning', timeout: 'Timeout', untimeout: 'Timeout ended', kick: 'Kick', ban: 'Ban', unban: 'Unban' };
const states = { applied: 'done', failed: 'failed', uncertain: 'may not have happened', requested: 'being done', due: 'waiting', withdrawn: 'withdrawn' };
const erased = 'someone whose data was erased';
// An ID, or a mention of one, and nothing else: digits in a name are not an ID.
export const idIn = (text) => /^\s*(?:<@!?)?(\d+)>?\s*$/.exec(text)?.[1];

function lasting(ms) {
  const [size, unit] = [...units].reverse().find(([one]) => ms % Number(one) === 0) ?? ['1000', 'seconds'];
  const count = ms / Number(size);
  return `${count} ${count === 1 ? unit.slice(0, -1) : unit}`;
}

export function moderationSection({ element, ask, grouped, labelled, marks }, server, channels, may) {
  const said = element('p', '', { role: 'status' });
  const say = (text) => said.replaceChildren(text);
  const buttons = [];

  /** Sends one request and says what came of it. Gives back what a successful one answered. */
  async function send(path, method, body, done) {
    say('');
    let made;
    for (const button of buttons) button.disabled = true;
    try {
      const answer = await ask(`api/servers/${server}/${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      say(answer.status !== 200 ? answer.body.message : typeof done === 'function' ? done(answer.body) : done);
      if (answer.status === 200) made = answer.body;
    } catch {
      say('The dashboard cannot be reached. It may or may not have been done.');
    }
    for (const button of buttons) button.disabled = false;
    return made;
  }

  const button = (text) => {
    const made = element('button', text, { type: 'button' });
    buttons.push(made);
    return made;
  };

  const member = element('input', [], { type: 'text', name: 'member', inputmode: 'numeric', maxlength: '32' });
  const amount = element('input', [], { type: 'text', name: 'amount', inputmode: 'numeric', value: '10' });
  const unit = element('select', units.map(([value, text]) => element('option', text, { value })), { name: 'unit' });
  const reason = element('input', [], { type: 'text', name: 'reason', maxlength: '400' });

  const onMember = (what, extra, done) => {
    const who = idIn(member.value);
    if (who === undefined) return say('Give the ID of the member.');
    return send(`members/${who}/${what}`, 'POST', { reason: reason.value, ...extra }, done);
  };

  const onMembers = [];
  if (may.includes('warn')) {
    const warn = button('Warn');
    warn.addEventListener('click', () => onMember('warn', {}, 'Warned.'));
    onMembers.push(warn, ' ');
  }
  if (may.includes('timeout')) {
    const timeout = button('Time out');
    timeout.addEventListener('click', () => onMember('timeout', { durationMs: Number(amount.value) * Number(unit.value) }, 'Timed out.'));
    const end = button('End timeout');
    end.addEventListener('click', () => onMember('untimeout', {}, 'Ended the timeout.'));
    onMembers.push(element('p', element('label', ['Timeout for ', amount, ' ', unit])), timeout, ' ', end, ' ');
  }
  if (may.includes('kick')) {
    const kick = button('Kick');
    kick.addEventListener('click', () => onMember('kick', {}, 'Kicked.'));
    onMembers.push(kick, ' ');
  }
  if (may.includes('ban')) {
    const lasts = element('input', [], { type: 'text', name: 'banAmount', inputmode: 'numeric' });
    const of = element('select', units.map(([value, text]) => element('option', text, { value })), { name: 'banUnit' });
    of.value = '86400000';
    const ban = button('Ban');
    ban.addEventListener('click', () => {
      const given = lasts.value.trim();
      if (given !== '' && !/^\d+$/.test(given)) return say('Give a whole number for how long the ban lasts, or leave it empty to ban for good.');
      return onMember('ban', given === '' ? {} : { durationMs: Number(given) * Number(of.value) },
        ({ standing }) => (standing ? 'The end of the ban was changed. Discord\u2019s ban list still shows the first reason and end.' : 'Banned.'));
    });
    onMembers.push(element('p', element('label', ['Ban for (empty bans for good) ', lasts, ' ', of])), ban);
  }
  const members = onMembers.length === 0 ? null : element('div', [
    element('p', labelled('Member ID', member)),
    element('p', labelled('Reason', reason)),
    ...onMembers,
  ]);

  const history = may.includes('viewHistory') ? historySection() : [];

  function historySection() {
    const of = element('input', [], { type: 'text', name: 'historyOf', inputmode: 'numeric', maxlength: '32' });
    const list = element('ul', []);
    const show = button('Show history');
    const older = button('Show older');
    older.hidden = true;
    let shown = '';
    let next = null;

    /** Shows the newest page, or adds the page after the last one shown. */
    async function load(more) {
      say('');
      for (const one of buttons) one.disabled = true;
      try {
        const query = new URLSearchParams({ ...(shown === '' ? {} : { member: shown }), ...(more ? { after: next } : {}) });
        const { status, body } = await ask(`api/servers/${server}/history?${query}`);
        if (status !== 200) say(body.message ?? 'The history could not be read.');
        else {
          const items = body.items.map(record);
          if (more) list.append(...items);
          else list.replaceChildren(...items.length === 0 ? [element('li', 'Nothing is recorded.')] : items);
          next = body.next;
          older.hidden = next === null;
        }
      } catch {
        say('The dashboard cannot be reached.');
      }
      for (const one of buttons) one.disabled = false;
    }

    function record({ id, kind, member: whom, actor, automatic, reason: why, durationMs, state, causedBy, at, voided }) {
      // Nobody has decided about one that waits, or that was withdrawn without being dismissed.
      const undecided = causedBy !== null && (state === 'due' || state === 'withdrawn');
      const by = actor !== null ? `by ${actor}` : automatic ? 'by the bot, automatically' : undecided ? 'for too many warnings' : `by ${erased}`;
      const now = voided ? `voided by ${voided.by ?? erased} on ${new Date(voided.at).toLocaleString()}, no longer counts`
        : kind === 'warn' && state === 'applied' ? 'active' : states[state];
      const voids = kind === 'warn' && !voided && may.includes('warn') ? button('Void') : null;
      const item = element('li', [
        element('time', new Date(at).toLocaleString(), { datetime: new Date(at).toISOString() }),
        ` ${kinds[kind]}${durationMs === null ? '' : ` for ${lasting(durationMs)}`} of ${whom} ${by} (${now})${why === '' ? '' : `: ${why}`} `,
        voids,
      ]);
      // A punishment that waits is for someone who could give it directly.
      if (state === 'due' && may.includes(kind)) {
        for (const [what, text, done] of [['apply', 'Apply', 'Applied.'], ['dismiss', 'Dismiss', 'Dismissed.']]) {
          const decide = button(text);
          decide.addEventListener('click', async () => {
            const after = await send(`punishments/${id}/${what}`, 'POST', {}, done);
            if (after) item.replaceWith(record(after));
          });
          item.append(' ', decide);
        }
      }
      voids?.addEventListener('click', async () => {
        // Changed in place, so that older pages stay shown.
        const after = await send(`warnings/${id}/void`, 'POST', {}, 'Voided.');
        if (after) item.replaceWith(record(after));
      });
      return item;
    }

    show.addEventListener('click', () => {
      const given = of.value.trim();
      const who = idIn(given);
      if (given !== '' && who === undefined) return say('Give the ID of the member, or leave it empty for everyone.');
      shown = who ?? '';
      return load(false);
    });
    older.addEventListener('click', () => load(true));

    return [element('h3', 'History'), element('p', [labelled('Member ID, or empty for everyone', of), ' ', show]), list, older];
  }

  // Slow mode can be allowed in one channel alone, so it is offered to everyone and the server answers.
  const channel = element('select', grouped(channels).filter((one) => one.kind !== 'category' && one.kind !== 'announcement')
    .map((one) => element('option', `${marks[one.kind]} ${one.name}`, { value: one.id })), { name: 'slowChannel' });
  const seconds = element('input', [], { type: 'text', name: 'seconds', inputmode: 'numeric', value: '30' });
  const set = button('Set slow mode');
  set.addEventListener('click', () => {
    const given = seconds.value.trim();
    if (channel.value === '' || !/^\d+$/.test(given)) return say('Choose a channel and give a number of seconds; 0 turns slow mode off.');
    return send(`channels/${channel.value}/slow-mode`, 'PUT', { seconds: Number(given) }, Number(given) === 0 ? 'Slow mode is now off.' : 'Slow mode is set.');
  });

  return [
    element('h2', 'Moderation'),
    members,
    element('p', [labelled('Slow mode in', channel), ' ', labelled('Seconds', seconds), ' ', set]),
    said,
    ...history,
  ];
}
