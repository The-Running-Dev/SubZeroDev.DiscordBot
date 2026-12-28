# Decision log

Append-only. Newest at the top. The rejected alternatives are the point — without them, every future session relitigates the same choice.

Once the entries pass 64 KiB, `node tools/decisions.ts --rotate` moves the oldest word for word into `design/decisions/` and lists every entry in an `## Index` here; `--show "<words>"` prints an archived one.

### 2026-12-28 — S18: A rule that kicks or bans is guarded both ways
Context: Making such a rule needs the right to do what it does. The design does not say what changing or removing one needs.
Chosen: Any change to the rule needs that right for the punishment before and after it. A save that leaves the rule as it was needs none.
Rejected: **Only the new punishment** — someone who may not ban could switch a ban rule off.

### 2026-12-28 — S18: With no rule, voiding withdraws a waiting punishment
Context: A waiting punishment is withdrawn when voiding brings the count under the limit, and the rule may be gone by then.
Chosen: A void with no rule set withdraws it.
Rejected: **Leaving it** — nothing calls for it any more.

### 2026-12-28 — S18: A warning never brings the end of a ban forward
Context: A punishment can ban someone the bot has already banned for longer, or for good.
Chosen: The longer end stays. `/ban` still sets whatever end it is given.
Rejected: **Changing the end to the rule's** — a warning would lift a permanent ban that nobody asked to lift.

### 2026-12-28 — S17: Lifting does not listen for removed bans
Context: A moderator can lift the bot's ban in Discord before it ends.
Chosen: When the end comes, the bot reads the ban and lifts it only if the reason carries the saved reference. A ban lifted by hand is found then.
Rejected: **Listening for ban removals** — another intent and event, for a check that has to be made at the end anyway.

### 2026-12-28 — S17: A ban says whether it only changed the end
Context: A second `/ban` sends nothing to Discord, and the answer has to say so.
Chosen: `ban` returns the action with `standing`, true when the ban was already in place.
Rejected: **A second method for changing the end** — the person gives the same command, and only the bot can tell which it is.

### 2026-12-28 — S17: A ban cut off by a stop is looked at once connected
Context: The program can stop between saving a ban and Discord's answer. Recovery at start runs before the connection.
Chosen: The next check after connecting reads the ban. A ban that is there is recorded as done; an absent one as uncertain, and its end is dropped.
Rejected: **Deciding during recovery** — Discord cannot be asked yet. **Recording an absent ban as failed** — it may have been placed and lifted since.

### 2026-12-28 — S17: A lift that failed leaves no history record
Context: A refused lift is tried every hour.
Chosen: It is written to the log channel the first time and then daily. The history gets a record only for a lift that was done or may have been.
Rejected: **A record for each try** — a lasting refusal would bury the member's history under one line an hour.

### 2026-12-28 — S17: Five years is 1826 days
Context: The longest temporary ban is 5 years, and a length is typed in days at most.
Chosen: 1826 days, which holds five years with a leap day.
Rejected: **1825 days** — five calendar years could be refused. **Counting by the calendar** — the same text would mean different lengths on different days.

### 2026-12-28 — S16: Everyone is shown `/history`
Context: The history needs any one of four permissions. Discord can only hide a command behind all of the ones it names.
Chosen: The command is shown to everyone, and the bot refuses those without one of the four.
Rejected: **Hiding it behind one permission** — moderators with only another of the four could not see it.

### 2026-12-28 — S16: Voiding goes by rank, without the bot's
Context: Voiding asks nothing of Discord, and invariant 28 forbids acting on someone who ranks with the actor or above.
Chosen: The person voiding needs the warning permission and must rank above the member. The bot's rank and permissions are not asked about. Voiding twice changes and logs nothing.
Rejected: **No rank check** — a junior moderator could clear a senior's warnings. **Checking the bot too** — a record could not be corrected while the bot's role is low.

### 2026-12-28 — S16: The history can be read while moderation is off
Context: The switch stops moderation from being done. The history is what was already done.
Chosen: Reading it needs only the permission. Warning and voiding need the feature on.
Rejected: **Hiding the history too** — a server could not look up its own past after turning the feature off.

### 2026-12-28 — S15: A length of time is typed as numbers with d, h, m or s
Context: `/timeout` needs a duration. Discord has no option type for one, and neither the brief nor the contract says how it is written.
Chosen: Text such as `10m`, `2h` or `1d 12h`. Anything else is refused. The dashboard takes a number and a unit.
Rejected: **A number of minutes** — 7 days becomes 10080. **A fixed list of choices** — the slice asks for any length up to 28 days.

### 2026-12-28 — S15: The reason may be left out
Context: The brief asks that each action is logged with its reason. It does not say that one must be given.
Chosen: The reason is optional. An empty one is kept as empty, and Discord's audit log gets "No reason given".
Rejected: **Requiring a reason** — it makes a moderator type something before they can stop a member.

### 2026-12-28 — S15: A refused slow mode names no record
Context: The contract's `notApplied` carries the id of a record, and also says that slow mode makes none.
Chosen: `actionId` is null for slow mode.
Rejected: **A second error code for slow mode** — every caller would answer it the same way.

