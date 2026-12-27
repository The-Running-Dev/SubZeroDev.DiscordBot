# Design — SubZeroDev.DiscordBot

One TypeScript program in one container. It holds the Discord connection, runs clears and schedules,
serves the dashboard, and keeps its data in one SQLite database file on a volume.

**Premises agreed 2026-12-25**

1. Finishing matters more than speed. An in-place clear may take days if it always finishes or says
   what it could not delete.
2. One running copy on one machine is enough. Clears resume and missed schedules run late after
   downtime. Missed XP, welcomes and automatic roles are not made up.
3. Only a full wipe deletes threads. A filtered or age-based clear leaves a channel's threads alone. In a
   forum the filter applies to whole posts, by who started them and when. A thread or post with replies newer
   than the clear, or with pins that are being kept, is not deleted: its old messages are cleared instead.
4. Schedules never recreate a channel.
5. Discord decides who may do what, checked at the moment of each action. Schedules belong to the server
   and outlive the person who made them. One exception, chosen by the user: a schedule on a category also
   clears channels added to it later, and says so when it is set up.
6. Strangers' servers are not trusted. One server's clear must not hold up another's, and the operator
   can block a server.

**Words used here.** A *wipe* is a clear with no filter other than "keep pinned". A *target* is one channel
inside a clear. The *operator* is whoever runs a copy of the bot. An *actor* is the person asking for
something.

## Data model

Discord identifiers are 64-bit numbers, so they are held as decimal text and compared as big integers,
never as ordinary numbers. The bot's own identifiers are sortable random text. Times are UTC milliseconds.

### Persisted

| Entity | Identity | Main fields | Owner | Lifecycle |
|---|---|---|---|---|
| Server | Discord server ID | joined at; removed at (empty while the bot is in it) | servers | Created on join. Deleted 30 days after removal, taking everything below with it. |
| Feature settings | server + feature | on/off; settings document; revision number | settings | Created at the first change. Until then the defaults apply: clearing and moderation on, everything else off. |
| Clear | own ID | server; requested by; source (command, dashboard, schedule); method (in place, recreate); filter; cutoff; how it was confirmed; status; cancel requested at; member IDs to blank when it ends | clearing | Created on confirmation. Deleted 90 days after it ends. |
| Clear target | clear + position | channel ID, name and kind; state; phase; floor; cursor; the thread being cleared inside; deleted, undeletable, thread and kept-thread counts; whether threads are included; failure; channel snapshot, temporary tag and replacement ID (recreate only) | clearing | Lives with its clear. The snapshot is dropped when the target ends. |
| Schedule | own ID | server; channels and categories; wipe or maximum age; keep pinned; repeat rule; three separate holds (by an admin, feature off, bot removed); next due at; created by | schedules | Until deleted. |
| Moderation record | own ID | server; member; actor; whether it was automatic; kind; reason; duration; caused-by record; state; voided at and by | moderation | Append-only, except for state, voiding and blanked IDs. Deleted when its member asks. |
| Pending unban | server + member | moderation record; the ban's reference; due at; attempts | moderation | Written before the ban. Deleted once that ban has ended, been replaced by someone else's, or failed to be placed. |
| Self-role message | own ID | server; channel; Discord message ID; text; style (buttons, menu, reactions); one pick only; missing flag; its options (role, label, emoji) | roles | Until deleted. |
| Member XP | server + member | total XP; last message credit at | levels | Until the server is deleted or the member asks for deletion. |
| Log entry | own ID | server; kind; details; posted at; attempts | journal | Deleted after 90 days. |
| Dashboard session | hash of a random token | user ID; the user's server IDs at sign-in; expires at | identity | Seven days, or until sign-out. |

**The settings documents**

- *General* (always on): log channel; time zone.
- *Clearing*: no settings beyond on/off.
- *Moderation*: optional punishment rule, made of a warning count, a punishment (timeout, kick, ban) and a duration.
- *Welcome*: channel; message text with placeholders for member, server and member count.
- *Goodbye*: the same as welcome, set separately.
- *Automatic roles*: list of roles.
- *Self roles*: no settings beyond on/off.
- *Levels*: XP per message; seconds between credits; XP per voice minute (zero turns voice off);
  excluded channels; rewards (level, role).

**Derived, never stored**

