// The dashboard's part that clears channels. Who may clear what is judged by the server; this only asks and shows.
// Names that come from Discord go into the page as text only.

const clearable = ['text', 'announcement', 'forum', 'voice'];
/** How long between two looks at clears that have not ended. */
const pace = 1000;

const counted = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
const inUtc = (at) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

const warningTexts = {
  newChannelId: 'Each new channel has a new ID, so links and other bots\' settings that point to the old one stop working.',
  webhooksAndInvites: 'Webhooks and invites of the old channels are lost.',
  pinsLost: 'Pinned messages are lost too.',
  followers: 'Servers that follow an announcement channel stop getting its messages.',
  systemChannel: 'Discord posts its system messages in one of these. Choose a new channel for them in the server settings afterwards.',
  idleChannel: 'One of these is the channel for idle voice members. Choose it again in the server settings afterwards.',
  onboarding: 'The server\'s onboarding uses one of these. Add the new channel there afterwards.',
  onboardingUnknown: 'It could not be checked whether the server\'s onboarding uses these. If it does, set it again afterwards.',
  recreateIsFaster: 'Many of these messages are older than 14 days. Replacing the channel would be much faster.',
};

const failureTexts = {
  forbidden: 'I no longer have the permissions for it.',
  channelLimit: 'The server has as many channels as Discord allows.',
  protectedChannel: 'A Community server needs this channel.',
  expired: 'Not started within an hour after it was confirmed.',
  requesterNotAllowed: 'The person who asked for it may no longer do this.',
  replacementGone: 'The new channel was deleted.',
  featureOff: 'Clearing was turned off in this server.',
  botRemoved: 'I was removed from the server.',
  temporaryNameLeft: 'The new channel could not be given its name and place.',
};

/** `channel` names one the page may not know yet, such as a channel made since it was loaded. */
function failureText(failure, channel) {
  if (failure.code === 'rejected') return `Discord refused with code ${failure.discordCode}.`;
  if (failure.code === 'spareChannelLeft') return `The old channel is unchanged, but a new one could not be removed. Please delete ${channel(failure.channelId)}.`;
  if (failure.code === 'severalReplacements') return `Several new channels were found for it. Please delete these and try again: ${failure.channelIds.map(channel).join(', ')}.`;
  return failureTexts[failure.code] ?? 'Stopped by a problem inside the bot.';
}

/** A day, or a day and a time, read as UTC. Null when it is neither. */
function readMoment(text) {
  const [, day, time = '00:00'] = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?$/.exec(text) ?? [];
  const at = new Date(`${day}T${time}:00.000Z`);
  return Number.isNaN(at.getTime()) || at.toISOString().slice(0, 16) !== `${day}T${time}` ? null : at.getTime();
}

/** `one` is what is chosen: a message, or in a forum a post. */
function what({ lastN, authorId, authorKind, before, after, keepPinned }, one) {
  const inForum = one === 'post';
  const which = lastN === undefined ? `Every ${one}` : `The newest ${counted(lastN, one)}`;
  const whose = authorId === 'erased' ? 'someone who has deleted their data' : authorId !== undefined ? `the person ${authorId}` : authorKind === 'bots' ? 'bots, apps and webhooks' : authorKind === 'people' ? 'people' : '';
  const from = whose === '' ? '' : ` ${inForum ? 'started by' : 'from'} ${whose}`;
  const when = [...(after === undefined ? [] : [`after ${inUtc(after)}`]), ...(before === undefined ? [] : [`before ${inUtc(before)}`])];
  const sent = !inForum ? ' sent' : from === '' ? ' started' : '';
  return `${which}${from}${when.length === 0 ? '' : `${sent} ${when.join(' and ')}`}, ${keepPinned ? 'except pinned ones' : 'pinned ones included'}.`;
}

/** Whether nothing but keeping pinned messages narrows it down. Only then do threads go. */
const isWipe = ({ keepPinned: _, ...rest }) => Object.values(rest).every((part) => part === undefined);