### 2026-12-27 — S14: A schedule keeps the channels of its categories that it has known
Context: The log must name a channel as new the first time a scheduled clear reaches it after it was added to a category. The contract says "no recorded clear of the schedule has it as a target", which also names every channel on the first run.
Chosen: The channels a category holds when it is named are kept with the schedule. A run logs those not among them, once a clear has started for them, and adds them.
Rejected: **Reading the schedule's earlier clears** — it calls every channel new on the first run, and again once old clears are deleted.

### 2026-12-27 — S14: The preview of a change names the schedule being changed
Context: A server can have 25 schedules. The contract's preview takes only what is asked for, so changing the 25th would be refused as one too many.
Chosen: `preview`, and its route, take the id of the schedule being changed as well, and then leave the limit alone.
Rejected: **No preview for a change** — the dashboard would save without showing which channels are reached and what is lost.

### 2026-12-27 — S13: A new time zone takes effect after the next weekly run
Context: A weekly schedule keeps the moment of its next run. Changing the server's time zone does not say anything about that moment, and neither the brief nor the design asks what happens to it.
Chosen: The run already set happens at its old moment, and every later one is at the named time in the new zone.
Rejected: **Recomputing all weekly schedules at the change** — it needs a new tie from the settings to the schedules for one run.

### 2026-12-27 — S13: `/schedule` is one command with subcommands, and schedules are picked with buttons
Context: Setting up, showing, pausing, resuming and removing need different options. The Discord module knew only commands without subcommands, and the slice does not list it among what it touches.
Chosen: The Discord module learns subcommands, and gives one as "schedule add". Pause, resume and remove show the numbered list with one button for each schedule, so nobody types an ID.
Rejected: **Five separate commands** — they crowd Discord's command list. **An option that takes the ID** — IDs are long and mean nothing to the person.

### 2026-12-27 — S13: Both holds are here already, for clearing turned off and for the bot removed
Context: S14 has the criterion that switching clearing off holds every schedule. From S13 on, a schedule exists, and one that stays due while clearing is off would be run at once when it is turned on again.
Chosen: S13 holds and lifts them with the switch, and holds them when the bot is removed until an admin resumes them, so that adding the bot back never empties a channel. Categories and changing a schedule stay in S14.
Rejected: **Leaving it to S14** — between the two, the switch would not do what it says.

### 2026-12-27 — S13: Reading inside a change is part of that change
Context: Confirming a schedule and starting a due one ask whether clearing is on while they save. SQLite refuses a transaction inside a transaction.
Chosen: `Store.read` called while a change is being made reads within that change.
Rejected: **Asking before the change begins** — a switch could come between the question and the saving.

### 2026-12-27 — S11: The store has a second way in, for reading
Context: The contract gives the store `transaction`, which takes the write lock at once. Settings are read by every `/clear` and every dashboard page, and the log poster looks every few seconds, also while nothing can be saved.
Chosen: `Store.read` runs work in a transaction that takes no write lock. Settings are still read and `/clear` still answers when the database cannot be written.
Rejected: **Only `transaction`** — a full disk would make the bot unable to say whether a feature is on.

### 2026-12-27 — S10: The dashboard limits how much its requests may ask of Discord
Context: Commands and the dashboard go before clears at Discord. Anyone can send a sign-in's return address with a made-up cookie, and each one asked Discord once, so a few hundred at a time stopped all clears and real sign-ins. Someone signed in could do the same by reloading.
Chosen: Two limits for the whole dashboard. Sign-ins: four under way, 20 in a burst, then one a second. Lists and server pages: eight under way, a burst worth 100 servers, then ten servers a second. What is over is answered 429 at once and waits nowhere. A flood of even ten a second uses up the sign-ins, and real people are turned away for as long as it lasts, but it no longer holds up clears or commands.
Rejected: **A limit for each address** — behind a reverse proxy every request has the proxy's address, and believing what a header says needs a setting. **A queue** — the waiting requests are what stopped the clears.

### 2026-12-27 — S10: The dashboard asks Discord only about servers the person was in at sign-in
Context: A session holds the servers the person was in when signing in. Asking for one server by its ID could also be checked with Discord for any server the bot is in, so that anyone signed in could make the bot ask about any server.
Chosen: A server outside the session's list answers like one that does not exist, without asking Discord. A server joined later appears after the next sign-in, in the list and by its ID alike. Membership and rights in the listed servers are still asked anew at each request.
Rejected: **Asking Discord for any server ID** — strangers could spend the bot's requests, and the list and the single server would disagree.

### 2026-12-27 — S9: A command in a paused server is still answered
Context: After 50 refused requests from one server the contract stops every request for it. An answer to a command is such a request too, and the design also asks that commands say why nothing happens.
Chosen: Answers to a command or a button still go out, and say when to try again. They use the command's own token, so the server's permissions cannot make Discord refuse them. If one is refused all the same, answers stop as well until the pause ends.
Rejected: **Stopping answers too** — Discord then shows "The application did not respond", and nobody learns why. **Never stopping answers** — the limit of 50 refusals would not hold.

### 2026-12-27 — S9: The time comes from Discord also before the first command
Context: A server's data is deleted 30 days after the bot was removed. Discord's clock was known only once someone used a command; until then the computer's own clock counted, and a wrong one could delete data early.
Chosen: The clock is set by the date in Discord's first answer after the start, and more exactly by each command. Later answers do not change it, because their date is only to the second.
Rejected: **The computer's clock until the first command** — a clock a month ahead would delete data at the start. **Waiting for a first command** — a bot nobody uses would never delete anything.

