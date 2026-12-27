# Brief — SubZeroDev.DiscordBot

> The problem, the non-goals and the definition of done are mine. A model may interrogate this
> file (`/brief`) or type it from my answers (`/interview`). It may not originate it from an idea.

## Problem
I want a Discord bot like MEE6 that is free and open source. The main thing I want from it is to
clear all messages from a channel, which is painful to do by hand.

## What we do instead today (and what it costs)
Messages are deleted by hand.

## Who it is for
Me, and anyone else who runs a Discord server. Two ways to use it:

- **Public bot:** I run one that anyone can invite to their server with a link.
- **Self-hosted:** the code is packaged so others can run their own copy with their own bot token.

## Non-goals
Ruled out:
- Music.
- Importing levels, warnings or settings from MEE6 or other bots.
- Archiving or recovering messages that were cleared.

Not in the first release, but wanted later (see Later releases):
- Automatic moderation: spam, link and bad-word filtering.
- Social media alerts, custom commands, games and AI features.
- Clearing by what a message contains: its text, links, attachments, embeds or polls.

## Definition of done
The first release contains all of the following. Nothing is released until all of it works.

**Clearing**
- One command empties a whole channel, including messages older than 14 days.
- Two methods are offered. The default deletes messages in place, so the channel stays the same.
  A separate, clearly warned option recreates the channel for a near-instant wipe.
- Filters clear only some messages: the last N, one user's, or older/newer than a date.
  A filter can also clear only messages from bots, or only messages from people.
- Scheduled clearing empties chosen channels on a repeating schedule, or removes messages past a set age.
  A schedule on a category also clears channels added to it later, and warns about this when it is set up.
- One command clears a list of channels or a whole category.
- Clearing works on text, announcement and forum channels, and on voice-channel chat. Clearing a forum
  deletes every post. Threads inside a cleared channel are deleted too. A thread or post with replies newer
  than the clear, or with pins that are being kept, stays, and only its old messages are deleted.
- A clear works on a channel of any size. Large ones run in the background with progress, and the bot
  points out that recreating the channel is faster.
- A full wipe deletes pinned messages, with a "keep pinned" choice on the command. Recreating the
  channel always loses them.
- Every clear started by hand first shows the channels, the method, a rough count of the messages to be
  deleted and a Confirm button. In a large channel the count may read "at least" a number. The
  confirmation can be skipped by holding Shift on the dashboard, or with an optional "skip
  confirmation" choice on the Discord command, off by default. This applies to every kind of clear.
- A schedule is confirmed once, when it is set up. If the bot was offline when clears were due, it runs
  one late clear on return, however many were missed, then goes back to the schedule.
- In a clear started by hand, channels that have not started within an hour are cancelled and I am told. Ones
  that have started always finish.

**Moderation**
- Warn, timeout, kick and ban commands. Bans can be permanent or end by themselves after a set time.
- A timeout can be removed early.
- Moderators can set a channel's slow mode.
- Members can be punished automatically after a number of warnings, for example a timeout after three.
  Moderators still give the warnings; the bot does not judge messages in this release (see Non-goals). If the moderator could
  not give that punishment themselves, the warning counts and the log channel asks someone who can.
- The bot's own actions, including clears, are posted to a log channel.
- Warnings and actions are also stored per member, so past ones can be looked up on the dashboard.

**Welcome and roles**
- Welcome messages: text posted in a channel, which can include the member's name, the server name and
  the member count.
- Optional goodbye messages when a member leaves.
- Automatic roles for new members.
- Self-assigned roles, by buttons or a menu, or by emoji reactions. Admins choose the style for each
  message. A group of roles can be limited to one pick.

**Levels**
- XP for chatting, with rank and leaderboard commands in Discord.
- Members get chosen roles when they reach chosen levels.
- Admins can change XP rates, exclude channels and count voice time.
- Admins can correct a member's XP. Every correction is logged.

**Control**
- Admins can control the bot with slash commands in Discord.
- Admins sign in to a web dashboard with Discord. There they can change every feature's settings and
  clearing schedules, view the moderation log, warnings and leaderboard, start and cancel clears, and
  take moderation actions.
- A dashboard page shows which permissions the bot is missing, and where.
- Access follows each person's Discord permissions, in commands and on the dashboard: people who can
  kick can kick, people who can manage messages can clear, and people who can manage the server can
  change settings.

**Data**
- The bot stores server settings, warnings, moderation actions and XP, but no message text.
- The public bot keeps a server's data while it is in that server and deletes it 30 days after it is
  removed. Clear records and log entries are deleted after 90 days; warnings and actions are not.
- Members can delete everything about them at once: XP, warnings and past punishments, and their ID in other
  records. They can do this with a command, or on the dashboard even after leaving the server.

**Distribution**
- The public bot counts as launched when anyone can invite it from a link, within whatever server limit
  Discord sets for unverified bots. Passing Discord's verification is not required.
- Someone else can run their own copy from the published package and instructions, which include a public
  Docker Compose file. This is tested on a clean machine that has none of my accounts or private packages.