- *Level*, from total XP. Going from level L to L+1 costs 5L² + 50L + 100 XP.
- *Rank*, by ordering a server's XP totals, with ties broken by member ID.
- *Active warnings*, by counting a member's warning records that are applied and not voided.
- *Whether a schedule is paused*: it is while any of its three holds is set.
- *Deletion date of a removed server*, as removed at plus 30 days.
- *Outcome of a clear* (clean, or with problems), from its targets.
- *Who is an admin*, from Discord every time. No table holds it.

**What is not stored:** message text, member names, Discord sign-in tokens and the bot token. Names are looked up
when shown. Reasons, welcome texts and self-role texts are stored because admins write them for the bot.

**How long things are kept**

- Clears that have ended, and log entries: 90 days, removed once a day.
- Warnings, timeouts, kicks and bans: until the member asks for deletion or the server's data is deleted.
- The copy of the database made before an upgrade: only the newest, and for at most 30 days.
- Backups the operator makes are the operator's to delete. The instructions say so, and say that restoring any
  copy brings back data deleted since it was made.

**Deleting a member's data.** A member can ask with `/my-data delete` for one server, or on the dashboard for
every server at once. The dashboard needs only a Discord sign-in, so people who left, were banned, or whose server
removed the bot can ask too. One transaction then:

- deletes their XP, their dashboard sessions, and every warning and punishment recorded against them;
- blanks their ID wherever else it appears: who asked for a clear, whose messages a clear was limited to, who made a
  schedule, who gave or voided a warning, and log entries.

Two things wait, because removing them early would do harm. A clear still running keeps the IDs it needs until it
ends, since dropping "only this person's messages" would make it delete everyone's. A temporary ban keeps its pending
unban, without a reason, since dropping it would make the ban permanent. The confirmation says this, and that posts
already in Discord are not touched. The server's log records that a member deleted their data, not who.

### In memory only

- Discord's current picture of each server: channels, roles, overwrites, the bot's own membership.
- Clear previews waiting for confirmation, for 15 minutes, with their rough counts. After a restart the button says it expired.
- Voice presence, rebuilt from Discord on connection. Time offline earns nothing.
- Request queues and rate-limit state.
- Which events arrived in the last 10 minutes, so one that Discord delivers twice is acted on once.
- Health figures since startup.

## Module boundaries

| Module | Owns | Depends on | Exposes |
|---|---|---|---|
| core | Identifiers, time, results and error types | nothing | Shared types |
| store | The database file, schema versions, transactions, single-copy lock, backup | core | Transactions and typed queries |
| discord | Every contact with Discord: event connection, requests, rate limits, three lanes, each server's share, the stop on repeated refusals, error translation, the in-memory picture | core | Typed events, typed requests, current server state |
| access | The answer to "may this person do this here?" | core, discord | Permission checks and role-rank checks |
| settings | Feature settings and their validation | core, store, discord, access | Read, change, "switched" event, "channel replaced" handler |
| journal | Log entries, posting them to the log channel, removing old ones | core, store, discord, access, settings | Add an entry, list entries |
| clearing | Previews, clears, targets, the clearing engine | core, store, discord, access, settings, journal | Preview, start, cancel, list |
| schedules | Schedules and working out when they are due | core, store, discord, access, settings, journal, clearing | Create, change, delete, list, tick, "channel replaced" handler |
| moderation | Warnings, timeouts and removing them, kicks, bans, temporary bans, automatic and due punishments, a channel's slow mode | core, store, discord, access, settings, journal | Actions, history, tick |
| roles | Welcome and goodbye messages, automatic roles, self-assigned roles | core, store, discord, access, settings, journal | Event handlers, self-role messages, count of self-role messages in a channel, "channel replaced" handler |
| levels | XP, corrections to it, ranks, role rewards | core, store, discord, access, settings, journal | Event handlers, rank, leaderboard, correct a member's XP |
| identity | Discord sign-in and dashboard sessions | core, store, discord | Sign in, look up a session, sign out |
| servers | Join and removal, blocked servers, 30-day deletion, deletion of a member's data, the report of missing permissions | core, store, discord, access, settings, journal, clearing, schedules, moderation, roles, levels, identity | Event handlers, member deletion, missing permissions, tick |
| commands | Slash commands, buttons and menus | core, discord, access, and every feature module | nothing |
| web | Dashboard pages and their HTTP interface | core, discord, access, identity, and every feature module | HTTP endpoints |
| app | Startup, shutdown, configuration, timers, event routing, health figures | all of the above | The container's commands |

```text
app
commands   web
servers
schedules   identity
clearing   moderation   roles   levels
journal
settings
access
store   discord
core
```

