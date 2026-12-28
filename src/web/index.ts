import { readFileSync } from 'node:fs';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { type Access, type AccessError, type Capability, invitePermissions } from '../access/index.ts';
import { type Actor, type GuildId, type Log, parseSnowflake } from '../core/index.ts';
import type { DiscordClient, GuildView } from '../discord/index.ts';
import { type Identity, type Session, sessionLasts } from '../identity/index.ts';
import type { Journal } from '../journal/index.ts';
import type { Levels } from '../levels/index.ts';
import { type ClearingDoor, createClearRoutes } from './clears.ts';
import { createModerationRoutes, type ModeratingDoor } from './moderation.ts';
import type { Servers } from '../servers/index.ts';
import { createScheduleRoutes, type SchedulingDoor } from './schedules.ts';
import { createSelfRoleRoutes, type SelfRoleDoor } from './self-roles.ts';
import { type Feature, features, type Settings, type SettingsError } from '../settings/index.ts';
import { createGate } from './gate.ts';
import { createXpRoute } from './xp.ts';

export interface WebNeeds {
  identity: Identity;
  servers: Pick<Servers, 'permissionReport' | 'myData' | 'eraseMyData'>;
  access: Access;
  settings: Pick<Settings, 'view' | 'change'>;
  journal: Pick<Journal, 'list'>;
  clearing: ClearingDoor;
  schedules: SchedulingDoor;
  moderation: ModeratingDoor;
  roles: SelfRoleDoor;
  levels: Pick<Levels, 'adjustXp' | 'leaderboard'>;
  discord: Pick<DiscordClient, 'applicationId' | 'guild' | 'status'>;
  log: Log;
  publicUrl: string;
  sourceUrl: string;
  version: string;
}

interface Call { request: IncomingMessage; response: ServerResponse; url: URL; cookies: Map<string, string> }

/** How long someone has to agree at Discord. */
const signingInLasts = 10 * 60;
const signInFailed = "Sign-in didn't work, try again";
/** What a person may do in a server as a whole. */
const capabilities: Capability[] = ['manageSettings', 'clearInPlace', 'deleteThreads', 'recreateChannel', 'warn', 'timeout', 'kick', 'ban', 'viewHistory'];

/** More than a request naming every channel a server can have. */
const longestBody = 16 * 1024;