### 2026-12-27 — S8: Recreating a voice channel also needs Connect
Context: The contract lists View Channel and Manage Channels for recreating. Discord takes away Manage Channels in a voice channel where Connect is denied, without showing it in the permissions themselves.
Chosen: The person and the bot also need Connect in a voice or stage channel, as for clearing it in place.
Rejected: **Following the contract to the letter** — someone could delete and remake a voice channel that Discord itself would not let them delete.

### 2026-12-27 — S8: A channel changed while it is being recreated is made again
Context: The new channel is a copy of the old one as it was at the start. Waiting for Discord can take up to an hour, and someone can change the old channel's permissions meanwhile.
Chosen: The old channel is read once more right before it is deleted. If anything but its name or place differs, the new channel is removed and made again like the old one is now. A new name is taken over. Once a deletion was sent, nothing is compared, because it may still take effect.
Rejected: **Keeping the copy** — a channel made private in the meantime would come back open to everyone. **Giving up** — the person would have to start again for a small change. **Changing the new channel to match** — a second way of setting everything, with failures of its own.

### 2026-12-27 — S7: Several channels are named by mentioning them in one text option
Context: The slices ask for a list of channels or a category in one command, not how they are named. A Discord channel option takes exactly one channel.
Chosen: `channel` also takes a category, and a second option, `channels`, takes text with any number of mentioned channels and categories. Given together, both count. Text that is not a mention or an ID is refused, never guessed.
Rejected: **Ten options, `channel-1` to `channel-10`** — a long list to fill in, and a lower limit than the 100 agreed. **Replace `channel` by the text option** — loses Discord's own picker for the usual case of one channel. **Accept channel names** — two channels can have the same name, and a wrong match deletes the wrong one.

### 2026-12-27 — S6: A forum is cleared by naming it with a `channel` option
Context: The slices say what clearing a forum does, not how to ask for it. A forum has no message box of its own, so `/clear` can only be given inside one of its posts or in another channel.
Chosen: `/clear` gets an optional `channel`, which takes any channel that can be cleared. Without it, the channel the command is given in is meant. Inside a post or thread, the refusal says to name the forum or channel.
Rejected: **Inside a post, clear its forum** — someone who means one post could lose the whole forum. **A command of its own for forums** — the same options and texts twice.

### 2026-12-27 — S5: Dates in `before` and `after` are read as UTC, and only in one form
Context: Discord has no option type for a date, so it arrives as text. A server's time zone becomes a setting only in a later slice, and a misread date deletes the wrong messages.
Chosen: `2026-12-31` or `2026-12-31 18:00`, in UTC; the option and the README say so. Anything else is refused. The preview shows the moment in the reader's own time zone, so a wrong one is noticed before Confirm.
Rejected: **Also reading "2 days ago" or 31/12/2026** — more forms, and some mean different days to different people. **The computer's own time zone** — nobody in the server can see what it is.

### 2026-12-27 — S4: With `keep-pinned`, what is pinned is looked up again every five seconds
Context: Invariant 5 says no pinned message is deleted. The bot sees what is pinned when it reads a page of up to 100 messages. Those over 14 days old go one at a time, so a page can take minutes, and a message on it may be pinned meanwhile.
Chosen: A page older than five seconds is read again before the next single deletion. A message pinned in the last seconds before its deletion can still be lost.
Rejected: **Reading each message right before deleting it** — it doubles the requests and still leaves a moment. **Only documenting it** — someone who pins a message to save it from a running clear would lose it.

### 2026-12-27 — S4: Only a thread that is archived and locked is opened to be cleared
Context: The design asks whether messages in an archived or locked thread can be deleted without opening it. Discord's documentation says that messages in an archived thread can still be deleted, and that a locked one allows it only while it is active.
Chosen: A thread that stays is opened only when it is both. The bot saves that before it opens the thread, and archives it again when it is done, cancelled or failed, and after a restart. If Discord refuses for a missing permission, invariant 54 stops all requests, so the thread stays open and the log says so. Any other thread that Discord reports as archived while its messages are being deleted is opened the same way.
Rejected: **Opening every archived thread** — it moves old threads back into everyone's channel list for nothing. **One more request after a "forbidden"** — repeated refusals can get the machine blocked by Discord.

### 2026-12-27 — S4: Threads promised to stay do stay
Context: Permissions are checked at the preview and again at Confirm. Someone without Manage Threads can be given it in between.
Chosen: What the preview said about threads holds. Threads are deleted only if the person could delete them at both times.
Rejected: **Going by the permission at Confirm alone** — threads would be deleted that the person was told would stay.

### 2026-12-27 — S3: `backUp` is a function of its own, with its own errors
Context: The contract has `backup(path)` on `Store`. A `Store` holds the data folder for itself, and the `backup` command runs as a second program while the bot runs.
Chosen: `backUp(dataDirectory, path)` opens the database only for reading and takes no lock. Its errors are `noDatabase`, `fileExists`, `damaged` and `notWritable`. It writes beside the target and renames at the end, so an unfinished backup never looks like a finished one.
Rejected: **A `Store` method** — the command could not open a `Store` while the bot runs. **Asking the running bot to make it** — that needs a way in between two programs, and gives no backup when the bot is down.