A module may depend only on lines below its own. Every dependency in the table does. **The graph is acyclic**, and a build check keeps it that way.

Five rules hold the boundaries:

- **Permission checks live in the feature modules**, not in commands or web. Every operation takes an actor,
  so neither front door can forget the check.
- **Only `discord` talks to Discord**, and its library's types stop there. Changing library touches one module.
- **Nobody gains power through the bot.** Beyond the matching Discord permission, a wipe deletes threads only if
  the actor may manage threads; otherwise they stay and the preview says so. Anything that hands out a role needs an
  actor who can manage roles and ranks above that role. Warning needs the same permission as a timeout, and a
  warning never leads to a punishment its giver could not hand out directly. Removing a timeout needs what giving one
  needs. Setting slow mode needs Manage Channels in that channel. Correcting XP needs Manage Server, and is refused if it
  would hand out a role the actor could not, or if the member ranks equal to or above the actor. Admins may correct their own.
  A schedule needs an actor who can manage
  the server and clear every channel it names; for a category, the category itself and every channel in it now.
  Channels added to a category later are the one agreed exception.
- **When a channel is recreated, clearing does not know who referred to it.** `app` gives clearing a list of
  "channel replaced" handlers from settings, schedules and roles. They run in the same database transaction
  that records the replacement, so no reference is left on the dead channel.
- **Clearing does not know about self roles either.** `app` also gives it a function from roles that counts the
  self-role messages in a channel, for the preview's warning.

## Control flow

### 1. Someone clears a channel

1. **Ask.** The `/clear` command or the dashboard names channels or a category, a method, and filters.
   Commands get an immediate "working on it" reply, because Discord allows 3 seconds.
2. **Preview.** Clearing expands categories into channels, then checks the actor and the bot for each one.
   One request per channel looks for messages older than 14 days, which decides whether to say that
   recreating would be faster. A rough count then reads each channel's newest messages, at most 1,000 per channel and
   for at most 5 seconds in all, in the same lane as clears so commands are not slowed. If there is more, the preview says
   "at least" that many. It counts posts in a forum, and says that messages in threads are not counted. A skipped
   confirmation does no count. The count is only information: what gets deleted never depends on it. The preview lists what will be cleared, what will not and why, self-role
   messages that would be lost, and the recreate warnings where they apply. A Discord message holds 2,000
   characters, so a long preview shows totals and the first channels, with the complete list as an attached text file.
3. **Confirm.** The Confirm button, or the dashboard's dialog, sends back the preview's ID. Skipping goes
   straight on. Either way permissions are checked again and exactly the previewed channels are used.
4. **Record.** The clear and its targets are saved with a cutoff, the moment of confirmation in Discord's
   time. An in-place clear never touches anything newer. Recreating loses everything in the channel.
5. **Check again.** Clears may queue, so just before each target starts, the engine checks that clearing is still on, that
   the requester may still clear this channel, that the bot can, and that the confirmation is under an hour old. If
   not, that target is cancelled and the report says why. If Discord cannot be asked, the target waits, and the hour
   keeps running. A target that has started always finishes, however long it takes, unless it is cancelled, clearing is
   turned off or the bot loses the right.
6. **Work.** The engine picks up targets in turn across servers. For an in-place target:
   - *Find the floor.* For "last N", it walks back to the Nth matching message and saves that ID before
     deleting anything. The clear then covers a fixed range.
   - *Threads.* For a wipe, it walks the active and archived threads that existed at the cutoff. Right before
     deleting one it asks Discord for its newest message and, when pins are kept, whether it has pins. If there is
     nothing newer than the cutoff and no pin to keep, the thread is deleted. Otherwise the thread stays and its messages
     are cleared the same way as a channel's. An archived thread is opened for that and archived again.
   - *Messages.* It reads 100 at a time backwards and applies the filter. It starts at the cutoff or, for
     "older than", at that date if it is earlier, so a schedule never re-reads newer history. The filter uses only
     who wrote a message, whether that was a bot, when, and whether it is pinned. Bots here means bot accounts, apps and
     webhooks. Messages safely
     younger than 14 days go in bulk; the rest go one by one. It saves its cursor and counts after each page.
   - *The end of a channel.* Discord answers with an empty list, not a refusal, when the bot may not read history. So
     an empty page counts as the end only after a fresh check that the bot can still read there.
   - *Forums* have only the thread step, with the filter applied to posts. Whether a bot started a post is read from its
     first message; if that is gone and the filter needs it, the post stays and is counted as kept. The same rule keeps posts with newer replies.
