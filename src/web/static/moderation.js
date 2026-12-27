// The dashboard's part for timeouts, kicks and slow mode. Who may do what is judged by the server; this only asks and shows.
// Names that come from Discord go into the page as text only.

const units = [['60000', 'minutes'], ['3600000', 'hours'], ['86400000', 'days']];

export function moderationSection({ element, ask, grouped, labelled, marks }, server, channels, may) {
  const said = element('p', '', { role: 'status' });
  const say = (text) => said.replaceChildren(text);
  const buttons = [];

  /** Sends one request and says what came of it. */
  async function send(path, method, body, done) {
    say('');
    for (const button of buttons) button.disabled = true;
    try {
      const answer = await ask(`api/servers/${server}/${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      say(answer.status === 200 ? done : answer.body.message);
    } catch {
      say('The dashboard cannot be reached. It may or may not have been done.');
    }
    for (const button of buttons) button.disabled = false;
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
    // An ID, or a mention of one, and nothing else: digits in a name are not an ID.
    const who = /^\s*(?:<@!?)?(\d+)>?\s*$/.exec(member.value)?.[1];
    if (who === undefined) return say('Give the ID of the member.');
    return send(`members/${who}/${what}`, 'POST', { reason: reason.value, ...extra }, done);
  };

  const onMembers = [];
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
    onMembers.push(kick);
  }
  const members = onMembers.length === 0 ? null : element('div', [
    element('p', labelled('Member ID', member)),
    element('p', labelled('Reason', reason)),
    ...onMembers,
  ]);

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
  ];
}
