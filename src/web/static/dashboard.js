import { clearSection } from './clear.js';
import { idIn, moderationSection } from './moderation.js';
import { scheduleSection } from './schedules.js';
import { selfRoleSection } from './selfroles.js';
import { permissionSection } from './permissions.js';
import { myDataPage } from './my-data.js';

const main = document.querySelector('main');

/** Names come from Discord, so they only ever become text. */
function element(tag, content, attributes = {}) {
  const made = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) made.setAttribute(name, value);
  made.append(...[content].flat().filter((one) => one !== null));
  return made;
}

async function ask(path, options) {
  const answer = await fetch(path, options);
  return { status: answer.status, body: await answer.json() };
}

const signIn = () => element('a', 'Sign in with Discord', { class: 'button', href: `auth/sign-in?returnTo=${encodeURIComponent(`/${location.hash}`)}` });

function header(title) {
  const out = element('button', 'Sign out', { type: 'button' });
  out.addEventListener('click', async () => {
    await fetch('auth/sign-out', { method: 'POST' });
    location.hash = '';
    await show();
  });
  return element('header', [element('h1', title), out]);
}

function servers({ servers: list, inviteLink }) {
  return [
    header('Your servers'),
    list.length === 0
      ? element('p', 'You and the bot share no server yet.')
      : element('ul', list.map(({ id, name }) => element('li', element('a', name, { href: `#/servers/${id}` })))),
    inviteLink === null ? null : element('p', element('a', 'Invite the bot to a server', { class: 'button', href: inviteLink })),
    element('p', element('a', 'What the bot holds about you', { href: '#/my-data' })),
  ];
}

const marks = { text: '#', announcement: '#', forum: '#', voice: '🔊', category: '▸', other: '#' };
const rights = { manageSettings: 'change settings', clearInPlace: 'delete messages', deleteThreads: 'delete threads', recreateChannel: 'replace channels', warn: 'warn members', timeout: 'time out members', kick: 'kick members', ban: 'ban members', viewHistory: 'see the history of members' };

/** As Discord lists them: those in no category first, then each category with what is in it. */
function grouped(channels) {
  const categories = channels.filter((one) => one.kind === 'category');
  const inCategory = new Set(categories.map((one) => one.id));
  const rest = channels.filter((one) => one.kind !== 'category');
  return [...rest.filter((one) => !inCategory.has(one.parentId)), ...categories.flatMap((category) => [category, ...rest.filter((one) => one.parentId === category.id)])];
}

/** One part of the settings with its own Save button. `change` reads the form; `redraw` shows what is now saved. */
function form(id, feature, saved, fields, change, redraw) {
  const save = element('button', 'Save');
  const made = element('form', [...fields, save]);
  made.addEventListener('submit', async (event) => {
    event.preventDefault();
    save.disabled = true;
    let note;
    try {
      const { status, body } = await ask(`api/servers/${id}/settings/${feature}`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...change(), revision: saved.revision }),
      });
      if (status === 200) return redraw(body, 'Saved.');
      // Somebody else saved first: what they saved takes the place of what was typed here.
      // A refusal for want of a permission answers 409 too, and leaves what was typed.
      if (status === 409 && body.details?.current) return redraw(body.details.current, body.message);
      note = body.message;
    } catch {
      note = 'The dashboard cannot be reached. Nothing may have been saved.';
    }
    save.disabled = false;
    made.querySelector('[role=status]')?.remove();
    made.append(element('p', note, { role: 'status' }));
  });
  return made;
}

const labelled = (text, control) => element('label', [`${text} `, control]);

function generalForm(id, saved, channels, note) {
  const takesMessages = channels.filter((one) => one.kind === 'text' || one.kind === 'announcement' || one.kind === 'voice');
  const { logChannelId, timeZone } = saved.config;
  const choice = element('select', [
    element('option', 'No log channel', { value: '' }),
    ...takesMessages.map((one) => element('option', `${marks[one.kind]} ${one.name}`, { value: one.id })),
    // A chosen channel that is gone, or that this person cannot see, stays chosen until somebody picks another.
    logChannelId !== null && !takesMessages.some((one) => one.id === logChannelId) ? element('option', 'A channel you cannot see', { value: logChannelId }) : null,
  ]);
  choice.value = logChannelId ?? '';
  const zone = element('input', [], { type: 'text', value: timeZone, maxlength: '64', required: '' });
  const made = form(id, 'general', saved, [element('p', labelled('Log channel', choice)), element('p', labelled('Time zone', zone))],
    () => ({ enabled: true, config: { logChannelId: choice.value === '' ? null : choice.value, timeZone: zone.value.trim() } }),
    (next, message) => made.replaceWith(generalForm(id, next, channels, message)));
  if (note !== undefined) made.append(element('p', note, { role: 'status' }));
  return made;
}