7. **Report.** Progress shows in the private command reply while Discord allows it (15 minutes). After
   that the bot posts a normal progress message where the command was used, or in the log channel if it cannot. Everyone
   there can read it, so it gives only counts and a link to the dashboard: no channel names, no requester. The
   dashboard always shows full progress. At the end a log entry gives counts, threads kept and anything
   undeletable. It names channels by Discord's own channel mention, which hides the name from people who cannot see the
   channel. A progress message inside a cleared channel is removed after a clean finish, so the channel ends empty.

**Before recreating**, the preview refuses channels that cannot be copied or deleted: those with a permission rule the
bot may not set, and a Community server's rules or updates channel. A rule that mentions Manage Permissions can only be
set by a bot that is an administrator. The preview also warns when the channel is an announcement channel, whose followers
may be lost, or is the server's system-messages channel, idle voice channel or an onboarding channel.

**Recreating a channel** follows a different order, chosen so a failure never leaves the server without
the channel:

1. Save a snapshot of the channel's settings and a random tag of small letters and digits.
2. Create the new channel under a temporary name made from the tag, and save its ID.
3. Repeat the checks from step 5 above, because this is the last moment to stop. Then delete the old channel. If a
   check fails or Discord refuses, delete the new channel and report that nothing changed.
4. Record the replacement and update every reference to it, in one transaction.
5. Give the new channel its real name and position. If that is refused, the target ends with a problem: the
   channel is cleared and everything points to the new one, but someone must rename it. The report says so.

For the one-hour limit, a recreate counts as started when step 3 begins to delete, not before.

### 2. A schedule comes due

1. A timer checks once a minute for schedules whose due time has passed. It skips a server until Discord has
   sent that server's channels, and during an outage, so the one late run is not used up on nothing.
2. In one transaction it creates one clear and moves the due time to the first one after now. However many runs
   were missed, only one happens.
3. Categories are expanded at that moment, so channels added since are included. The log names a channel when
   none of the schedule's recorded clears has included it before. Channels already being cleared are left out and logged.
4. The clear runs through the same engine, with only the bot's own permissions checked. The one-hour limit does not
   apply, because nobody confirmed this run.
5. A run that found nothing to delete and met no problem adds no log entry.

**Holds.** A schedule is stopped by an admin, by clearing being off, or by the bot having been removed. Each is recorded
separately and lifted separately. Turning clearing back on lifts only its own hold. Only an admin's "resume" lifts the
other two. The schedule runs again when none is left, counting from now.

### 3. A moderator warns a member

1. The command or dashboard calls moderation with the actor, the member and a reason.
2. Access checks the actor's permission and rank against the member, using fresh data from Discord.
3. One transaction saves the warning, counts the active ones and, if the count has reached the server's
   rule, saves the punishment as a second record caused by the first.
4. If the moderator could give that punishment directly, it is sent to Discord and its record marked applied or failed.
   If not, the record is marked *due* and nothing is sent.
5. The journal posts both to the log channel. For a due punishment it says which permission is needed. Someone who
   has it can apply or dismiss it from `/history` or the dashboard, and is then recorded as the one who did it.

A member has at most one due punishment. It is withdrawn when voided warnings bring the count under the limit, or when
a later warning by someone with the right applies the punishment.

The rule applies to every warning that leaves the member at or above the limit, so a fourth warning
with a limit of three punishes again. Warnings do not expire. A moderator can void one given by mistake.

### 4. A temporary ban ends

The bot must lift its own ban and nobody else's. Each ban it places carries a short reference in the reason shown in
Discord's ban list, along with the end date. The reference comes from the ban's own moderation record, so permanent bans
can be recognised too.

1. **Placing.** The bot first asks Discord whether the member is already banned.
   - *Not banned:* any old pending unban is stale and removed. The new one is saved, then the ban is sent. If the ban
     fails, nothing is left to lift and the pending unban goes too.
   - *Banned by the bot:* nothing is sent. One transaction records the action and changes the end date, or removes the
     pending unban if the new ban is permanent. There is no call that can fail halfway. Discord's ban list goes on
     showing the first ban's reason and end date, and the reply says so.
   - *Banned by someone else:* refused, because the bot would later lift a ban that is not its own.
