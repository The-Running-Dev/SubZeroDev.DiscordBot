// The dashboard's part for the messages where members choose roles. Who may do what is judged by the server; this only asks and shows.
// Names that come from Discord go into the page as text only.

const takesMessages = ['text', 'announcement', 'voice'];
const styleNames = { buttons: 'Buttons', menu: 'Menu', reactions: 'Reactions' };

export function selfRoleSection({ element, ask, labelled, marks }, server, channels, roles, first) {
  const address = `api/servers/${server}/self-roles`;
  const send = (method, body) => ({ method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  const named = (id) => {
    const channel = channels.find((one) => one.id === id);
    return channel ? `${marks[channel.kind] ?? '#'} ${channel.name}` : 'a channel you cannot see or that is gone';
  };
  const said = element('p', '', { role: 'status' });
  const say = (text) => said.replaceChildren(text);
  const list = element('div', []);

  const offeredChannels = channels.filter((one) => takesMessages.includes(one.kind));
  const channelOptions = offeredChannels.map((one) => element('option', named(one.id), { value: one.id }));
  const channel = element('select', channelOptions, { name: 'selfRoleChannel' });
  const text = element('textarea', '', { name: 'selfRoleText', maxlength: '1500', rows: '3', cols: '60' });
  const style = element('select', Object.entries(styleNames).map(([value, name]) => element('option', name, { value })), { name: 'selfRoleStyle' });
  const onePick = element('input', [], { type: 'checkbox', name: 'selfRoleOnePick' });

  // One line for each role: whether it is offered, and what its button or menu entry says.
  const rows = new Map();
  const choices = element('div', []);
  function line({ id, name, managed }) {
    const offered = element('input', [], { type: 'checkbox', name: `offer-${id}`, value: id });
    const label = element('input', [], { type: 'text', name: `label-${id}`, maxlength: '80', value: name.slice(0, 80) });
    const emoji = element('input', [], { type: 'text', name: `emoji-${id}`, maxlength: '60', size: '8' });
    offered.disabled = managed;
    const made = element('p', [element('label', [offered, ` ${name}`]), ' ', labelled('Label', label), ' ', labelled('Emoji', emoji)]);
    rows.set(id, { name, managed, offered, label, emoji, made });
  }
  roles.forEach(line);

  const press = element('button', 'Post message', { type: 'button' });
  const stop = element('button', 'Stop changing', { type: 'button' });
  // The message being changed, or null while a new one is written.
  let changing = null;

  function fill(view) {
    changing = view;
    // A channel this person cannot see, or that is gone, stays chosen until they pick another.
    const unseen = view && !offeredChannels.some((one) => one.id === view.channelId);
    channel.replaceChildren(...channelOptions, ...(unseen ? [element('option', 'A channel you cannot see', { value: view.channelId })] : []));
    channel.value = view?.channelId ?? (offeredChannels[0]?.id ?? '');
    text.value = view?.text ?? '';
    style.value = view?.style ?? 'buttons';
    style.disabled = view !== null;
    onePick.checked = view?.onePick ?? false;
    // A role that is offered but gone is listed while its message is changed, so that it can be taken off.
    for (const [id, row] of rows) if (row.gone) rows.delete(id);
    for (const option of view?.options ?? []) {
      if (rows.has(option.roleId)) continue;
      line({ id: option.roleId, name: 'A role that is gone', managed: false });
      rows.get(option.roleId).gone = true;
    }
    for (const [id, row] of rows) {
      const option = view?.options.find((one) => one.roleId === id);
      row.offered.checked = option !== undefined;
      row.offered.disabled = row.managed && !option;
      row.label.value = option?.label ?? row.name.slice(0, 80);
      row.emoji.value = option?.emoji ?? '';
    }
    choices.replaceChildren(...[...rows.values()].map((row) => row.made));
    press.replaceChildren(view ? 'Save changes' : 'Post message');
    stop.hidden = !view;
  }

  /** What the form asks for. The roles that were offered keep their order; new ones follow. */
  function read() {
    const before = (changing?.options ?? []).map((one) => one.roleId);
    const chosen = [...before, ...[...rows.keys()].filter((id) => !before.includes(id))].filter((id) => rows.get(id).offered.checked);
    return {
      channelId: channel.value, text: text.value, style: style.value, onePick: onePick.checked,
      options: chosen.map((id) => ({ roleId: id, label: rows.get(id).label.value, emoji: rows.get(id).emoji.value.trim() || null })),
    };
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
    const button = (name, work) => {
      const made = element('button', name, { type: 'button' });
      made.addEventListener('click', work);
      return made;
    };
    const about = [styleNames[view.style] ?? view.style, ...(view.onePick ? ['one pick only'] : []), ...(view.missing ? ['the message is gone'] : [])].join(', ');
    return element('li', [
      `${named(view.channelId)}: ${view.text.length > 80 ? `${view.text.slice(0, 80)}…` : view.text} (${about}) `,
      button('Change', () => {
        fill(view);
        say('');
      }),
      ' ',
      ...(view.missing ? [button('Post again', () => change(`/${view.id}/repost`, send('POST'), 'Posted again.')), ' '] : []),
      button('Remove', async () => {
        if (await change(`/${view.id}`, send('DELETE'), 'Removed.') && changing?.id === view.id) fill(null);
      }),
    ]);
  }

  function draw(views) {
    list.replaceChildren(views.length === 0 ? element('p', 'There are no such messages.') : element('ul', views.map(row)));
  }

  press.addEventListener('click', async () => {
    const view = changing;
    press.disabled = true;
    say('');
    const done = await change(view ? `/${view.id}` : '', send(view ? 'PUT' : 'POST', read()), view ? 'Saved.' : 'Posted.');
    press.disabled = false;
    // Another message may have been picked meanwhile.
    if (done && changing === view) fill(null);
  });
  stop.addEventListener('click', () => {
    fill(null);
    say('');
  });

  fill(null);
  draw(first);
  return element('section', [
    element('h2', 'Messages where members choose roles'),
    list,
    element('p', labelled('Channel', channel)),
    element('p', labelled('Message', text)),
    element('p', labelled('Choose with', style)),
    element('p', labelled('One pick only', onePick)),
    element('fieldset', [element('legend', 'Roles offered, at most 25, or 20 with reactions, where each needs an emoji'), choices]),
    element('p', [press, ' ', stop]),
    said,
  ], { id: 'selfRoles' });
}