### 2026-12-27 — S3: The data folder is held by a lock in its own file
Context: Invariant 49 allows one program per data folder. The database itself must stay readable for backups.
Chosen: The bot keeps an exclusive transaction open in `bot.lock`, a separate SQLite file. The system lets go of it when the program ends, however it ends.
Rejected: **A file holding a process number** — it stays behind after a crash, and numbers mean nothing between containers. **SQLite's exclusive mode on the database** — a backup could not read it.

### 2026-12-27 — S3: Which start problems keep the program up
Context: The contract says to stay idle for a refused token or switch and for a database that cannot be used, and to exit for a folder in use. It does not say what happens with wrong settings, a port in use, a folder that cannot be written, or Discord being out of reach at the start.
Chosen: Those four are logged with the fix and end the program with an error. Compose starts it again, waiting longer each time, and none of them reaches the point where Discord counts a connection.
Rejected: **Staying up for these too** — without good settings or a port there is no health address to show the problem on, and a folder or Discord that comes back would need a restart by hand.

### 2026-12-27 — S2: A long clear that ends clean is reported in `/clears`
Context: The private reply can be edited for 15 minutes, and not after a restart, because its token is never stored. S2.3 has the ordinary message that replaces it removed after a clean finish. The log channel and the dashboard do not exist yet, so nothing in the channel then says that the clear is done.
Chosen: `/clears` shows the end, with "at least" before the count after a restart. A clear that did not end clean leaves its ordinary message in place, which points to `/clears`.
Rejected: **Leaving a final message after a clean finish** — the channel would not end empty, which is what was asked for. **Storing the reply's token** — it is a secret, and it only helps within the same 15 minutes. **A direct message to whoever asked** — members can turn those off, and the bot sends none otherwise.

### 2026-12-27 — S1: A stopped live run is accepted for S1.1
Context: S1.1 asks for a real channel with old and new messages to end up empty, with a reply giving the number deleted. The channel used was very large. 1,500 messages were deleted, none refused, some of them over 14 days old, and the user then had the bot stopped.
Chosen: The user accepts that run. It answers the question S1.1 was there for: Discord lets the bot delete old messages singly. No clear has yet finished and shown its report on real Discord; only the automated tests cover that.
Rejected: **A second run in a new, small channel** — offered, and the user chose to merge without it. **Letting the large channel finish** — at an estimated 12 old messages a minute it could take days.

### 2026-12-27 — S1: `notFound` from Discord says what is gone
Context: The contract counts `notFound` as success for deletes, and gives it no detail. Discord answers the same way when the whole channel is gone, so a clear reported messages as deleted that it never deleted.
Chosen: `notFound` carries Discord's number. Only "unknown message" (10008) counts as already deleted. Any other number ends that channel as failed.
Rejected: **Looking in the bot's own picture for the channel** — the news of its deletion can arrive after the refusal. **A separate error code for a missing channel** — other callers need the same detail for members, roles and bans.

### 2026-12-27 — S1: Discord's REST and gateway packages instead of all of discord.js
Context: The contract leaves the Discord library to the first slice.
Chosen: `@discordjs/rest`, `@discordjs/ws` and `discord-api-types`, at exact versions. They handle Discord's request limits and the live connection. `discord` keeps its own small picture of servers, channels and roles.
Rejected: **discord.js** — it keeps and hands out far more than the bot uses, message text and names included, which the design rules out. **No library** — request limits and reconnecting are easy to get wrong.

### 2026-12-27 — S1: A reply either edits the private message or adds one
Context: The contract leaves `InteractionView` open, and does not say how commands are registered with Discord.
Chosen: An interaction says who, where and what, and has two replies. `update` edits the private message and says when that stops working. `tell` adds a private message, so a second press of Confirm does not overwrite a running clear. `registerCommands` is on `DiscordClient`. Options and text files come with the slices that need them.
Rejected: **One reply method** — a late or repeated Confirm would hide the progress or the report. **Registering from `commands`** — only `discord` may talk to Discord.

### 2026-12-27 — S1: `clear.schedule_id` waits for the `schedule` table
Context: The contract's `clear` table refers to `schedule`, which a later slice adds.
Chosen: Leave the column out. The schedules slice adds it with `ALTER TABLE clear ADD COLUMN schedule_id TEXT REFERENCES schedule(id) ON DELETE SET NULL`.
Rejected: **An unused `schedule` table now** — its shape would be fixed before it is built. **The column without its reference** — SQLite cannot add the reference later without rebuilding the table.

### 2026-12-26 — The first release gains twelve improvements and stays independent of later ones
Context: The user inspected a wider product proposal and approved "Option A" with amendments. TypeScript, SQLite and the single container stay.
Chosen: Added to the first release: clearing only bots' or people's messages; a rough count in the preview; removing a timeout early; slow mode; goodbye messages; correcting a member's XP; a page of missing permissions; a public Compose file; health figures; a list of dependencies and licences; an install test on a clean machine; a full run on a test server. Nothing in the first release depends on a later one.
Rejected: **Adding features from the wider catalogue as well** — each delays the main thing, clearing. **Keeping the first release as it was** — these additions are small, and several prevent support problems for self-hosters.

### 2026-12-26 — The wider MEE6 catalogue is a roadmap, not a non-goal
Context: The brief ruled out message filtering, social alerts, custom commands, games and AI features. The user wants them kept as a long-term plan.
Chosen: They move to "Later releases" in the brief, in six groups. Still ruled out: music, importing from other bots, and recovering cleared messages.
Rejected: **Leaving them ruled out** — loses a plan the user wants. **Slicing them now** — they would be planned long before anyone builds them.