2. **Lifting.** When the end date passes, the bot reads the ban again. It unbans only if the reference is its own.
   Otherwise it drops the pending unban and logs that someone else's ban was left in place.
3. **While the bot is out of the server** it can lift nothing. Pending unbans wait, and overdue ones are lifted when it is
   added back within 30 days. After that they are deleted with the server's data, and the end date in Discord's ban
   list is what tells an admin the ban should have ended.

## Distribution

- **Source:** a public GitHub repository under AGPL-3.0.
- **Channel:** a container image on GitHub's container registry, for ordinary and ARM servers. Each release
  has its version number as a tag; `latest` points to the newest.
- **First install:** create a Discord application; switch on its Server Members access; add the dashboard
  address as a sign-in redirect; put the bot token, client secret and web address into the supplied example
  file; start the container with the supplied Docker Compose file; open the dashboard and use its Invite button. Every setup mistake the bot can
  detect is reported by name in its log, with the fix.
- **Web address:** the container serves plain HTTP on one port and expects a secure proxy in front. An address
  that is not secure is refused, except on the same machine, which is what local use needs.
- **Upgrade:** fetch the new image and restart. The bot copies its database, then upgrades it. An older
  version refuses to open a newer database, so going back means restoring that copy.
- **Backup:** a command in the container writes a consistent copy while the bot runs. Copying the live file
  directly is not safe, and the instructions say so.
- **Nothing private is needed.** The image, the Compose file and every package the bot is built from are public. Each
  release is installed on a clean machine with no accounts signed in, following only the published instructions.
- **Parts and licences:** each release carries a list of every package in it and that package's licence. The build stops
  if one has no licence or one that does not fit AGPL-3.0.
- **Health:** a public address says only whether the bot is healthy and, if not, which setting is wrong. Figures
  (reconnects, rate-limit waits, refused requests, clears running and stalled, late schedules) are served on a second port,
  off unless the operator turns it on and never opened to the outside by the Compose file. They are totals and name no server.
- **Public bot:** the same image on the VPS behind its existing secure proxy, plus a list of blocked servers.
- **Licence duty:** AGPL requires offering the source to people who use the bot over a network. The
  dashboard footer and an `/about` command link to the source of the running version. The link is
  configurable, for people who run a changed copy.

## Failure modes