const file = (name: string): string => readFileSync(new URL(`static/${name}`, import.meta.url), 'utf8');
const escaped = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Answers everything on the dashboard's port but the health address. */
export function createWeb({ identity, servers, access, settings, journal, clearing, schedules, moderation, roles, levels, discord, log, publicUrl, sourceUrl, version }: WebNeeds): RequestListener {
  const own = new URL(publicUrl);
  const base = `${own.pathname.replace(/\/$/, '')}/`;
  const secure = own.protocol === 'https:';
  // With this prefix a browser refuses a cookie of the same name that a neighbouring subdomain tries to set.
  const sessionCookie = secure ? '__Host-session' : 'session';
  const stateCookie = secure ? '__Host-sign-in' : 'sign-in';
  const template = file('page.html');
  const assets: Record<string, { type: string; body: string }> = {
    '/dashboard.js': { type: 'text/javascript', body: file('dashboard.js') },
    '/clear.js': { type: 'text/javascript', body: file('clear.js') },
    '/schedules.js': { type: 'text/javascript', body: file('schedules.js') },
    '/permissions.js': { type: 'text/javascript', body: file('permissions.js') },
    '/moderation.js': { type: 'text/javascript', body: file('moderation.js') },
    '/selfroles.js': { type: 'text/javascript', body: file('selfroles.js') },
    '/my-data.js': { type: 'text/javascript', body: file('my-data.js') },
    '/dashboard.css': { type: 'text/css', body: file('dashboard.css') },
  };

  // Anyone can send these, so only so much of what they make the bot ask Discord goes on; commands and clears need the rest.
  // One sign-in asks three questions, and looking at the dashboard one for each server.
  const signIns = createGate({ atOnce: 4, burst: 20, aSecond: 1 });
  const questions = createGate({ atOnce: 8, burst: 100, aSecond: 10 });

  const cookie = (name: string, value: string, seconds: number): string => `${name}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
  const inviteLink = (): string | null => {
    const clientId = discord.applicationId();
    return clientId === null ? null : `https://discord.com/oauth2/authorize?${new URLSearchParams({ client_id: clientId, scope: 'bot applications.commands', permissions: String(invitePermissions) })}`;
  };

  function send({ response }: Call, status: number, type: string, body: string, headers: Record<string, string | string[]> = {}): void {
    response.writeHead(status, {
      'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
      'content-security-policy': "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'", ...headers,
    });
    response.end(body);
  }
  const json = (call: Call, status: number, body: unknown, headers?: Record<string, string>): void => send(call, status, 'application/json', JSON.stringify(body), headers);
  const refuse = (call: Call, status: number, code: string, message: string, details: object = {}): void => json(call, status, { code, message, details });
  const notFound = (call: Call): void => refuse(call, 404, 'notFound', 'There is nothing here.');
  const unavailable = (call: Call): void => refuse(call, 503, 'unavailable', 'Discord or the database cannot be reached. Try again in a moment.');

  const tooMany = (call: Call): void => refuse(call, 429, 'tooMany', 'Too many requests just now. Try again in a moment.');

  /** The dashboard itself, or with `message` a page that only says it and offers to sign in. */
  function page(call: Call, status: number, message?: string, headers?: Record<string, string | string[]>): void {
    const content = message === undefined ? '<p>Loading…</p>' : `<p>${escaped(message)}</p><p><a class="button" href="auth/sign-in">Sign in with Discord</a></p>`;
    const script = message === undefined ? '<script type="module" src="dashboard.js"></script>' : '';
    const body = template.replace(/\{\{(base|content|script|source)\}\}/g, (_, name: string) => ({ base: escaped(base), content, script, source: escaped(sourceUrl) })[name] as string);
    send(call, status, 'text/html', body, headers);
  }

  function signIn(call: Call): void {
    if (discord.applicationId() === null) {
      page(call, 503, 'The bot is not connected to Discord yet. Try again in a moment.');
      return;
    }
    const { redirectTo, stateCookie: state } = identity.beginSignIn(call.url.searchParams.get('returnTo') ?? '/');
    send(call, 303, 'text/plain', '', { location: redirectTo, 'set-cookie': cookie(stateCookie, state, signingInLasts) });
  }

  async function callback(call: Call): Promise<void> {
    // Only a code is taken to Discord; whoever said no there is answered without asking it.
    if (!call.url.searchParams.get('code')) return finishSignIn(call);
    // The cookie stays, so that loading the same address again can still finish.
    if (!(await signIns(1, () => finishSignIn(call)))) page(call, 429, 'Too many people are signing in just now. Try again in a moment.');
  }

  async function finishSignIn(call: Call): Promise<void> {
    const given = (name: string): string => call.url.searchParams.get(name) ?? '';
    const done = await identity.completeSignIn(given('code'), given('state'), call.cookies.get(stateCookie) ?? '');
    const forget = cookie(stateCookie, '', 0);
    if (!done.ok) return page(call, done.error.code === 'unavailable' ? 503 : 400, signInFailed, { 'set-cookie': forget });
    const session = cookie(sessionCookie, done.value.token, sessionLasts / 1000);
    send(call, 303, 'text/plain', '', { location: publicUrl + done.value.returnTo, 'set-cookie': [session, forget] });
  }

  function signOut(call: Call): void {
    const token = call.cookies.get(sessionCookie);
    if (token !== undefined) identity.signOut(token);
    send(call, 204, 'text/plain', '', { 'set-cookie': cookie(sessionCookie, '', 0) });
  }

  /** The session of whoever asks; without one the request is already answered. */
  function signedIn(call: Call): Session | null {
    const token = call.cookies.get(sessionCookie);
    const session = token === undefined ? null : identity.session(token);
    if (!session) refuse(call, 401, 'noSession', 'Sign in first.');
    return session;
  }

  async function me(call: Call): Promise<void> {
    const session = signedIn(call);
    if (!session) return;
    if (discord.status() !== 'ready') return unavailable(call);
    const asked = session.guildIds.filter((id) => discord.guild(id) !== null).length;
    if (!(await questions(asked, () => listServers(call, session)))) tooMany(call);
  }

  async function listServers(call: Call, session: Session): Promise<void> {
    const visible = await access.visibleGuilds(session.userId, session.guildIds);
    const servers = visible.map((id) => ({ id, name: discord.guild(id)?.name ?? '' })).sort((a, b) => a.name.localeCompare(b.name));
    json(call, 200, { userId: session.userId, servers, inviteLink: inviteLink() });
  }

  // What a person's own data needs is a session and nothing else: they may have left every server the bot is in.
  function myData(call: Call): void {
    const session = signedIn(call);
    if (!session) return;
    const held = servers.myData(session.userId).map((one) => ({ ...one, name: discord.guild(one.guildId)?.name ?? null }));
    json(call, 200, { servers: held });
  }

  /** `id` is the one server, or null for all of them, which signs the person out too. */
  async function eraseMyData(call: Call, id: string | null): Promise<void> {
    const session = signedIn(call);
    if (!session) return;
    const guild = id === null ? null : parseSnowflake(id) as GuildId | null;
    if (id !== null && guild === null) return notFound(call);
    const erased = await servers.eraseMyData(session.userId, guild);
    if (!erased.ok) return refuse(call, 503, 'notWritable', 'Nothing can be saved right now, so nothing was deleted. Try again in a moment.');
    send(call, 204, 'text/plain', '', guild === null ? { 'set-cookie': cookie(sessionCookie, '', 0) } : {});
  }

  /** Runs `work` for a signed-in person on a server they were in at sign-in; anything else is answered here. */
  async function inServer(call: Call, id: string, work: (actor: Actor, guild: GuildView) => Promise<void>, cost = 1): Promise<void> {
    const session = signedIn(call);
    if (!session) return;
    if (discord.status() !== 'ready') return unavailable(call);
    const guildId = parseSnowflake(id) as GuildId | null;
    const guild = guildId === null ? null : discord.guild(guildId);
    // Discord is asked only about servers the person was in at sign-in, so nobody can make the bot ask about others.
    if (guildId === null || !guild || !session.guildIds.includes(guildId)) return notFound(call);
    const actor = { guildId, userId: session.userId, via: 'dashboard' } as const;
    if (!(await questions(cost, () => work(actor, guild)))) tooMany(call);
  }

  function refused(call: Call, error: AccessError | SettingsError): void {
    switch (error.code) {
      case 'notInServer': notFound(call);
        return;
      case 'actorMissing': refuse(call, 403, 'notAllowed', error.capability === 'kick' || error.capability === 'ban'
        ? `A rule that ${error.capability}s can only be changed by someone with ${error.capability === 'ban' ? 'Ban' : 'Kick'} Members. Nothing was changed.`
        : error.capability === 'grantRoles' ? 'Choosing roles to give needs Manage Roles. Nothing was saved.'
        : 'You may not do this here. Nothing was changed.');
        return;
      case 'botMissing': refuse(call, 409, 'botMissing', error.capability === 'grantRoles' ? 'I need Manage Roles to give roles. Nothing was saved.' : 'I lack a permission for that. Nothing was saved.');
        return;
      case 'actorOutranked': refuse(call, 403, 'notAllowed', 'A chosen role ranks equal to or above your highest role. Nothing was saved.');
        return;
      case 'botOutranked': refuse(call, 409, 'botOutranked', 'A chosen role ranks equal to or above mine. Move my role higher first. Nothing was saved.');
        return;
      case 'roleNotGrantable': refuse(call, 400, 'invalid', 'A chosen role is gone or is managed by an integration. Nothing was saved.');
        return;
      case 'outdated': refuse(call, 409, 'outdated', 'Someone else saved first. These are their settings; yours were not saved.', { current: error.current });
        return;
      case 'invalid': refuse(call, 400, 'invalid', `${error.field} ${error.problem}. Nothing was saved.`, { field: error.field, problem: error.problem });
        return;
      default: unavailable(call);
    }
  }

  /** The body as JSON, or null when it is too long or is not JSON. */
  async function body(call: Call): Promise<unknown> {
    const parts: Buffer[] = [];
    let length = 0;
    for await (const part of call.request as AsyncIterable<Buffer>) {
      length += part.length;
      // What is over is read and dropped, so that the answer still arrives.
      if (length <= longestBody) parts.push(part);
    }
    if (length > longestBody) return null;
    try {
      return JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch {
      return null;
    }
  }

  async function showSettings(call: Call, actor: Actor): Promise<void> {
    const all = await settings.view(actor);
    if (!all.ok) return refused(call, all.error);
    json(call, 200, all.value);
  }

  async function showPermissions(call: Call, actor: Actor): Promise<void> {
    const gaps = await servers.permissionReport(actor);
    if (!gaps.ok) return refused(call, gaps.error);
    json(call, 200, gaps.value);
  }

  async function saveSettings(call: Call, actor: Actor, feature: Feature): Promise<void> {
    const given = await body(call);
    if (typeof given !== 'object' || given === null) return refuse(call, 400, 'invalid', 'That is not a settings document. Nothing was saved.');
    // The settings module checks each part; here they are only named.
    const { enabled, config, revision } = given as { enabled: boolean; config: never; revision: number };
    const saved = await settings.change(actor, feature, { enabled, config }, revision);
    if (!saved.ok) return refused(call, saved.error);
    json(call, 200, saved.value);
  }

  async function showLog(call: Call, actor: Actor): Promise<void> {
    const page = await journal.list(actor, { after: call.url.searchParams.get('after') ?? undefined });
    if (!page.ok) return refused(call, page.error);
    json(call, 200, page.value);
  }

  async function showLeaderboard(call: Call, actor: Actor): Promise<void> {
    const page = await levels.leaderboard(actor, { after: call.url.searchParams.get('after') ?? undefined });
    if (page.ok) return json(call, 200, page.value);
    if (page.error.module !== 'levels') return refused(call, page.error);
    if (page.error.code === 'featureOff') return refuse(call, 409, 'featureOff', 'Levels are turned off in this server.');
    refuse(call, 400, 'invalid', 'That is not a part of the leaderboard.');
  }

  const corrected = createXpRoute<Call>({ levels, json, refuse, notFound, body, inServer });
  const clears = createClearRoutes<Call>({ clearing, access, json, refuse, notFound, body, inServer });
  const scheduled = createScheduleRoutes<Call>({ schedules, access, json, refuse, notFound, body, inServer });

  const selfRoles = createSelfRoleRoutes<Call>({ roles, json, refuse, notFound, body, inServer });
  const moderated = createModerationRoutes<Call>({ moderation, access, json, refuse, notFound, unavailable, body, inServer });

  async function showServer(call: Call, actor: Actor, guild: GuildView): Promise<void> {
    const { id: guildId } = guild;
    const channels = [...guild.channels.values()].sort((a, b) => a.position - b.position);
    const [member, may, seen] = await Promise.all([
      access.check(actor, 'viewServer'),
      Promise.all(capabilities.map((cap) => access.check(actor, cap))),
      Promise.all(channels.map((channel) => access.check(actor, 'viewServer', channel.id))),
    ]);
    // A server the person is not in must look like one that does not exist.
    if (!member.ok) return member.error.code === 'notInServer' ? notFound(call) : unavailable(call);
    const shown = channels.filter((_, at) => seen[at]?.ok);
    const shownIds = new Set(shown.map((channel) => channel.id));
    json(call, 200, {
      id: guildId,
      name: guild.name,
      // A channel can be seen inside a category that cannot; not even that category's ID is told then.
      channels: shown.map(({ id, name, kind, parentId, slowModeSeconds }) => ({ id, name, kind, parentId: parentId !== null && shownIds.has(parentId) ? parentId : null, holdsMessages: kind === 'announcement' || slowModeSeconds !== null })),
      roles: [...guild.roles.values()].filter((role) => role.id !== (guildId as string)).sort((a, b) => b.position - a.position).map(({ id, name, managed }) => ({ id, name, managed })),
      may: capabilities.filter((_, at) => may[at]?.ok),
    });
  }

  async function answer(call: Call): Promise<void> {
    const { method = '' } = call.request;
    const read = method === 'GET' || method === 'HEAD';
    // A browser names the website a changing request comes from, and no page can make it say another.
    if (!read && call.request.headers.origin !== own.origin) return refuse(call, 403, 'wrongOrigin', 'Changes are taken only from this dashboard.');
    const path = call.url.pathname;
    if (path === '/auth/sign-out' && method === 'POST') return signOut(call);
    const [, clearsOf, clearsPath = ''] = /^\/api\/servers\/([^/]+)\/clears(\/.*)?$/.exec(path) ?? [];
    if (clearsOf !== undefined) {
      if (!(await clears(call, clearsOf, clearsPath))) notFound(call);
      return;
    }
    const [, schedulesOf, schedulesPath = ''] = /^\/api\/servers\/([^/]+)\/schedules(\/.*)?$/.exec(path) ?? [];
    if (schedulesOf !== undefined) {
      if (!(await scheduled(call, schedulesOf, schedulesPath))) notFound(call);
      return;
    }
    const [, selfRolesOf, selfRolesPath = ''] = /^\/api\/servers\/([^/]+)\/self-roles(\/.*)?$/.exec(path) ?? [];
    if (selfRolesOf !== undefined) {
      if (!(await selfRoles(call, selfRolesOf, selfRolesPath))) notFound(call);
      return;
    }
    const [, membersOf, member = '', act] = /^\/api\/servers\/([^/]+)\/members\/([^/]+)\/(warn|timeout|untimeout|kick|ban)$/.exec(path) ?? [];
    if (membersOf !== undefined && method === 'POST') return moderated.member(call, membersOf, member, act as 'warn' | 'timeout' | 'untimeout' | 'kick' | 'ban');
    const [, xpIn, earner = ''] = /^\/api\/servers\/([^/]+)\/members\/([^/]+)\/xp$/.exec(path) ?? [];
    if (xpIn !== undefined && method === 'POST') return corrected(call, xpIn, earner);
    const [, historyOf] = /^\/api\/servers\/([^/]+)\/history$/.exec(path) ?? [];
    if (historyOf !== undefined && read) return moderated.history(call, historyOf);
    const [, voidOf, warning = ''] = /^\/api\/servers\/([^/]+)\/warnings\/([0-9a-z]+)\/void$/.exec(path) ?? [];
    if (voidOf !== undefined && method === 'POST') return moderated.voidWarning(call, voidOf, warning);
    const [, punishedIn, punishment = '', decision] = /^\/api\/servers\/([^/]+)\/punishments\/([0-9a-z]+)\/(apply|dismiss)$/.exec(path) ?? [];
    if (punishedIn !== undefined && method === 'POST') return moderated.punishment(call, punishedIn, punishment, decision as 'apply' | 'dismiss');
    const [, slowOf, slowChannel = ''] = /^\/api\/servers\/([^/]+)\/channels\/([^/]+)\/slow-mode$/.exec(path) ?? [];
    if (slowOf !== undefined && method === 'PUT') return moderated.slowMode(call, slowOf, slowChannel);
    const [, server, section, part] = /^\/api\/servers\/([^/]+)(?:\/(settings|log|leaderboard|permissions)(?:\/([^/]+))?)?$/.exec(path) ?? [];
    if (method === 'PUT' && server !== undefined && section === 'settings') {
      const feature = features.find((one) => one === part);
      return feature === undefined ? notFound(call) : inServer(call, server, (actor) => saveSettings(call, actor, feature));
    }
    const [, dataIn] = /^\/api\/me\/data\/([^/]+)$/.exec(path) ?? [];
    if (method === 'DELETE' && (path === '/api/me/data' || dataIn !== undefined)) return eraseMyData(call, dataIn ?? null);
    if (!read) return notFound(call);
    if (path === '/') return page(call, 200);
    const asset = Object.hasOwn(assets, path) ? assets[path] : undefined;
    if (asset) return send(call, 200, asset.type, asset.body);
    if (path === '/auth/sign-in') return signIn(call);
    if (path === '/auth/callback') return callback(call);
    if (path === '/api/about') return json(call, 200, { version, sourceUrl, inviteLink: inviteLink() });
    if (path === '/api/me') return me(call);
    if (path === '/api/me/data') return myData(call);
    if (server !== undefined && part === undefined) {
      if (section === undefined) return inServer(call, server, (actor, guild) => showServer(call, actor, guild));
      const shown = section === 'settings' ? showSettings : section === 'log' ? showLog : section === 'permissions' ? showPermissions : showLeaderboard;
      return inServer(call, server, (actor) => shown(call, actor));
    }
    notFound(call);
  }

  return (request, response) => {
    const cookies = new Map((request.headers.cookie ?? '').split(';').map((pair) => {
      const at = pair.indexOf('=');
      return [pair.slice(0, at).trim(), pair.slice(at + 1).trim()] as const;
    }));
    // The base only makes a path into an address; a path that starts with two slashes must stay a path.
    const url = new URL(`http://dashboard${request.url?.startsWith('/') ? request.url : '/'}`);
    const call = { request, response, url, cookies };
    answer(call).catch((problem: unknown) => {
      // The address is left out: a sign-in's holds its code.
      log('error', 'web.failed', { problem: problem instanceof Error ? problem.message : typeof problem });
      if (!response.headersSent) unavailable(call);
      else response.destroy();
    });
  };
}