- Each release comes with a list of everything it is built from and the licence of each part.
- Whoever runs a copy can see its health: reconnects, Discord's rate limits, how clears are going and
  schedules that are running late.
- Before release, everything is run from start to finish on a Discord server kept only for testing.
- The source is public under AGPL-3.0. The bot is completely free, with no paid tier or locked features,
  on the public bot too.
- The first release is in English only.

## Narrowest useful version
Clearing a channel completely, including old messages. This is the main thing I want, so building
starts here. It is not a separate release: the first release is everything above.

## Later releases
The long-term plan, in the order I expect to build it. Nothing here holds up the first release, and the first
release needs nothing from it. Each group is planned on its own when its turn comes.

1. **Message filtering:** spam, links, invites, banned words and mass mentions, using Discord's own AutoMod
   first. Also moderation cases, exemptions, and punishments that step up. Clearing by what a message contains
   belongs here too, because it needs the same access to message text.
2. **Community tools:** support tickets with optional transcripts, polls, giveaways, reminders, custom commands,
   rich messages and scheduled announcements.
3. **More community features and automation:** rules of the form "when this happens, if this is true, do that",
   protected against loops and overuse; member verification and rule acceptance; profile and rank cards,
   achievements, birthdays, invite tracking, starboard, statistics and statistics channels, temporary channels,
   emoji tools and search; the bot's name and look per server. A documented API and webhooks come with this
   group, so outside tools such as n8n can work with the bot.
4. **Social alerts:** RSS, podcasts, GitHub, YouTube, Twitch, Reddit, X, Instagram, TikTok, Bluesky, Kick and
   game updates.
5. **Economy and games:** a server currency and small games.
6. **Control through AI assistants (MCP):** looking things up first, changes afterwards. Optional AI features
   that are not tied to one provider.

Plugins made and distributed by other people have no fixed place in this order. When they are needed,
SubZeroDev.PluginKit is the preferred way to add them.

## Environment
- Discord, through its bot API. The public bot is built to handle up to 100 servers at once; a
  self-hosted copy may serve only one.
- Runs as a Docker container that I can start locally or on my VPS.
- The public dashboard lives on a subdomain of SubZeroDev.com, over a secure connection.
- Discord's limits, which shape clearing (docs.discord.com, checked 2026-12-25 through a summarised
  read of the message page, so confirm the exact wording during design):
  - Bulk delete takes 2 to 100 messages per request and rejects the request if any message is older
    than two weeks. The two-week limit is given only for bulk delete.
  - Older messages therefore have to be deleted one at a time, so a large old channel takes a long time.
  - A bot may make up to 50 requests per second overall. Per-route limits also apply; they are not
    published as fixed numbers and must be read from response headers.
  - Deleting other people's messages requires the Manage Messages permission. Deleting a channel requires
    Manage Channels; deleting a thread requires Manage Threads.
  - Deleting a channel cannot be undone. In Community servers, the rules or guidelines channel and the
    community updates channel cannot be deleted, so they cannot be recreated.
  - Access to the member list and to message text must be switched on for the bot. Since 10 June 2026 an
    app must apply to Discord for that access once it passes 10,000 users.
  - Without access to message text, a bot still receives message events, with the text left empty. The same
    goes for attachments, embeds, buttons and polls, and it also applies when the bot reads old messages.
    Who wrote a message, when, whether it is pinned and whether a bot wrote it stay visible (Discord's
    documentation, checked 2026-12-26). So the first release can filter by those and not by what a message
    contains.
  - Commands and button clicks do not tell a bot which keys are held, so Shift works only on the dashboard.

## Lifespan
Maintained long term, including the public bot.

## Assumptions and open questions
Assumed:
- Assumed: clearing in place is limited to members with Manage Messages, and recreating a channel to
  members with Manage Channels. The bot also needs the matching permissions.
- Assumed: a long clear can be cancelled, and resumes after the bot restarts.
- Assumed: a clear covers messages that existed when it started. Messages posted during it stay, and any
  that could not be deleted are reported at the end.
- Assumed: a recreated channel keeps its name, position, topic, permissions and other settings.
- Assumed: the recreate warning says the channel gets a new ID and that its webhooks and invite links
  stop working. The loss of webhooks and invites has not been confirmed in Discord's documentation.
- Assumed: filters can be combined, for example one user's messages older than a date.
- Assumed: admins set how many warnings trigger a punishment, and which punishment. It is off by default.
- Assumed: nobody can use the bot to act on a member ranked above them, or to see or change a server
  they have no rights in.
- Assumed: each feature can be turned on or off per server.
- Assumed: goodbye messages are off by default, and are also posted for members who are kicked or banned.
- Assumed: correcting a member's XP takes the same right as changing settings.
- Assumed: settings, levels and history survive restarts and updates of the container.
- Assumed: the public bot runs on my VPS, which has room for 100 servers. Local runs are for my own use
  and testing.
- Assumed: self-hosters get the same Docker container, including the web dashboard, and supply their own
  web address.

Open:
- Open: what Discord's developer policy requires for a privacy policy, terms of service and data
  deletion. The policy page refused automated access, so it was not checked. Affects the data rules
  above and must be settled before the public launch, not before the design.