/** A feature that is only switched on or off here. */
function switchForm(id, feature, label, saved, note) {
  const on = element('input', [], { type: 'checkbox' });
  on.checked = saved.enabled;
  const made = form(id, feature, saved, [element('p', labelled(label, on))],
    () => ({ enabled: on.checked, config: {} }),
    (next, message) => made.replaceWith(switchForm(id, feature, label, next, message)));
  if (note !== undefined) made.append(element('p', note, { role: 'status' }));
  return made;
}

/** The welcome and the goodbye: a channel and a text. */
function greetingForm(id, feature, label, hint, saved, channels, note) {
  const takesMessages = channels.filter((one) => one.kind === 'text' || one.kind === 'announcement' || one.kind === 'voice');
  const { channelId, text } = saved.config;
  const on = element('input', [], { type: 'checkbox' });
  on.checked = saved.enabled;
  const choice = element('select', [
    element('option', 'No channel', { value: '' }),
    ...takesMessages.map((one) => element('option', `${marks[one.kind]} ${one.name}`, { value: one.id })),
    channelId !== null && !takesMessages.some((one) => one.id === channelId) ? element('option', 'A channel you cannot see', { value: channelId }) : null,
  ], { name: `${feature}Channel` });
  choice.value = channelId ?? '';
  const written = element('textarea', text, { name: `${feature}Text`, maxlength: '1500', rows: '3', cols: '60' });
  const made = form(id, feature, saved, [
    element('p', labelled(`${label} is on`, on)),
    element('p', labelled(`${label} channel`, choice)),
    element('p', labelled(`${label} text`, written)),
    element('p', element('small', hint)),
  ], () => ({ enabled: on.checked, config: { channelId: choice.value === '' ? null : choice.value, text: written.value } }),
  (next, message) => made.replaceWith(greetingForm(id, feature, label, hint, next, channels, message)));
  if (note !== undefined) made.append(element('p', note, { role: 'status' }));
  return made;
}

function autoRolesForm(id, saved, roles, note) {
  const on = element('input', [], { type: 'checkbox' });
  on.checked = saved.enabled;
  const { roleIds } = saved.config;
  // A chosen role that is gone is still listed, so that it can be taken off.
  const listed = [...roles, ...roleIds.filter((one) => !roles.some((role) => role.id === one)).map((one) => ({ id: one, name: 'A role that is gone', managed: false }))];
  const boxes = listed.map((role) => {
    const box = element('input', [], { type: 'checkbox', name: 'autoRole', value: role.id });
    box.checked = roleIds.includes(role.id);
    box.disabled = role.managed && !box.checked;
    return box;
  });
  const made = form(id, 'autoRoles', saved, [
    element('p', labelled('Automatic roles are on', on)),
    element('fieldset', [element('legend', 'Roles given to new members, at most 10'), ...listed.map((role, at) => element('p', element('label', [boxes[at], ` ${role.name}`])))]),
  ], () => ({ enabled: on.checked, config: { roleIds: boxes.filter((box) => box.checked).map((box) => box.value) } }),
  (next, message) => made.replaceWith(autoRolesForm(id, next, roles, message)));
  if (note !== undefined) made.append(element('p', note, { role: 'status' }));
  return made;
}

/** One row for each role that is given at a level. */
function rewardList(rewards, roles) {
  const rows = [];
  const list = element('ul', []);
  const add = element('button', 'Add a reward', { type: 'button' });
  function show() {
    list.replaceChildren(...rows.map((one) => one.made));
    add.disabled = rows.length >= 50;
  }
  function row({ level, roleId }) {
    const at = element('input', [], { type: 'number', name: 'rewardLevel', min: '1', max: '1000', step: '1', value: `${level}`, required: '' });
    const option = (value, name, off = false) => element('option', name, { value, ...(value === roleId ? { selected: '' } : {}), ...(off ? { disabled: '' } : {}) });
    const role = element('select', [
      option('', 'Choose a role'),
      ...roles.map((one) => option(one.id, one.name, one.managed && one.id !== roleId)),
      // A chosen role that is gone stays chosen until somebody picks another or removes the reward.
      roleId !== '' && !roles.some((one) => one.id === roleId) ? option(roleId, 'A role that is gone') : null,
    ], { name: 'rewardRole', required: '' });
    const remove = element('button', 'Remove', { type: 'button' });
    const one = { made: element('li', [labelled('At level', at), ' ', labelled('give', role), ' ', remove]), read: () => ({ level: Number(at.value), roleId: role.value }) };
    remove.addEventListener('click', () => {
      rows.splice(rows.indexOf(one), 1);
      show();
    });
    rows.push(one);
  }
  for (const reward of rewards) row(reward);
  show();
  add.addEventListener('click', () => {
    row({ level: '', roleId: '' });
    show();
  });
  return {
    fields: element('fieldset', [element('legend', 'Roles given at a level, at most 50. None is taken away again.'), list, add]),
    value: () => rows.map((one) => one.read()),
  };
}