### 2026-12-26 — Nothing is built ahead for later features
Context: The user asked for a modular design that can grow without being redesigned, and for no premature abstractions.
Chosen: Rely on boundaries the first release already needs: one checked operation per action, modules that depend only downwards, settings and tables per feature, and one module that talks to Discord. The design says where each later release attaches.
Rejected: **A plugin interface, an event bus or a provider interface now** — designed without a real user, and the first release would wait for them.

### 2026-12-26 — No clearing by text, links, attachments, embeds or polls in the first release
Context: The user asked for Discord's message-content restrictions to be verified before the filters were fixed. Discord's documentation says that without that access the text, attachments, embeds, buttons and polls are all empty, for live events and for messages read later. The author, time, pinned mark and bot or webhook marks are not affected. Not yet tried on a server.
Chosen: Filters use only what stays visible: the last N, one user, bots or people, before, after, keep pinned. Clearing by content moves to the later message-filtering release.
Rejected: **Filtering by attachment without that access** — the bot would see no attachments and clear nothing. **Discord's message search** — it depends on the same access. **Asking for the access now** — it needs Discord's approval as the bot grows, for one filter.

### 2026-12-26 — The preview's count is limited and never decides anything
Context: A rough count was approved for the preview. An exact one takes as long as reading the channel.
Chosen: Read at most 1,000 messages per channel and 5 seconds in all, then say "at least". Commands are not slowed by it.
Rejected: **Discord's search total** — it depends on access to message text, may not be ready, and is documented as sometimes inaccurate. **An exact count** — in a large channel it takes minutes or more.

### 2026-12-26 — Correcting XP follows the same limits as everything else
Context: Correcting XP can hand out reward roles, which would be a way around role permissions.
Chosen: It needs Manage Server, is logged, stops at zero, and is refused if it would give a reward the admin could not give directly. Rewards above a lowered level stay and are listed. Members ranked at or above the admin are refused, except the admin's own XP.
Rejected: **Taking rewards away when XP is lowered** — the same role may have been given by hand. **No reward check** — Manage Server would then hand out any reward role.

### 2026-12-26 — n8n connects through a documented API and webhooks, in the automation release
Context: The user wants the bot to stay compatible with outside n8n workflows through documented APIs and webhooks, with the first release independent of later ones.
Chosen: Both are planned for the third later release. The first release keeps every action behind one operation, so an API can call the same ones. Its own HTTP interface serves only the dashboard and is not promised to stay the same. The bot never needs n8n.
Rejected: **A public API in the first release** — needs keys, limits, versions and documentation before anyone uses it. **Building on n8n** — self-hosters would have to run it.

### 2026-12-26 — PluginKit is preferred when outside plugins are needed
Context: SubZeroDev.PluginKit exists under the MIT licence. The bot has no outside plugins yet.
Chosen: Use it once independently distributed plugins are needed, in separate processes and through the API. A plugin never gets the bot token.
Rejected: **Adopting it now** — nothing would use it. **Loading plugins into the bot** — a faulty or hostile one would have the token and every server's data.

### 2026-12-26 — Platform's licence and packages are Platform's concern, not a blocker here
Context: SubZeroDev.Platform is written for .NET, has no licence, and publishes its packages only to a private feed that needs a sign-in (checked 2026-12-26). Self-hosters could not fetch them.
Chosen: The bot does not use Platform. Both limits are recorded for the wider set of projects and hold up nothing here.
Rejected: **Building on Platform** — it changes the language, and self-hosting would need private credentials. **Waiting for them to be fixed** — the bot gains nothing from it.

### 2026-12-26 — Health figures sit on a separate port, off by default
Context: Operators need to see reconnects, rate limits, clear progress and late schedules. The dashboard has no operator area, by an earlier decision.
Chosen: Totals without server names, on a second port that is off by default and not published by the Compose file. The public health address gives only the state.
Rejected: **An operator page in the dashboard** — already rejected as a second kind of administrator. **Figures on the public address** — shows strangers how loaded the bot is.

### 2026-12-25 — A member can delete everything about them, warnings included
Context: Red team F15. Member deletion missed several stored IDs, and people no longer in a server could not ask. Chosen by the user, against the recommendation.
Chosen: `/my-data delete` or a dashboard sign-in deletes a person's XP, warnings and past punishments at once, and blanks their ID everywhere else. No admin is asked. Accepted cost: a member can wipe their warnings to stay under the punishment limit. A running clear keeps the ID until it ends, and a temporary ban still ends on time.
Rejected: **Deleting XP and blanking IDs, with an admin deciding about warnings** (recommended) — keeps the punishment rule meaningful, but the member does not get everything deleted.

### 2026-12-25 — Clears and log entries are kept for 90 days
Context: Red team F9. Hourly schedules in 100 servers could add over 20 million records a year. Chosen by the user.
Chosen: Ended clears and log entries are deleted daily once 90 days old. Scheduled runs that found nothing are not logged. Warnings, timeouts, kicks and bans have no time limit.
Rejected: **Keeping everything** — the disk fills, and then every clear stops.

### 2026-12-25 — A clear must start within an hour of being confirmed
Context: Red team F8. A confirmed clear could wait days behind others and then run for someone who had lost the right. Chosen by the user.
Chosen: Each channel must start within an hour, after checking the requester again. Channels that did not start are cancelled and reported. The hour never stops one that has started. Accepted cost: in a clear of many large channels, the ones still waiting after an hour need a new clear. Design choice, not asked: turning clearing off cancels running clears too, because it is how an admin stops a mistake.
Rejected: **No limit** — a recreate could destroy days of new messages.

