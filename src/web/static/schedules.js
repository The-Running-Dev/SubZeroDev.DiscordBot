// The dashboard's part that sets up repeating clears. Who may do what is judged by the server; this only asks and shows.
// Names that come from Discord go into the page as text only.

const clearable = ['text', 'announcement', 'forum', 'voice'];
const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const day = 86_400_000;

const inUtc = (at) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const whatText = ({ what, keepPinned }) => `${what.kind === 'wipe' ? 'everything' : `messages older than ${what.ageMs / day === 1 ? '1 day' : `${what.ageMs / day} days`}`}${keepPinned ? ' but pinned messages' : ''}`;

const warningTexts = {
  laterChannelsIncluded: 'A category also covers channels added to it later, private ones included.',
  threadsDeleted: 'Threads and forum posts are deleted too, with all their replies.',
  pinsLost: 'Pinned messages are deleted too.',
};

export function scheduleSection({ element, ask, grouped, labelled, marks }, server, channels, zone, first) {
  const address = `api/servers/${server}/schedules`;
  const repeatText = (repeat) => {
    if (repeat.kind === 'everyHours') return repeat.hours === 1 ? 'every hour' : `every ${repeat.hours} hours`;
    return `at ${repeat.time} on ${repeat.days.length === 7 ? 'every day' : repeat.days.map((one) => dayNames[one]).join(', ')} (${zone})`;
  };
  const named = (id) => {
    const channel = channels.find((one) => one.id === id);
    if (!channel) return 'a channel you cannot see or that is gone';
    return channel.kind === 'category' ? `All in ${channel.name}` : `${marks[channel.kind] ?? '#'} ${channel.name}`;
  };
  const said = element('p', '', { role: 'status' });
  const say = (text) => said.replaceChildren(text);
  const send = (method, body) => ({ method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });

  // What to clear, and how often.
  const boxes = [];
  const box = (id, text, inside = false) => {
    const input = element('input', [], { type: 'checkbox', value: id });
    boxes.push(input);
    return element('label', [input, ` ${text}`], inside ? { class: 'inside' } : {});
  };
  const categories = new Set(channels.filter((one) => one.kind === 'category').map((one) => one.id));
  const choice = grouped(channels).filter((one) => one.kind === 'category' || clearable.includes(one.kind))
    .map((one) => box(one.id, named(one.id), categories.has(one.parentId)));
  const known = boxes.length;
  const unknown = element('div', []);

  const select = (name, options) => element('select', options.map(([value, text]) => element('option', text, { value })), { name });
  const what = select('what', [['wipe', 'Everything'], ['olderThan', 'Messages older than']]);
  const age = element('input', [], { type: 'text', name: 'age', inputmode: 'numeric' });
  const keepPinned = element('input', [], { type: 'checkbox', name: 'keepPinned' });
  const repeat = select('repeat', [['everyHours', 'Every so many hours'], ['weekly', 'On days of the week']]);
  const hours = element('input', [], { type: 'text', name: 'hours', inputmode: 'numeric', value: '24' });
  const days = dayNames.map((name, at) => element('input', [], { type: 'checkbox', name: `day${at}` }));
  const time = element('input', [], { type: 'text', name: 'time', placeholder: '04:30' });

  /** What the form asks for, or the text that says why it cannot be read. */
  function read() {
    const targets = boxes.filter((input) => input.checked).map((input) => input.value);
    if (targets.length === 0) return 'Choose at least one channel or category.';
    const whole = (input) => (/^[1-9]\d{0,4}$/.test(input.value.trim()) ? Number(input.value.trim()) : null);
    let asked = { kind: 'wipe' };
    if (what.value === 'olderThan') {
      if (whole(age) === null) return 'Write the age in days, a whole number above 0.';
      asked = { kind: 'olderThan', ageMs: whole(age) * day };
    }
    let often;
    if (repeat.value === 'everyHours') {
      if (whole(hours) === null) return 'Write the hours, a whole number above 0.';
      often = { kind: 'everyHours', hours: whole(hours) };
    } else {
      const chosen = days.flatMap((input, at) => (input.checked ? [at] : []));
      if (chosen.length === 0) return 'Choose at least one day.';
      if (!/^\d{1,2}:\d{2}$/.test(time.value.trim())) return 'Write the time like 04:30.';
      often = { kind: 'weekly', days: chosen, time: time.value.trim().padStart(5, '0') };
    }
    return { targets, what: asked, keepPinned: keepPinned.checked, repeat: often };
  }

  const press = element('button', 'Add schedule', { type: 'button' });
  const stop = element('button', 'Stop changing', { type: 'button', hidden: '' });
  const dialog = element('dialog', []);
  const list = element('div', []);
  /** The schedule being changed, or null while a new one is set up. */
  let changing = null;

  /** Fills the form with a schedule, or empties it for a new one. */
  function fill(view) {
    changing = view?.id ?? null;
    boxes.length = known;
    const gone = (view?.targets ?? []).filter((id) => !boxes.some((input) => input.value === id));
    unknown.replaceChildren(...gone.map((id) => box(id, named(id))));
    for (const input of boxes) input.checked = view?.targets.includes(input.value) ?? false;
    what.value = view?.what.kind ?? 'wipe';
    age.value = view?.what.kind === 'olderThan' ? String(view.what.ageMs / day) : '';
    keepPinned.checked = view?.keepPinned ?? false;
    repeat.value = view?.repeat.kind ?? 'everyHours';
    hours.value = view?.repeat.kind === 'everyHours' ? String(view.repeat.hours) : '24';
    days.forEach((input, at) => {
      input.checked = view?.repeat.days?.includes(at) ?? false;
    });
    time.value = view?.repeat.time ?? '';
    press.replaceChildren(view ? 'Save changes' : 'Add schedule');
    stop.hidden = !view;
  }

  /** Sends one change and shows what is saved after it. */
  async function change(path, options, done) {
    try {
      const answer = await ask(`${address}${path}`, options);
      say(answer.status < 300 ? done : answer.body.message);
      const now = await ask(address);
      if (now.status === 200) draw(now.body);
      return answer.status < 300;
    } catch {
      say('No answer came back. Load the page again to see what is saved.');
      return false;
    }
  }

  function row(view) {
    const state = view.holds.includes('featureOff') ? 'held, because clearing is turned off'
      : view.holds.includes('botRemoved') ? 'held since the bot was removed from the server'
      : view.holds.includes('byAdmin') ? 'paused' : view.nextDueAt === null ? 'not due' : `next ${inUtc(view.nextDueAt)}`;
    const button = (label, work) => {
      const made = element('button', label, { type: 'button' });
      made.addEventListener('click', work);
      return made;
    };
    const resumable = view.holds.includes('byAdmin') || view.holds.includes('botRemoved');
    return element('li', [
      `${view.targets.map(named).join(', ')}: ${whatText(view)}, ${repeatText(view.repeat)} — ${state} `,
      button('Change', () => {
        fill(view);
        say('');
      }),
      ' ',
      resumable ? button('Resume', () => change(`/${view.id}/resume`, send('POST'), 'Resumed.'))
        : button('Pause', () => change(`/${view.id}/pause`, send('POST'), 'Paused.')),
      ' ',
      button('Remove', async () => {
        if (await change(`/${view.id}`, send('DELETE'), 'Removed.') && changing === view.id) fill(null);
      }),
    ]);
  }

  function draw(views) {
    list.replaceChildren(views.length === 0 ? element('p', 'There are no repeating clears.') : element('ul', views.map(row)));
  }

  /** `id` is the schedule the preview was asked about, and null for a new one. */
  function confirmWith(id, input, preview) {
    const yes = element('button', 'Yes, save', { type: 'button', 'data-answer': 'yes' });
    const no = element('button', 'No, save nothing', { type: 'button', 'data-answer': 'no' });
    yes.addEventListener('click', async () => {
      dialog.close();
      const path = id === null ? '' : `/${id}`;
      // The form may hold another schedule by now.
      if (await change(path, send(id === null ? 'POST' : 'PUT', { ...input, confirmed: true }), 'Saved.') && changing === id) fill(null);
    });
    no.addEventListener('click', () => {
      dialog.close();
      say('Nothing was saved.');
    });
    const reached = preview.channels.length > 0 ? preview.channels.map((one) => `${marks[one.kind] ?? '#'} ${one.name}${one.selfRoleMessages > 0 ? `, holds ${one.selfRoleMessages === 1 ? '1 message' : `${one.selfRoleMessages} messages`} where members choose roles` : ''}`) : input.targets.map(named);
    dialog.replaceChildren(
      element('h3', 'Save this repeating clear?'),
      element('ul', reached.map((text) => element('li', text))),
      element('p', `Each time, ${repeatText(input.repeat)}, this deletes ${whatText(input)}, without asking again.`),
      ...preview.warnings.map((warning) => element('p', warningTexts[warning] ?? warning)),
      element('p', 'Deleted messages cannot be brought back.'),
      element('p', [yes, ' ', no]),
    );
    dialog.showModal();
  }

  press.addEventListener('click', async () => {
    const input = read();
    if (typeof input === 'string') return say(input);
    const id = changing;
    press.disabled = true;
    say('');
    try {
      const made = await ask(`${address}/preview`, send('POST', id === null ? input : { ...input, id }));
      // Another schedule was picked meanwhile, or this one removed.
      if (changing !== id) return;
      if (made.status !== 200) return say(made.body.message);
      confirmWith(id, input, made.body);
    } catch {
      say('No answer came back. Nothing was saved.');
    } finally {
      press.disabled = false;
    }
  });
  stop.addEventListener('click', () => {
    fill(null);
    say('');
  });

  draw(first);
  return element('section', [
    element('h2', 'Repeating clears'),
    list,
    element('fieldset', [element('legend', 'Channels and categories'), ...choice, unknown]),
    element('p', [labelled('Delete', what), ' ', labelled('Age in days', age)]),
    element('p', labelled('Keep pinned messages', keepPinned)),
    element('p', labelled('Repeat', repeat)),
    element('p', labelled('Every this many hours', hours)),
    element('fieldset', [element('legend', 'Days of the week'), ...days.map((input, at) => labelled(dayNames[at], input))]),
    element('p', labelled(`Time of day (${zone})`, time)),
    element('p', [press, ' ', stop]),
    said,
    dialog,
  ], { id: 'schedules' });
}