function levelsForm(id, saved, channels, roles, note) {
  const on = element('input', [], { type: 'checkbox' });
  on.checked = saved.enabled;
  const { xpPerMessage, cooldownSeconds, xpPerVoiceMinute, excludedChannelIds } = saved.config;
  const rewards = rewardList(saved.config.rewards, roles);
  const voice = element('input', [], { type: 'number', name: 'xpPerVoiceMinute', min: '0', max: '1000', step: '1', value: `${xpPerVoiceMinute}`, required: '' });
  const rate = element('input', [], { type: 'number', name: 'xpPerMessage', min: '0', max: '1000', step: '1', value: `${xpPerMessage}`, required: '' });
  const wait = element('input', [], { type: 'number', name: 'cooldownSeconds', min: '0', max: '3600', step: '1', value: `${cooldownSeconds}`, required: '' });
  const holding = channels.filter((one) => one.holdsMessages);
  // An excluded channel that is gone, or that this person cannot see, is still listed, so that it can be taken off.
  const listed = [...holding, ...excludedChannelIds.filter((one) => !holding.some((channel) => channel.id === one)).map((one) => ({ id: one, kind: 'text', name: 'A channel you cannot see' }))];
  const boxes = listed.map((channel) => {
    const box = element('input', [], { type: 'checkbox', name: 'excludedChannel', value: channel.id });
    box.checked = excludedChannelIds.includes(channel.id);
    return box;
  });
  const made = form(id, 'levels', saved, [
    element('p', labelled('Levels are on', on)),
    element('p', labelled('XP for a message', rate)),
    element('p', labelled('Seconds before a member earns again', wait)),
    element('p', labelled('XP for a minute in a voice channel with someone else (0 turns it off)', voice)),
    element('fieldset', [element('legend', 'Channels where nothing is earned, with their threads'), ...listed.map((channel, at) => element('p', element('label', [boxes[at], ` ${marks[channel.kind]} ${channel.name}`])))]),
    rewards.fields,
  ], () => ({
    enabled: on.checked,
    config: { xpPerMessage: Number(rate.value), cooldownSeconds: Number(wait.value), xpPerVoiceMinute: Number(voice.value), rewards: rewards.value(), excludedChannelIds: boxes.filter((box) => box.checked).map((box) => box.value) },
  }),
  (next, message) => made.replaceWith(levelsForm(id, next, channels, roles, message)));
  if (note !== undefined) made.append(element('p', note, { role: 'status' }));
  return made;
}

/** Adds to or takes from the XP of one member. The server judges who may, as it does for the command. */
function xpForm(id, roles) {
  const member = element('input', [], { type: 'text', name: 'xpMember', inputmode: 'numeric', maxlength: '32' });
  const change = element('input', [], { type: 'text', name: 'xpChange', maxlength: '11' });
  const reason = element('input', [], { type: 'text', name: 'xpReason', maxlength: '400' });
  const button = element('button', 'Change XP', { type: 'button' });
  const said = element('p', '', { role: 'status' });
  const say = (text) => said.replaceChildren(text);
  const named = (ids) => ids.map((one) => roles.find((role) => role.id === one)?.name ?? one).join(', ');
  button.addEventListener('click', async () => {
    say('');
    const who = idIn(member.value);
    if (who === undefined) return say('Give the ID of the member.');
    if (!/^\s*[+-]?\d+\s*$/.test(change.value)) return say('Give a whole number of XP; one below 0 takes some away.');
    button.disabled = true;
    try {
      const { status, body } = await ask(`api/servers/${id}/members/${who}/xp`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ change: Number(change.value), reason: reason.value }),
      });
      if (status !== 200) return say(body.message);
      const { before, after, level, rewardsGiven, rewardsKept } = body;
      say([`Now ${after.toLocaleString('en-US')} XP and level ${level}. Before: ${before.toLocaleString('en-US')} XP.`,
        rewardsGiven.length > 0 ? ` Given: ${named(rewardsGiven)}.` : '',
        rewardsKept.length > 0 ? ` Kept, although it is for a higher level: ${named(rewardsKept)}.` : ''].join(''));
    } catch {
      say('The dashboard cannot be reached. It may or may not have been done.');
    } finally {
      button.disabled = false;
    }
  });
  return [element('h3', 'Correct XP'), labelled('Member', member), labelled('XP to add', change), labelled('Reason', reason), button, said];
}

