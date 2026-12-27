const main = document.querySelector('main');

/** Names come from Discord, so they only ever become text. */
function element(tag, content, attributes = {}) {
  const made = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) made.setAttribute(name, value);
  made.append(...[content].flat().filter((one) => one !== null));
  return made;
}

async function ask(path) {
  const answer = await fetch(path);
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
  ];
}

const marks = { text: '#', announcement: '#', forum: '#', voice: '🔊', category: '▸', other: '#' };
const rights = { manageSettings: 'change settings', clearInPlace: 'delete messages', deleteThreads: 'delete threads', recreateChannel: 'replace channels' };

/** As Discord lists them: those in no category first, then each category with what is in it. */
function grouped(channels) {
  const categories = channels.filter((one) => one.kind === 'category');
  const inCategory = new Set(categories.map((one) => one.id));
  const rest = channels.filter((one) => one.kind !== 'category');
  return [...rest.filter((one) => !inCategory.has(one.parentId)), ...categories.flatMap((category) => [category, ...rest.filter((one) => one.parentId === category.id)])];
}

function server({ name, channels, roles, may }) {
  return [
    header(name),
    element('p', element('a', 'All servers', { href: '#' })),
    element('p', may.length === 0 ? 'You have no moderation rights in the whole server.' : `In the whole server you may ${may.map((one) => rights[one]).join(', ')}.`),
    element('h2', 'Channels'),
    element('ul', grouped(channels).map((channel) => element('li', `${marks[channel.kind]} ${channel.name}`))),
    element('h2', 'Roles'),
    element('ul', roles.map((role) => element('li', role.name))),
  ];
}

async function show() {
  const [, id] = /^#\/servers\/(\d+)$/.exec(location.hash) ?? [];
  let content;
  try {
    const { status, body } = await ask(id === undefined ? 'api/me' : `api/servers/${id}`);
    if (status === 401) content = [element('h1', 'Dashboard'), element('p', 'Sign in to see the servers you share with the bot.'), element('p', signIn())];
    else if (status !== 200) content = [element('p', body.message), element('p', element('a', 'All servers', { href: '#' }))];
    else content = id === undefined ? servers(body) : server(body);
  } catch {
    content = [element('p', 'The dashboard cannot be reached. Try again in a moment.')];
  }
  main.replaceChildren(...content.filter((one) => one !== null));
}

addEventListener('hashchange', show);
await show();