| What fails | How it is noticed | What the system does | What people see | Left behind |
|---|---|---|---|---|
| Discord connection drops | Connection closes or goes silent | Reconnects and resumes; Discord replays missed events, and one already seen is ignored. If it cannot resume, starts afresh. | Brief silence | After a fresh start, events from the gap are lost, as agreed in premise 2 |
| Discord restarts are used up (1,000 a day; going over resets the token) | Remaining count, read before each fresh start | Waits for the reset when few remain | Health check reports it | Nothing |
| Rate limit | Response headers or a "too many requests" reply | Waits as told. Commands and dashboard actions go before clears. | Clears look slower | Nothing |
| Discord server error or timeout | Error reply or no reply | Retries with growing waits. Clears keep retrying; a command gives up after about 10 seconds. | Command: "Discord isn't responding, nothing was done" or "may have been done" | Clear resumes from its cursor |
| Bot loses a permission mid-clear | "Forbidden" reply, or an empty page followed by a failed permission check | Stops that target at once, because repeated refusals can get the machine blocked by Discord. Other targets carry on. | Report names the missing permission | Part-cleared channel, with its count |
| Message, thread or channel already gone | "Not found" reply | Counts it as success. If the channel is gone, the target ends. | Nothing unusual | Nothing |
| Requester loses the right, clearing is turned off, or an hour passes before a target starts | Check before each target, and again before a recreate deletes | Cancels targets that have not started. Turning clearing off also cancels running ones, except a recreate already deleting. | Report lists what was not cleared and why | Those channels, untouched or part-cleared |
| Many refused requests from one server | Refusals counted per feature and per server | After 5 in 10 minutes, that feature's automatic work in that server stops for 10 minutes. After 50, every request for that server stops for 10 minutes. | Log entry; commands say why | Clears resume afterwards |
| Message cannot be deleted | System message types Discord protects | Skips and counts it | "N messages can't be deleted" | Those messages |
| Bulk delete refused over age | "Bad request" reply | Deletes that batch one by one | Nothing | Nothing |
| Crash mid-page | Unfinished targets at startup | Re-reads from the saved cursor | Progress continues | Count may be up to 100 too low, so it is worded "at least" after a restart |
| Recreate: new channel cannot be created | Error reply | Stops. The old channel is untouched. | Reason, such as the server's channel limit | Nothing |
| Recreate: old channel cannot be deleted | Error reply, for example a Community rules channel | Deletes the new channel | "Nothing was changed", with the reason | If that also fails, a spare channel, named in the report |
| Recreate: crash between steps | Saved phase at startup | Looks for a channel made after the saved time whose name contains the tag, ignoring case and punctuation, then goes on from there. If it finds several, it stops. | A channel with a temporary name for a short time | Nothing once resumed. If it stopped, the spare channels, named in the report. |
| Recreate: new channel cannot be renamed or placed | Error reply after the old channel is gone | Retries server errors. If refused, ends with a problem. | "Cleared, but please rename this channel", with the reason | A channel with a temporary name; every reference already points to it |
| Recreate: new channel deleted by someone before it is named | "Not found" reply | Ends with a problem | "The new channel was deleted" | Settings that point to a missing channel, shown on the dashboard |
| Moderation call fails | Error reply | Marks the record failed. No automatic retry, because the moment may have passed. | Reason, and what to fix | Failed record in the history |
| Crash during a moderation call | Record still "requested" at startup | A ban is checked with Discord by its reference and settled. Timeouts, kicks and warnings' punishments that cannot be checked are marked uncertain. | "May not have been applied" in the log | Uncertain record |
| Temporary ban cannot be lifted | Error reply | Retries hourly. Logs it on the first failure and daily after that. "No such ban" counts as done. | Log entry | Pending unban |
| Someone else replaced the bot's ban | The ban's reason lacks the bot's reference | Leaves the ban alone and drops the pending unban | Log entry | Nothing |
| Log channel missing or closed to the bot | Error reply | Keeps the entry and retries with growing waits for a day | Dashboard shows entries as not posted | Entries are always on the dashboard |
| Welcome, goodbye, automatic role or reward fails | Error reply | Logs it, at most once an hour per feature. Does not retry. | Log entry naming the cause, such as role order | Member without the role |
| Self-role message deleted | "Not found", or a deletion event | Marks it missing | Dashboard offers to post it again | Setup is kept |
| Database cannot be written (disk full) | Write error | Refuses new actions before touching Discord, and pauses clears | "Can't save right now, nothing was done" | Last saved state |
| Database damaged, or from a newer version | Check at startup | Does not start work | Log message with what to restore | File untouched |
| Bad token or access not switched on | Discord refuses the connection | Stays running but idle and does not retry, so a restart loop cannot use up the day's connections | Log and health check name the setting | Nothing |
| Sign-in with Discord fails or is refused | Error reply or mismatched state | Starts no session | "Sign-in didn't work, try again" | Nothing |
| Bot removed from a server | Removal event, or missing from the server list at startup. An outage is marked differently and is ignored. | Cancels clears, puts a hold on schedules, stops trying unbans, starts the 30 days | Temporary bans show their end date in Discord's ban list | Data, for 30 days |
| Server is on the operator's blocked list | Checked at startup and on joining | Leaves the server. The 30 days start as for any removal. | The bot is gone | Data, for 30 days |
| Bot added back within 30 days | Join event | Restores settings and history. **Schedules stay paused** until an admin resumes them, so adding the bot back never wipes a channel. | Dashboard notice | Nothing |

**Retry rule.** Reading and deleting are safe to repeat, so clears retry them freely. Posting, creating, banning
and kicking are not repeated blindly. The recreate step repeats only after looking for the temporary channel.

**One gap that stays.** Between asking for a thread's newest message and deleting the thread there is a fraction of a
second. A reply posted in that moment is lost with the thread. Locking each thread first would close it, at the cost of
extra requests and of leaving threads locked after a crash.

## Concurrency and ordering

The program runs one piece of code at a time but handles many conversations with Discord at once. Anything
that waits for Discord can interleave with anything else.