/** The leaderboard names members by their ID, which is all the bot keeps of them. */
function leaderList(id, { items, next }) {
  const entry = (one) => element('li', `Member ${one.userId}: level ${one.level}, ${one.xp.toLocaleString('en-US')} XP`);
  const list = element('ol', items.map(entry));
  const more = element('button', 'Show more', { type: 'button' });
  let after = next;
  more.hidden = after === null;
  more.addEventListener('click', async () => {
    const { status, body } = await ask(`api/servers/${id}/leaderboard?after=${after}`);
    if (status !== 200) return;
    list.append(...body.items.map(entry));
    after = body.next;
    more.hidden = after === null;
  });
  return [element('h2', 'Leaderboard'), items.length === 0 ? element('p', 'Nobody has any XP yet.') : list, more];
}

const spans = [['60000', 'minutes'], ['3600000', 'hours'], ['86400000', 'days']];

function moderationForm(id, saved, note) {
  const on = element('input', [], { type: 'checkbox' });
  on.checked = saved.enabled;
  const { rule } = saved.config;
  const number = (name, value) => element('input', [], { type: 'text', name, inputmode: 'numeric', value, maxlength: '8' });
  const warnings = number('ruleWarnings', rule === null ? '3' : String(rule.warnings));
  const punishment = element('select', [['', 'Nothing'], ['timeout', 'Timeout'], ['kick', 'Kick'], ['ban', 'Ban']]
    .map(([value, text]) => element('option', text, { value })), { name: 'rulePunishment' });
  punishment.value = rule?.punishment.kind ?? '';
  // The largest unit that says the saved length exactly.
  const lasting = rule?.punishment.durationMs ?? null;
  const [size] = [...spans].reverse().find(([one]) => lasting !== null && lasting % Number(one) === 0) ?? spans[rule === null ? 1 : 0];
  const amount = number('ruleAmount', lasting === null ? (rule === null ? '1' : '') : String(lasting / Number(size)));
  const unit = element('select', spans.map(([value, text]) => element('option', text, { value })), { name: 'ruleUnit' });
  unit.value = size;
  const chosen = () => {
    const kind = punishment.value;
    if (kind === '') return null;
    // What is not a number is sent as it is, and the server says what is wrong with it.
    const of = (text, times) => (/^\s*\d+\s*$/.test(text) ? Number(text) * times : text);
    const durationMs = amount.value.trim() === '' && kind === 'ban' ? null : of(amount.value, Number(unit.value));
    return { warnings: of(warnings.value, 1), punishment: kind === 'kick' ? { kind } : { kind, durationMs } };
  };
  const made = form(id, 'moderation', saved, [
    element('p', labelled('Moderation is on', on)),
    element('p', [labelled('After this many warnings', warnings), ' ', labelled('do', punishment)]),
    element('p', element('label', ['Lasting (a timeout needs this; empty bans for good) ', amount, ' ', unit])),
  ], () => ({ enabled: on.checked, config: { rule: chosen() } }),
  (next, message) => made.replaceWith(moderationForm(id, next, message)));
  if (note !== undefined) made.append(element('p', note, { role: 'status' }));
  return made;
}

const logLabels = {
  actor: 'Asked by', member: 'Member', punishment: 'Punishment', needs: 'Needs', reason: 'Reason', duration: 'For', seconds: 'Seconds', author: 'Messages by', method: 'Method', deleted: 'Messages deleted', undeletable: 'Could not be deleted',
  threadsDeleted: 'Threads deleted', threadsKept: 'Threads kept', replaced: 'Channels replaced', channels: 'Number of channels', failed: 'Channels with a problem', notCleared: 'Channels not cleared', role: 'Role', cause: 'Cause',
};

