const features = { general: 'Log channel', clearing: 'Clearing', moderation: 'Moderation', welcome: 'Welcome', goodbye: 'Goodbye', autoRoles: 'Automatic roles', selfRoles: 'Self roles', levels: 'Level rewards' };
const doing = {
  clearInPlace: 'deleting messages', deleteThreads: 'deleting threads', recreateChannel: 'replacing channels', warn: 'warning members', timeout: 'timing out members',
  kick: 'kicking members', ban: 'banning members', slowMode: 'slow mode', grantRoles: 'giving roles', post: 'posting messages', react: 'reactions',
};
const permissions = {
  viewChannel: 'View Channel', readMessageHistory: 'Read Message History', manageMessages: 'Manage Messages', manageThreads: 'Manage Threads', connect: 'Connect',
  manageChannels: 'Manage Channels', manageServer: 'Manage Server', timeoutMembers: 'Timeout Members', kickMembers: 'Kick Members', banMembers: 'Ban Members',
  manageRoles: 'Manage Roles', addReactions: 'Add Reactions', sendMessages: 'Send Messages', attachFiles: 'Attach Files',
};

export function permissionSection({ element, marks }, channels, roles, gaps) {
  const channel = (id) => {
    const found = channels.find((one) => one.id === id);
    return found === undefined ? 'a new channel' : `${marks[found.kind]} ${found.name}`;
  };
  const role = (id) => roles.find((one) => one.id === id)?.name ?? 'a new role';

  function where({ channelIds, hiddenChannels }) {
    if (channelIds.length === 0 && hiddenChannels === 0) return 'the whole server';
    const hidden = hiddenChannels === 0 ? [] : [`${hiddenChannels} ${hiddenChannels === 1 ? 'channel' : 'channels'} you cannot see`];
    return [...channelIds.map(channel), ...hidden].join(', ');
  }

  const line = (gap) => {
    const what = `${features[gap.feature]}, ${doing[gap.capability]}`;
    if (gap.roleIds.length > 0) return `${what}: ${gap.roleIds.map(role).join(', ')} ranks equal to or above my highest role. Move my role higher.`;
    return `${what}: I need ${gap.missing.map((one) => permissions[one]).join(', ')} in ${where(gap)}.`;
  };

  return [
    element('h2', 'Missing permissions'),
    gaps.length === 0 ? element('p', 'Nothing is missing for what is turned on.') : element('ul', gaps.map((gap) => element('li', line(gap)))),
  ];
}
