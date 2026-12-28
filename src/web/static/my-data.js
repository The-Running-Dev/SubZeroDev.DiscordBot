// What the bot holds about the signed-in person, and the buttons that delete it.
// Server names come from Discord, so they only ever become text.

const some = (count, one, many) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

export function myDataPage({ element }, header, held, redraw) {
  const said = element('p', '', { role: 'status' });

  /** A first press only asks; the second deletes. */
  function deleting(label, address, done) {
    const first = element('button', label, { type: 'button' });
    const sure = element('button', `Yes, ${label.toLowerCase()}`, { type: 'button' });
    const keep = element('button', 'Keep it', { type: 'button' });
    const box = element('p', first);
    first.addEventListener('click', () => box.replaceChildren('This cannot be undone. ', sure, ' ', keep));
    keep.addEventListener('click', () => box.replaceChildren(first));
    sure.addEventListener('click', async () => {
      let answer = null;
      try {
        answer = await fetch(address, { method: 'DELETE' });
      } catch {
        // Said below.
      }
      if (answer?.status === 204) return done();
      box.replaceChildren(first);
      said.replaceChildren(answer === null ? 'The dashboard cannot be reached. Try again in a moment.' : (await answer.json()).message);
    });
    return box;
  }

  const server = ({ guildId, name, xp, warnings, punishments, mentions }) => element('section', [
    element('h2', name ?? `A server the bot is no longer in (${guildId})`),
    element('ul', [
      element('li', `${xp.toLocaleString('en-US')} XP`),
      element('li', some(warnings, 'warning', 'warnings')),
      element('li', some(punishments, 'punishment', 'punishments')),
      element('li', `Your ID in ${some(mentions, 'other record', 'other records')}`),
    ]),
    deleting('Delete for this server', `api/me/data/${guildId}`, redraw),
  ]);

  return [
    header('My data'),
    element('p', element('a', 'All servers', { href: '#' })),
    element('p', 'Deleting does not remove roles you hold or messages you posted. A temporary ban that is running still ends on time.'),
    ...(held.length === 0 ? [element('p', 'Apart from this sign-in, the bot holds nothing about you.')] : held.map(server)),
    deleting('Delete everything and sign out', 'api/me/data', async () => {
      await redraw();
    }),
    said,
  ];
}