### 2026-12-25 — Category schedules include channels added later
Context: Red team F3. A schedule on a category is checked against the channels in it at setup, so later ones are cleared though its creator may have no right to clear them. Chosen by the user. A deliberate exception to "Nobody gains power through the bot".
Chosen: Every channel in the category is cleared, including private ones added later. The creator is warned at setup, and the log names each new channel the first time it is reached.
Rejected: **Clearing only the channels present at setup** — safer, but every new channel needs the schedule changed by hand.

### 2026-12-25 — A warning cannot hand out a punishment its giver could not
Context: Red team F4. A moderator who may only time people out could trigger an automatic ban. Chosen by the user.
Chosen: The warning counts, the punishment is saved as due, and the log channel asks someone with the right to apply or dismiss it.
Rejected: **Punishing anyway because an admin set the rule** — a moderator could ban through the bot. **Refusing the warning** — the moderator could not warn at all near the limit.

### 2026-12-25 — Threads with newer replies or kept pins are cleared inside, not deleted
Context: Red team F1. Deleting a whole thread took messages posted after the clear was confirmed, and pins that were to be kept. Chosen by the user. Narrows "Only a full wipe deletes threads".
Chosen: The thread or forum post stays, with its new replies and kept pins. Its old messages are deleted.
Rejected: **Skipping such threads** — leaves old messages behind. **Deleting them with a warning** — destroys messages the user was told would stay.

### 2026-12-25 — The bot lifts only its own bans
Context: Red team F5. A failed second ban could make a temporary ban permanent, and an admin's permanent ban could be lifted.
Chosen: Each ban carries a reference in its Discord reason, checked before lifting. A second ban on someone the bot already banned only changes the end date. Someone else's ban is refused, not replaced.
Rejected: **Remembering only that the member is banned** — cannot tell whose ban it is. **Reading the audit log** — needs another permission; it is the fallback if Discord does not return the reason unchanged.

### 2026-12-25 — A schedule can be stopped for several reasons at once
Context: Red team F2. One saved reason could overwrite another, so a schedule someone paused could restart by itself.
Chosen: Three separate holds: by an admin, clearing off, bot removed. Each is lifted only by its own cause.
Rejected: **One reason with an order of importance** — still loses the reason it replaced.

### 2026-12-25 — Every kind of request is shared between servers, and refusals are counted
Context: Red team F7. Only clears were shared fairly, and Discord blocks an address after 10,000 refused requests in 10 minutes. Extends "Strangers' servers share fairly".
Chosen: Three lanes (commands, automatic work, clears), each handed out one server at a time. A server that causes 50 refusals in 10 minutes is stopped for 10 minutes.
Rejected: **Limits in each feature** — every new feature could forget them.

### 2026-12-25 — One container, one TypeScript program, one SQLite file
Context: The bot must run locally or on the VPS, be easy to self-host, include a dashboard, and handle up to 100 servers. Chosen by the user from three options.
Chosen: Bot, clears, schedules and dashboard in one process, with SQLite on a volume. Accepted costs: an update or crash briefly takes bot and dashboard down together; several copies cannot share the work; growing well past 100 servers would mean changing the database.
Rejected:
- **Separate bot, clearing worker and dashboard on PostgreSQL** — grows to thousands of servers, and the VPS already runs PostgreSQL. But self-hosters would run about four containers, for growth the brief does not ask for.
- **Building on YAGPDB** (MIT, Go) — already has a dashboard, moderation and self roles. But its clean command covers only the last 1,000 messages and none older than two weeks, so the main feature would still have to be built, in a large Go codebase needing PostgreSQL and Redis. It also brings automatic moderation, a non-goal.
- **One container with PostgreSQL beside it** — a second container and password for every self-hoster, and no need for it at this size.

### 2026-12-25 — Finishing a clear matters more than speed
Context: Messages over two weeks old must be deleted one at a time. Agreed by the user.
Chosen: An in-place clear may take hours or days, but finishes or reports exactly what it could not delete. It resumes after a restart. Recreating is the fast way.
Rejected: **Stopping at a time or size limit** — the brief asks for channels of any size.

### 2026-12-25 — Clears resume and schedules catch up once; other missed events are lost
Context: One copy runs on one machine, so updates cause short gaps. Agreed by the user.
Chosen: After downtime, clears resume and each overdue schedule runs once. XP, welcomes and automatic roles missed while offline are not made up.
Rejected: **Rebuilding missed events from history** — much more work, and late welcomes are odd.

### 2026-12-25 — Only a full wipe deletes threads
Context: The brief says threads in a cleared channel are deleted, but not what a filtered clear does. Agreed by the user.
Chosen: A filtered or age-based clear leaves a channel's threads alone. In a forum, filters apply to whole posts, by who started them and when.
Rejected: **Filtering inside every thread** — slower, and leaves hollowed-out conversations. **Deleting threads whenever a clear runs** — "delete Bob's messages" would destroy other people's.

### 2026-12-25 — Schedules only ever clear in place
Context: A recreated channel gets a new ID and loses its pins. Agreed by the user.
Chosen: Schedules cannot use the recreate method. The database refuses such a row.
Rejected: **Allowing it with a warning** — nobody is there to read the warning on the hundredth run.