| Rule | Enforced by |
|---|---|
| Only one copy uses a database | A lock held for the program's lifetime; a second copy exits. Two copies with separate databases and the same token cannot be detected, so the instructions warn about it. |
| Only one clear works on a channel | A uniqueness rule in the database over unfinished targets |
| One server cannot hold up others | Every lane is handed out one server at a time. Clears share at most 30 of Discord's 50 requests a second. A server has at most 3 targets working, 10 unfinished clears and 500 waiting automatic requests; beyond that, automatic ones are dropped and counted in one log entry an hour. |
| Commands are not slowed by clears or by automatic work | Three lanes. Commands and dashboard actions go first. Automatic work (welcomes, goodbyes, roles, rewards, log posts, unbans) comes next. The two share 20 requests a second that clears never use. |
| One server cannot get the bot's address blocked | Discord blocks an address after 10,000 refused requests in 10 minutes. Each server is stopped at 50, so 100 servers reach at most 5,000. At 5,000 in total only commands and dashboard actions go on; at 8,000 nothing does until the count falls. Automatic work also checks the in-memory permissions before asking. |
| Two warnings at once cannot both miss the limit | Actions on one member run one after another; the count and the new record share a transaction |
| Deleting a member's data cannot be undone by work in progress | It waits its turn among actions on that member. An action whose record is gone writes no log entry. |
| Two quick clicks cannot give two roles from a one-pick group | Role changes for one member run one after another |
| Two admins cannot silently overwrite each other's settings | A revision number; the later save is refused and shows the newer version |
| XP credits and corrections are not lost | Added in the database in one step, not read and written back. A correction stops at zero. |
| An event delivered twice counts once | `discord` drops an event it has seen in the last 10 minutes, before any feature gets it |
| A confirmation works once, and only where it was made | The preview is tied to its server and to the person who asked, and is used up on confirming |
| A schedule never doubles up | Creating the clear and moving the due time share one transaction |
| Cancel stops promptly | Checked before every request; one already sent is not undone. A recreate cannot be cancelled once deletion of the old channel has begun. |
| Shutdown is clean | Stop taking work, let requests in flight finish, save, close. If the container is killed first, crash recovery covers it. |

**Not ordered, on purpose:** channels in one clear finish in any order, and log entries can be posted twice
after a crash but not lost.

**Schedules and clocks.** A repeat is either every so many hours, or chosen weekdays at a time in the server's time
zone. When clocks go forward past the time, it runs at the next valid minute. When they go back, it runs once.

## Alternatives considered

1. **Overall shape.**
   Chosen: one container, one program.
   Rejected: *separate bot, worker and dashboard on PostgreSQL*, because self-hosters would run about four
   containers for growth beyond the 100-server limit that nobody asked for. *Building on YAGPDB*, because the
   main feature would still have to be built, inside a large Go codebase that also needs PostgreSQL and
   Redis and is built around automatic moderation, which this project leaves for later.
2. **Database.**
   Chosen: SQLite, one file.
   Rejected: *PostgreSQL*, although the VPS already runs one. It adds a second container and a password for every
   self-hoster, and one program writing for 100 servers does not need it.
3. **"Last N" after a crash.**
   Chosen: find the Nth message first, save it, then delete a fixed range.
   Rejected: *counting down while deleting*. After a crash, already deleted messages are no longer there to be counted, so
   the clear would delete older messages nobody asked to remove.
4. **Order of recreating.**
   Chosen: create, then delete.
   Rejected: *delete, then create*. It is simpler and avoids the temporary name, but a failure in between loses the
   channel for good.
5. **Dashboard permissions.**
   Chosen: ask Discord at each action, and throw away the sign-in token after reading the user's server list.
   Rejected: *trusting the permissions Discord returns at sign-in*, which go stale and ignore channel-specific rules.
   *Storing the sign-in token to refresh the list*, which adds a secret worth stealing to save an occasional new
   sign-in after someone joins a server.
6. **Access to message text.**
   Chosen: do not ask Discord for it.
   Rejected: *asking for it*. Nothing here reads messages, and it adds a permission that needs Discord's
   approval as the bot grows. The cost, checked in Discord's documentation on 2026-12-26: attachments, embeds, buttons and
   polls are hidden together with the text, so the first release cannot clear by any of them.
7. **Blocking a server.**
   Chosen: a list in the operator's configuration, read at startup.
   Rejected: *an operator area in the dashboard*. It would create a second kind of administrator and a page
   with power over every server, for something needed rarely.
8. **Threads with newer replies.**
   Chosen: keep the thread and clear its old messages.
   Rejected: *skipping the thread*, which leaves old messages behind. *Deleting it with a warning*, which destroys
   messages posted after the clear was confirmed.
9. **A second ban on a member the bot already banned.**
   Chosen: change the end date without sending anything.
   Rejected: *sending the ban again and swapping the pending unban*. If the call fails, the first ban's end
   date is already gone and the member stays banned for good.