function logEntry({ at, summary, details, posted }, channels) {
  const facts = Object.entries(details).flatMap(([key, value]) => {
    if (value === null) return [];
    if (!/^channel\d*$/.test(key)) return [`${logLabels[key] ?? key}: ${value}`];
    const channel = channels.find((one) => one.id === value);
    return [channel ? `${marks[channel.kind]} ${channel.name}` : `Channel ${value}`];
  });
  return element('li', [
    element('time', new Date(at).toLocaleString(), { datetime: new Date(at).toISOString() }),
    ` ${summary}`,
    posted ? null : element('em', ' (not posted)'),
    facts.length === 0 ? null : element('ul', facts.map((fact) => element('li', fact))),
  ]);
}

function logList(id, { items, next }, channels) {
  const list = element('ul', items.map((entry) => logEntry(entry, channels)));
  const older = element('button', 'Show older', { type: 'button' });
  let after = next;
  older.hidden = after === null;
  older.addEventListener('click', async () => {
    const { status, body } = await ask(`api/servers/${id}/log?after=${after}`);
    if (status !== 200) return;
    list.append(...body.items.map((entry) => logEntry(entry, channels)));
    after = body.next;
    older.hidden = after === null;
  });
  return [element('h2', 'Log'), items.length === 0 ? element('p', 'Nothing has been logged yet.') : list, older];
}

function server({ id, name, channels, roles, may }, settings, log, schedules, selfRoles, leaders, gaps) {
  return [
    header(name),
    element('p', element('a', 'All servers', { href: '#' })),
    element('p', may.length === 0 ? 'You have no moderation rights in the whole server.' : `In the whole server you may ${may.map((one) => rights[one]).join(', ')}.`),
    ...(gaps === null ? [] : permissionSection({ element, marks }, channels, roles, gaps)),
    ...(settings === null ? [] : [element('h2', 'Settings'), generalForm(id, settings.general, channels), switchForm(id, 'clearing', 'Clearing is on', settings.clearing), moderationForm(id, settings.moderation),
      greetingForm(id, 'welcome', 'Welcome', '{member} mentions the new member, {server} is the server and {count} its members.', settings.welcome, channels),
      greetingForm(id, 'goodbye', 'Goodbye', '{member} is their name, {server} is the server and {count} its members.', settings.goodbye, channels),
      autoRolesForm(id, settings.autoRoles, roles), switchForm(id, 'selfRoles', 'Self roles are on', settings.selfRoles),
      levelsForm(id, settings.levels, channels, roles)]),
    ...clearSection({ element, ask, grouped, labelled, marks }, id, channels),
    ...moderationSection({ element, ask, grouped, labelled, marks }, id, channels, may),
    schedules === null || settings === null ? null : scheduleSection({ element, ask, grouped, labelled, marks }, id, channels, settings.general.config.timeZone, schedules),
    selfRoles === null ? null : selfRoleSection({ element, ask, labelled, marks }, id, channels, roles, selfRoles),
    ...(leaders === null ? [] : leaderList(id, leaders)),
    ...(leaders === null || settings === null ? [] : xpForm(id, roles)),
    ...(log === null ? [] : logList(id, log, channels)),
    element('h2', 'Channels'),
    element('ul', grouped(channels).map((channel) => element('li', `${marks[channel.kind]} ${channel.name}`))),
    element('h2', 'Roles'),
    element('ul', roles.map((role) => element('li', role.name))),
  ];
}

async function show() {
  const [, id] = /^#\/servers\/(\d+)$/.exec(location.hash) ?? [];
  const mine = location.hash === '#/my-data';
  let content;
  try {
    const { status, body } = await ask(mine ? 'api/me/data' : id === undefined ? 'api/me' : `api/servers/${id}`);
    if (status === 401) content = [element('h1', 'Dashboard'), element('p', 'Sign in to see the servers you share with the bot.'), element('p', signIn())];
    else if (status !== 200) content = [element('p', body.message), element('p', element('a', 'All servers', { href: '#' }))];
    else if (mine) content = myDataPage({ element }, header, body.servers, show);
    else if (id === undefined) content = servers(body);
    else {
      // Each is shown only to who may have it; a refusal leaves that part out.
      const [settings, log, schedules, selfRoles, leaders, gaps] = await Promise.all(['settings', 'log', 'schedules', 'self-roles', 'leaderboard', 'permissions'].map((part) => ask(`api/servers/${id}/${part}`)));
      const had = (answer) => (answer.status === 200 ? answer.body : null);
      content = server(body, had(settings), had(log), had(schedules), had(selfRoles), had(leaders), had(gaps));
    }
  } catch {
    content = [element('p', 'The dashboard cannot be reached. Try again in a moment.')];
  }
  main.replaceChildren(...content.filter((one) => one !== null));
}

addEventListener('hashchange', show);
await show();