/** What goes besides what was counted: whole posts, threads, and what others wrote in them. */
function reach({ channels, method, filter }) {
  const forums = channels.filter((channel) => channel.kind === 'forum');
  const withThreads = channels.filter((channel) => channel.kind === 'text' || channel.kind === 'announcement');
  const uncounted = withThreads.length === 0 ? [] : ['Messages in threads are not counted.'];
  if (method === 'recreate') return [...uncounted, 'Also deleted is what is posted before the old channel is gone.'];
  const newer = `One with something ${filter.keepPinned ? 'pinned or ' : ''}posted after you confirm stays, with only that.`;
  const kept = withThreads.filter((channel) => channel.threadsKept).length;
  return [
    ...uncounted,
    ...(forums.length === 0 ? [] : [[
      'In a forum, whole posts are chosen, by who started each and when. Each is deleted with all its replies, also those by other people.',
      newer,
      ...(filter.keepPinned ? ['Pinned posts stay as they are.'] : []),
      ...(filter.authorKind === undefined ? [] : ['A post whose first message is gone stays too, because I cannot tell who started it.']),
    ].join(' ')]),
    ...(withThreads.length === 0 ? [] : [!isWipe(filter) ? 'Threads and what is in them stay.' : kept === withThreads.length
      ? 'Threads stay as they are, because you do not have Manage Threads.'
      : `Threads are deleted too, with all that is in them, also what other people wrote${kept === 0 ? '' : ', except where the list says that they stay'}. ${newer}`]),
  ];
}