### 2026-12-25 — Discord decides who may do what, at the moment of each action
Context: Commands and the dashboard need the same rules. Agreed by the user.
Chosen: Every operation checks the person's current Discord permissions. The dashboard drops the sign-in token after reading the server list. A schedule belongs to the server and keeps running after its creator leaves.
Rejected: **The bot's own list of admins** — a second set of rules to drift. **Trusting the permissions returned at sign-in** — they go stale and ignore channel-specific rules. **Storing sign-in tokens to refresh the list** — a secret worth stealing, to save an occasional new sign-in.

### 2026-12-25 — Nobody gains power through the bot
Context: The bot usually holds more permissions than the person using it.
Chosen: A wipe deletes threads only if the person may also manage threads; otherwise threads stay and the preview says so. Setting up automatic roles, self roles or level rewards needs Manage Roles and a rank above the role. A schedule needs Manage Server and the right to clear each channel in it.
Rejected: **Manage Messages alone for a wipe with threads, and Manage Server alone for roles** — simpler, but a moderator could delete threads they cannot delete in Discord, and an admin could hand themselves a higher role.

### 2026-12-25 — Strangers' servers share fairly and can be blocked by configuration
Context: Anyone can invite the public bot. That servers are untrusted was agreed by the user; the numbers and the method are design choices.
Chosen: Clears share 30 of Discord's 50 requests a second, one server at a time in turn. Commands have their own 20. Blocked servers are listed in the operator's configuration.
Rejected: **First come, first served** — one huge clear would hold up everyone. **An operator area in the dashboard** — a second kind of administrator with power over every server, for something rarely needed.

### 2026-12-25 — "Last N" is turned into a fixed range before anything is deleted
Context: A clear must survive a crash without deleting too much.
Chosen: Find the Nth matching message, save it, then delete down to it.
Rejected: **Counting while deleting** — after a crash, messages already deleted cannot be counted, so older ones nobody chose would go.

### 2026-12-25 — Recreate makes the new channel before deleting the old
Context: Deleting a channel cannot be undone.
Chosen: Create under a temporary name, delete the old one, rename, then update every setting that pointed to it.
Rejected: **Delete first** — simpler, but a failure in between loses the channel. **Recreating when some permission rules cannot be copied** — could expose a private channel, so the bot refuses instead.

### 2026-12-25 — The bot does not ask for access to message text
Context: Discord treats message text as privileged, with a review above 10,000 users.
Chosen: Request only the member-list access, needed for welcomes and automatic roles. Message text is never read or stored.
Rejected: **Requesting it anyway** — no feature uses it. To be proven on a test server before the rest is built.

### 2026-12-25 — Actions are saved before they are sent, and not repeated blindly
Context: A crash or lost reply can leave it unclear whether Discord acted.
Chosen: Record first, send, then mark applied, failed or uncertain. Deletes are repeated freely; kicks, bans and posts are not. A temporary ban's end is saved before the ban.
Rejected: **Send, then record** — a crash could turn a temporary ban into a permanent one.

### 2026-12-25 — The punishment rule repeats, and warnings do not expire
Context: The brief sets a number of warnings but not what the next one does.
Chosen: One rule per server. Every warning at or above the limit triggers it. Moderators can void a warning.
Rejected: **Punishing only at the exact number** — later warnings would do nothing. **Expiring warnings and escalating steps** — not asked for; can be added later.

### 2026-12-25 — Schedules stay paused when the bot is added back to a server
Context: Data is kept for 30 days after removal, so an old schedule could start deleting on return.
Chosen: Settings and history come back; schedules wait for an admin to resume them.
Rejected: **Resuming automatically** — an unexpected wipe cannot be undone.

### 2026-12-25 — Detailed settings live only on the dashboard
Context: The brief asks for control by both commands and dashboard, and full settings on the dashboard.
Chosen: Commands cover every action, schedules, and turning features on or off. `/settings` links to the dashboard.
Rejected: **A command for every setting** — builds and maintains everything twice.

### 2026-12-28 — Rule screening is noticed only for joins seen since the bot started
Context: Discord sends no event for passing screening, only a member update, and the bot keeps no member list.
Chosen: Remember who joined pending while the bot runs. Someone who joined before a restart and passes after it gets no automatic roles and no level rewards, like other missed joins.
Rejected: **Saving pending joins** — a table and its erasure for a narrow case. **Giving roles on any member update** — would hand back roles an admin took away.

### 2026-12-28 — A goodbye uses the account's display name, not the server nickname
Context: Discord sends the user, not the member, when someone leaves.
Chosen: The global display name, else the username. Bots are welcomed, given roles and said goodbye to like anyone else.
Rejected: **Keeping every member's nickname** — stores data about people for one line of text.

### 2026-12-28 — The invite link asks for Manage Roles, and for Ban Members
Context: Giving roles needs Manage Roles. Ban Members had been left out of the link when bans were built.
Chosen: Add both. A server invited earlier grants them by hand.
Rejected: **Waiting for the self-role slice** — automatic roles would not work from a fresh invite.

### 2026-12-28 — Deleted messages are noticed from Discord's deletion events
Context: A self-role message deleted by hand must be shown as gone.
Chosen: Ask for the Guild Messages intent. It is not privileged, and without the Message Content intent the events carry no text. A deletion made while the bot is away is noticed when the message is next edited.
Rejected: **Reading each message at startup** — up to 50 requests per server for a case that one edit shows.