10. **Settings by command.**
    Chosen: commands cover every action, schedules, and turning features on or off. Detailed settings live on the
    dashboard, and `/settings` links to it.
    Rejected: *a command for every setting*, which builds and maintains everything twice.
11. **The count in the preview.**
    Chosen: read a limited number of messages and say "at least" beyond that.
    Rejected: *Discord's message search*, which gives a total but depends on access to message text, may answer that the
    server is not indexed yet, and is documented as sometimes inaccurate. *An exact count*, which in a large channel takes
    as long as reading all of it.
12. **Preparing for later releases.**
    Chosen: nothing beyond the boundaries above.
    Rejected: *a plugin interface, an internal event bus or a public API now*. Each would be designed without a
    single real user of it, and the first release would wait for it.

## Growing later

The brief lists the later releases. This is where each would attach. None of it is built or prepared for now, and nothing
in the first release depends on it.

| Later release | Where it attaches |
|---|---|
| Message filtering | A new feature module above moderation, so it can use its punishments. Discord's AutoMod applies the rules, so most of it needs no access to message text. Clearing by content does need that access. |
| Community tools | One new feature module each, with its own tables and settings, beside roles and levels. |
| Automation, API and webhooks | A module above the features that calls the same operations. The API is a third way in beside commands and web, with keys the server's admins create. Webhooks send out what the journal records. |
| Social alerts | A feature module that fetches from each service and posts through `discord` as automatic work. |
| Economy and games | A feature module of its own, not tied to XP. |
| Control through AI assistants (MCP) | Another way in beside commands and web, starting with operations that only read. It never gets Discord's own interface. |
| Third-party plugins | SubZeroDev.PluginKit, in processes of their own and through the API. A plugin never gets the bot token. |

Four things already in this design make that possible, and each is there because the first release needs it:

- every action is one operation in a feature module, with the permission check inside it, whoever calls it;
- modules depend only downwards, so a new one changes none below it;
- each feature has its own settings document and tables, and the database is upgraded step by step;
- only `discord` talks to Discord, so new work gets the same limits and fair shares.

**n8n.** It will connect through that documented API and those webhooks, as any outside tool would. The bot never needs n8n
to run. The first release's HTTP interface serves only its own dashboard and may change without notice.

## Related projects, not part of this bot

**SubZeroDev.Platform is not used.** It is written for .NET, while this bot is TypeScript. As of 2026-12-26 it also has no
licence, and its packages come only from a private feed that needs a sign-in. Those two are for Platform to settle, for the
sake of anything that does build on it. They hold up nothing here.

## Open questions

**For the user, before launch. None blocks building.**

1. **What does Discord's developer policy require** for a privacy policy, terms and data deletion? Its page refuses
   automated reading.
2. **Which subdomain** of SubZeroDev.com will the dashboard use?

**Discord facts to confirm against a real test server while building.** The pages were read in shortened form
or do not say. The design holds either way, except where noted.

- Listing a channel's messages works without access to message text. The documentation says only text-like
  fields are blanked. If it does not, that access must be requested.
- Messages older than two weeks can be deleted one at a time. No limit is documented on single deletes. **If this
  is wrong, clearing old messages in place is impossible** and recreating becomes the only way. Test this first.
- Copying channel permission rules. The documentation limits a bot to permissions it has, and Manage Permissions to
  administrators. The design refuses to recreate when it cannot copy everything.
- Who wrote a message, and whether that was a bot or a webhook, stays visible without access to message text. The
  documentation blanks only what a message contains. If it does not hold, the filter for bots or people is dropped.
- Whether the bot is still told a member's name when they leave, for the goodbye message.
- Whether webhooks and invites are lost when a channel is deleted. The warning says they stop working.
- Whether deleting a channel deletes its threads. If not, recreating also deletes them first.
- Whether Discord rewrites channel names. The temporary name uses only small letters, digits and hyphens, and is
  matched loosely, so recovery should not depend on it.
- What happens to an announcement channel's followers, and to the system-messages, idle and onboarding settings, when
  the channel is deleted. The preview warns that they may be lost; if one turns out safe, its warning goes.
- Whether messages in an archived or locked thread can be deleted without opening it. If so, that step is dropped.
- Whether a thread's newest-message value stays put when that message is deleted. If it does, a thread may be cleared
  inside instead of deleted, which loses nothing.
- Whether the ban list returns the reason exactly as sent, which lifting temporary bans relies on. **If not, the bot
  must compare the ban's audit-log entry instead**, which needs one more permission.