const post = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** `element`, `ask`, `grouped`, `labelled` and `marks` are the dashboard's own. */
export function clearSection({ element, ask, grouped, labelled, marks }, server, channels) {
  const address = `api/servers/${server}/clears`;
  const said = element('p', '', { role: 'status' });
  const say = (text) => said.replaceChildren(text);
  const names = new Map(channels.map((channel) => [channel.id, channel.name]));
  const named = (id, name, kind) => `${marks[kind] ?? '#'} ${name || names.get(id) || 'a channel you may not see'}`;

  // What to clear.
  const boxes = [];
  const box = (channel, text) => {
    const input = element('input', [], { type: 'checkbox', value: channel.id });
    boxes.push(input);
    // What is in a category is set in from it.
    return element('label', [input, ` ${text}`], channel.kind !== 'category' && holds.has(channel.parentId) && channel.parentId !== null ? { class: 'inside' } : {});
  };
  const choice = [];
  // A category stands for what is in it.
  const holds = new Set(channels.filter((channel) => clearable.includes(channel.kind)).map((channel) => channel.parentId));
  for (const channel of grouped(channels)) {
    if (channel.kind === 'category') {
      if (holds.has(channel.id)) choice.push(box(channel, `All in ${channel.name}`));
    } else if (clearable.includes(channel.kind)) choice.push(box(channel, named(channel.id, channel.name, channel.kind)));
  }

  const method = element('select', [element('option', 'Delete the messages; the channel stays', { value: 'inPlace' }), element('option', 'Replace the channel by a new, empty one', { value: 'recreate' })], { name: 'method' });
  const lastN = element('input', [], { type: 'text', name: 'lastN', inputmode: 'numeric' });
  const from = element('select', [['', 'Everyone'], ['people', 'People'], ['bots', 'Bots, apps and webhooks'], ['one', 'One person']].map(([value, text]) => element('option', text, { value })), { name: 'from' });
  const person = element('input', [], { type: 'text', name: 'person' });
  const after = element('input', [], { type: 'text', name: 'after', placeholder: '2026-01-31 18:00' });
  const before = element('input', [], { type: 'text', name: 'before', placeholder: '2026-01-31 18:00' });
  const keepPinned = element('input', [], { type: 'checkbox', name: 'keepPinned' });

  /** What the form asks for, or the text that says why it cannot be read. */
  function read() {
    const targets = boxes.filter((input) => input.checked).map((input) => input.value);
    if (targets.length === 0) return 'Choose at least one channel.';
    const filter = { keepPinned: keepPinned.checked };
    if (from.value !== 'one' && person.value.trim() !== '') return 'To clear only one person\'s messages, choose "One person" under From, or empty the ID.';
    const typed = lastN.value.trim();
    if (typed !== '') {
      if (!/^[1-9]\d{0,8}$/.test(typed)) return 'The number of newest messages has to be a whole number above 0.';
      filter.lastN = Number(typed);
    }
    if (from.value === 'one') {
      if (!/^\d{1,20}$/.test(person.value.trim())) return 'Write the person\'s ID, a long number.';
      filter.authorId = person.value.trim();
    } else if (from.value !== '') filter.authorKind = from.value;
    for (const [part, input] of [['after', after], ['before', before]]) {
      const text = input.value.trim();
      if (text === '') continue;
      const moment = readMoment(text);
      if (moment === null) return `Write "${part}" like 2026-01-31 or 2026-01-31 18:00, in UTC.`;
      filter[part] = moment;
    }
    return { targets, method: method.value, filter };
  }

  // Asking before it starts.
  const dialog = element('dialog', []);
  const leftOut = (excluded) => excluded.map((one) => `${named(one.id, one.name, '')}: ${one.why}`);

  async function start(preview, confirmation) {
    let started;
    try {
      started = await ask(address, post({ previewId: preview.id, confirmation }));
    } catch {
      say('No answer came back. Look in the list below to see whether the clear started.');
      return refresh();
    }
    if (started.status !== 201) return say(started.body.message);
    const taken = new Set(started.body.targets.map((target) => target.channelId));
    const dropped = preview.channels.filter((channel) => !taken.has(channel.id)).map((channel) => named(channel.id, channel.name, channel.kind));
    say([
      'Started.',
      ...(dropped.length === 0 ? [] : [`Left alone, because that is no longer possible there: ${dropped.join(', ')}.`]),
      ...(preview.excluded.length === 0 ? [] : [`Not cleared: ${leftOut(preview.excluded).join(' ')}`]),
    ].join(' '));
    await refresh();
  }

  function confirmWith(preview) {
    const counts = preview.channels.map((channel) => {
      const unit = channel.kind === 'forum' ? 'post' : 'message';
      const about = channel.count === null ? 'not counted' : `${channel.count.atLeast ? 'at least' : 'about'} ${counted(channel.count.items, unit)}`;
      const held = channel.selfRoleMessages > 0 ? `, holds ${counted(channel.selfRoleMessages, 'message')} where members choose roles` : '';
      return `${named(channel.id, channel.name, channel.kind)}: ${about}${channel.threadsKept ? ', its threads stay' : ''}${held}`;
    });
    const yes = element('button', 'Yes, clear', { type: 'button', 'data-answer': 'yes' });
    const no = element('button', 'No, keep everything', { type: 'button', 'data-answer': 'no' });
    yes.addEventListener('click', async () => {
      dialog.close();
      await start(preview, 'confirmed');
    });
    no.addEventListener('click', () => {
      dialog.close();
      say('Nothing was deleted.');
    });
    const inForum = preview.channels.every((channel) => channel.kind === 'forum');
    dialog.replaceChildren(
      element('h3', preview.method === 'recreate' ? 'Replace these channels?' : 'Delete in these channels?'),
      element('ul', counts.map((text) => element('li', text))),
      element('p', preview.method === 'recreate'
        ? 'Method: replace. A new channel with the same name, place, settings and permissions is made, and the old one is deleted with everything in it.'
        : `Method: delete the ${inForum ? 'posts' : 'messages'}. ${what(preview.filter, inForum ? 'post' : 'message')}`),
      ...reach(preview).map((text) => element('p', text)),
      ...(preview.excluded.length === 0 ? [] : [element('p', 'Not cleared:'), element('ul', leftOut(preview.excluded).map((text) => element('li', text)))]),
      ...(preview.warnings.length === 0 ? [] : [element('ul', preview.warnings.map((warning) => element('li', warningTexts[warning] ?? warning)), { class: 'warnings' })]),
      element('p', 'What is deleted cannot be brought back.'),
      element('p', [yes, ' ', no]),
    );
    dialog.showModal();
  }

  const press = element('button', 'Clear', { type: 'button' });
  press.addEventListener('click', async (event) => {
    const request = read();
    if (typeof request === 'string') return say(request);
    const skip = event.shiftKey;
    press.disabled = true;
    say(skip ? 'Starting…' : 'Counting…');
    try {
      const made = await ask(`${address}/preview`, post({ ...request, withCount: !skip }));
      if (made.status !== 200) return say(made.body.message);
      if (skip) return await start(made.body, 'skipped');
      say('');
      confirmWith(made.body);
    } catch {
      say('No answer came back. Nothing was started.');
    } finally {
      press.disabled = false;
    }
  });

  // What is under way and what was done.
  const list = element('div', []);
  const older = element('button', 'Show older', { type: 'button', hidden: '' });
  let shown = '';
  let newest = [];
  let earlier = [];
  let next = null;
  let timer;
  let gone = false;
  let looking = 0;
  let lost = false;
  addEventListener('hashchange', () => {
    gone = true;
    clearTimeout(timer);
  }, { once: true });

  function targetLine(clear, target) {
    const posts = target.kind === 'forum';
    const deleted = posts ? counted(target.threadsDeleted, 'post') : counted(target.deleted, 'message');
    const also = posts
      ? (target.deleted > 0 ? ` and ${counted(target.deleted, 'message')}` : '')
      : (target.threadsDeleted > 0 ? ` and ${counted(target.threadsDeleted, 'thread')}` : '');
    const state = { pending: 'waiting', running: 'in work', done: 'done', failed: 'failed', cancelled: 'cancelled' }[target.state];
    const ended = target.state === 'failed' || target.state === 'cancelled';
    const replaced = target.replacementId === null ? `not replaced${ended ? '' : ' yet'}` : 'replaced';
    const count = clear.method === 'recreate' ? replaced : `${target.countIsMinimum ? 'at least ' : ''}${deleted}${also} deleted`;
    const channel = (id) => (names.get(id) ? named(id, '') : `the channel with ID ${id}`);
    // Replaced, then stopped short of its end: the new channel may still have the name it was made under.
    const rename = clear.method === 'recreate' && ended && target.replacementId !== null && target.failure?.code !== 'replacementGone';
    return [
      `${named(target.channelId, target.name, target.kind)}: ${state}, ${count}.`,
      ...(target.threadsKept > 0 ? [`${counted(target.threadsKept, posts ? 'post' : 'thread')} kept.`] : []),
      ...(target.undeletable > 0 ? [`${counted(target.undeletable, 'message')} could not be deleted.`] : []),
      ...(target.failure ? [failureText(target.failure, channel)] : []),
      ...(rename ? [`Please rename the new channel to ${target.name || names.get(target.channelId)}.`] : []),
    ].join(' ');
  }

  function entry(clear) {
    const status = { queued: 'Waiting', running: 'Running', finished: 'Finished', cancelled: clear.finishedAt === null ? 'Cancelling' : 'Cancelled' }[clear.status];
    const head = `${status} · ${clear.method === 'recreate' ? 'replace' : 'delete'} · started ${inUtc(clear.createdAt)}${clear.confirmation === 'skipped' ? ' · confirmation skipped' : ''}`;
    const parts = [element('p', head), element('ul', clear.targets.map((target) => element('li', targetLine(clear, target))))];
    if (clear.finishedAt === null && clear.status !== 'cancelled') {
      const cancel = element('button', 'Cancel', { type: 'button', 'data-cancel': clear.id });
      cancel.addEventListener('click', async () => {
        cancel.disabled = true;
        try {
          const done = await ask(`${address}/${clear.id}/cancel`, { method: 'POST' });
          if (done.status !== 200) {
            say(done.body.message);
            cancel.disabled = false;
          }
        } catch {
          say('No answer came back. The clear may still be running.');
          cancel.disabled = false;
        }
        await refresh();
      });
      parts.push(cancel);
    }
    return element('article', parts, { class: 'clear' });
  }

  function draw() {
    const ids = new Set(newest.map((clear) => clear.id));
    const all = [...newest, ...earlier.filter((clear) => !ids.has(clear.id))];
    // Drawn only when something changed, so that a button does not move under the pointer for nothing.
    const now = JSON.stringify(all);
    if (now === shown) return;
    shown = now;
    list.replaceChildren(...(all.length === 0 ? [element('p', 'No clears yet.')] : all.map(entry)));
  }

  async function refresh() {
    if (gone) return;
    clearTimeout(timer);
    const mine = ++looking;
    let found = null;
    try {
      found = await ask(address);
    } catch {
      // No answer, or one that cannot be read. The next look may get through.
    }
    // A later look has already been started.
    if (gone || mine !== looking) return;
    if (found === null) {
      lost = true;
      say('The list could not be read. Trying again.');
      timer = setTimeout(refresh, pace * 5);
      return;
    }
    if (found.status === 200) {
      if (lost) say('');
      lost = false;
      newest = found.body.items;
      if (earlier.length === 0) next = found.body.next;
      older.hidden = next === null;
      draw();
      if (newest.some((clear) => clear.finishedAt === null)) timer = setTimeout(refresh, pace);
    } else if (found.status === 429 || found.status === 503) timer = setTimeout(refresh, pace * 5);
    else say(found.body.message);
  }

  older.addEventListener('click', async () => {
    // A second press would ask for the same page again and show it twice.
    older.disabled = true;
    try {
      const found = await ask(`${address}?after=${encodeURIComponent(next)}`);
      if (found.status !== 200) return say(found.body.message);
      earlier = [...earlier, ...found.body.items];
      next = found.body.next;
      older.hidden = next === null;
      draw();
    } catch {
      say('No answer came back. Try again.');
    } finally {
      older.disabled = false;
    }
  });

  const form = element('form', [
    element('fieldset', [element('legend', 'Channels'), ...choice]),
    labelled('How', method),
    labelled('Only the newest this many (empty: all)', lastN),
    labelled('From', from),
    labelled('Person\'s ID, for "One person"', person),
    labelled('Sent after (UTC)', after),
    labelled('Sent before (UTC)', before),
    element('label', [keepPinned, ' Keep pinned messages']),
    press,
    element('p', 'Hold Shift while pressing Clear to start without being asked.'),
  ]);
  // Return in a field would otherwise load the page again.
  form.addEventListener('submit', (event) => event.preventDefault());

  refresh();
  return [element('h2', 'Clear'), form, said, dialog, element('h2', 'Clears'), list, older];
}