### 2026-12-28 — A self-role message is saved before it is posted
Context: A message with buttons that the bot knows nothing about would do nothing when pressed.
Chosen: Save first, then post, and remove the record if posting fails.
Rejected: **Posting first** — a restart in between leaves dead buttons in the channel.

### 2026-12-28 — The invite link asks for Add Reactions
Context: The bot puts the first reaction on a reaction role message, and the link did not ask for that permission.
Chosen: Add it. A server invited earlier grants it by hand, and is told so when it tries to post such a message.
Rejected: **Leaving the link as it was** — reaction roles would not work from a fresh invite.

### 2026-12-28 — A reaction role message lists its choices in its text
Context: A reaction carries no label, so members would not know which emoji gives which role.
Chosen: One "emoji label" line per choice below the admin's text, within Discord's 2000 characters.
Rejected: **Only the admin's text** — the labels would be asked for and never shown.

### 2026-12-28 — A reaction role message is kept only with all its reactions
Context: Adding a reaction can fail after the message is posted.
Chosen: Delete the message and keep nothing. A reaction made while the bot is still adding its own, or while it is off, changes no role.
Rejected: **Keeping a partly offered message** — members could pick some roles only, with nothing saying why.

### 2026-12-28 — Choices no longer offered lose their reactions before new ones are added
Context: A message holds 20 different emoji, so on a full one the new reaction was refused until the old one was gone.
Chosen: Take the dropped emoji off first, everyone's where the bot has Manage Messages, else its own. Put its own back if the save fails.
Rejected: **Adding first** — a full message could never have an emoji changed.

### 2026-12-28 — One pick with reactions needs Manage Messages
Context: Taking a member's earlier reaction off needs it, and each refusal counts towards a pause of everything the bot does in the server.
Chosen: Refuse to post or save such a message without it, and do not ask Discord when it has been taken away since. The role still changes.
Rejected: **Trying each time** — one busy message could stop the bot for the whole server.

### 2026-12-28 — Reward roles cannot be set until the slice that gives them
Context: The levels settings hold the reward roles, and nothing gives them yet.
Chosen: Refuse a save that changes them.
Rejected: **Keeping what is sent** — an administrator would set rewards that never arrive, unchecked against what the bot may grant.

### 2026-12-28 — The leaderboard on the dashboard names members by ID
Context: The bot keeps no member names, and asking Discord for each row costs a request for every member listed.
Chosen: Show the ID. `/leaderboard` mentions the member, which Discord shows as a name without notifying anyone.
Rejected: **Asking for each name** — a page of 50 members would be 50 requests against the server's limit.

### 2026-12-28 — Two messages of the same millisecond earn once
Context: Discord may deliver a message again after a restart, and the bot keeps no list of messages it has counted.
Chosen: Only a message later than the last one that earned earns, even with no wait between messages.
Rejected: **Keeping the counted message IDs** — a row for every message, to tell apart two that a person cannot send.

### 2026-12-28 — A reward added after a level was passed is not given at once
Context: Rewards are given when a level is reached, and an administrator may add one for a level that members have passed.
Chosen: Give it to such a member when they join again. Whoever reaches the level from then on gets it at once.
Rejected: **Giving it to everyone past the level** — one save could ask Discord for thousands of role changes.

### 2026-12-28 — Voice presence is told only for people
Context: Voice time counts only where two people who are not bots are together.
Chosen: The `discord` module leaves bots out of `voicePresence`.
Rejected: **A flag on each event** — nothing else needs to know where a bot is.

### 2026-12-28 — What an XP correction accepts
Context: The design gives no limits for the change or the reason.
Chosen: A whole number other than 0, at most 1,000,000,000 either way, and a reason of at most 400 characters, which may be left empty.
Rejected: **No limit** — a total that large is no longer counted exactly, and the reason is shown in one log message.

### 2026-12-28 — Which servers are told of a deletion
Context: A person may ask to delete their data for every server, and the request says nothing about where they were.
Chosen: Only the logs of servers that held something about them say that a member deleted their data.
Rejected: **Every server the bot has** — most never held anything about the person, and the entry would be noise there.

### 2026-12-28 — Which licences the image build judges
Context: The image holds the bot, Node.js, the bot's npm packages and the base image's Debian packages, some under licences such as GPL-2.0-only that could not be part of an AGPL-3.0 program.
Chosen: The build judges the fit of what the bot's program is built from (Node.js and the npm packages). Debian's packages are listed with their licences and must each have a licence file; they are separate programs that lie beside the bot's.
Rejected: **Judging every package** — no Debian base image would pass. **A base image without a system** — a large change to how the bot is built and checked, for no change to what the bot's licence covers.

## Open
- What Discord's developer policy requires for a privacy policy, terms and data deletion. Settle before launch.
- Which SubZeroDev.com subdomain the dashboard uses.
- Whether single deletion works on messages older than two weeks. Discord documents no limit. The first slice must prove it; if it fails, clearing old messages in place is impossible.
- Whether Discord returns a ban's reason exactly as sent. If not, the bot must read the audit log to tell whose ban it is.
- Whether Discord still shows who wrote a message, and whether a bot or webhook did, without access to message text. The documentation says so; if it is wrong, the filter for bots or people is dropped.
