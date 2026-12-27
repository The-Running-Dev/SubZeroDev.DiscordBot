# Slices — SubZeroDev.DiscordBot

Written from `20-contract.md`. All thirty slices together are the first release, and nothing is released before all of them
work. Later releases in the brief have no slices yet, and no slice here depends on them.

**Needed before S1, from the owner:** a Discord application with its bot token, and a server used only for testing.
One text channel there must hold messages more than 14 days old. Tests that delete, kick or ban run only on that server.

"On the test server" means against real Discord. Every other criterion runs automatically against a stand-in for Discord.
"Invariant" numbers refer to the contract.

## S1 — Clear one text channel, old messages included
Status: done
Delivers: Someone who may manage messages runs `/clear` in a text channel, sees what will happen, confirms, and the channel is emptied, however old the messages are.
Touches: core, store, discord, access, clearing, commands, app
Depends on: none
Acceptance:
  - S1.1 On the test server, a text channel with at least 3 messages older than 14 days and 3 newer ones is empty after `/clear` and Confirm, and the reply gives the number deleted. If old messages cannot be deleted singly, work stops here and the design is reopened.
  - S1.2 With 1, 2, 100, 101 and 250 recent messages, the delete requests are: one single; one bulk of 2; one bulk of 100; one bulk of 100 and one single; bulks of 100, 100 and 50.
  - S1.3 A message 15 days old is deleted singly and one 13 days old in bulk. If a bulk delete is refused over age, every message in that batch is still deleted, one at a time.
  - S1.4 Before Confirm is pressed, the reply names the channel and the method and no delete request has been sent. Confirm pressed by someone else, pressed twice, or pressed after 15 minutes starts no further clear (invariant 10).
  - S1.5 A message posted after Confirm is still there when the clear ends (invariant 1).
  - S1.6 Without Manage Messages, the person gets a reply naming that permission and nothing is deleted. The same happens when the bot lacks it.
  - S1.7 If the person loses Manage Messages between the preview and Confirm, nothing is deleted (invariants 26, 27).
  - S1.8 A message Discord refuses to delete is skipped and counted, and the report does not say "clean" (invariant 15). A message already gone counts as deleted.
  - S1.9 When Discord answers "too many requests, wait 2 seconds", the next request on that route comes at least 2 seconds later and the clear completes.
  - S1.10 The ID 9007199254740993 is stored, read back and compared without change (invariant 48).
  - S1.11 After a clear, neither the database nor the log contains the text of a deleted message, a member's name or the bot token (invariant 43).
Out of scope: resuming after a restart, threads (the reply says they stay), filters, more than one channel, the dashboard

## S2 — Clears of any size survive restarts and can be watched and cancelled
Status: done
Delivers: A long clear carries on after the bot restarts, shows its progress, and can be stopped from `/clears`.
Touches: store, discord, clearing, commands, app
Depends on: S1
Acceptance:
  - S2.1 The program is killed while clearing 1,000 messages. After a restart, all 1,000 are gone, messages posted after Confirm remain, and the report says "at least" before the count.
  - S2.2 `/clears` lists the running clear with its count. After Cancel, at most one more delete request is sent and the clear is shown as cancelled (invariant 14).
  - S2.3 Progress appears in the private reply. Once Discord stops accepting edits to it, one ordinary message carries on with counts only: no channel name, no requester (invariant 19). It is removed after a clean finish.
  - S2.4 At the first "forbidden" reply, no further request is sent for that channel and the report names the missing permission (invariant 54).
  - S2.5 If the bot loses Read Message History mid-clear and Discord returns an empty page, the channel is reported as failed, not as done (invariant 17).
  - S2.6 A second `/clear` in a channel being cleared is refused and points to the running clear (invariant 11).
  - S2.7 When Discord gives no answer for 10 minutes and then recovers, the clear completes without anyone acting.
  - S2.8 When the database cannot be written, `/clear` answers that nothing was done and sends no delete request. A running clear pauses and goes on once writing works.
  - S2.9 The same Confirm press delivered twice by Discord starts one clear (invariant 56). A dropped connection that resumes loses and repeats no event.
Out of scope: showing progress on the dashboard, limits between servers

## S3 — Run it as a container
Status: done
Delivers: Someone can start the bot with Docker Compose, gets setup mistakes explained by name, and can back up and upgrade without losing data.
Touches: store, discord, commands, app, the container image, the Compose file, the example settings file
Depends on: S2
Acceptance:
  - S3.1 With the example file filled in, `docker compose up` brings the bot online, `GET /healthz` reports it connected, and `/clear` works.
  - S3.2 With a wrong token, the container keeps running, makes no second connection attempt in 10 minutes, and both the log and `/healthz` name `DISCORD_TOKEN` (invariant 53). With Server Members access off, both name that switch.
  - S3.3 `check` names each missing or invalid setting and exits with an error. `PUBLIC_URL=http://example.com` is refused and `http://localhost:8080` is accepted. `DISCORD_TOKEN_FILE` works in place of `DISCORD_TOKEN`.
  - S3.4 `backup` run during a clear writes a file that passes SQLite's integrity check, and the bot starts from it.
  - S3.5 A second copy started on the same data folder exits and says why; the first is unaffected (invariant 49).
  - S3.6 A database with a newer version number is not opened and its bytes do not change. An upgrade saves a copy first; if the upgrade fails, the database is as it was and the log names the copy.
  - S3.7 A pre-upgrade copy 31 days old is removed, and one 29 days old is kept.
  - S3.8 `docker stop` during a clear ends the program cleanly, and the clear goes on at the next start.
  - S3.9 `/about` gives the running version, the licence and the address in `SOURCE_URL`.
Out of scope: publishing the image, builds for ARM, the health figures port

## S4 — Threads, pins, announcement channels and voice chat
Status: todo
Delivers: A full clear also removes threads, can keep pinned messages, and works in announcement channels and voice-channel chat.
Touches: discord, access, clearing, commands
Depends on: S2
Acceptance:
  - S4.1 A full clear deletes active, archived and private archived threads that have no reply newer than Confirm.
  - S4.2 A thread with a newer reply stays with that reply, its older messages are gone, and the report counts it as kept (invariant 1).
  - S4.3 With `keep-pinned`, a pinned message stays, and a thread with a pin stays with only that pin (invariant 5). Without it, pinned messages are deleted.
  - S4.4 An archived thread that is kept is archived again afterwards.
  - S4.5 For someone without Manage Threads, the preview says threads will stay, and they do.
  - S4.6 On the test server, an announcement channel and the chat of a voice channel are emptied.
  - S4.7 The program is killed while clearing inside a thread. After a restart that thread and the rest of the channel are finished.
Out of scope: forums, clearing one thread on its own

## S5 — Clear only some messages, with a rough count first
Status: todo
Delivers: Someone can clear the last N messages, one person's, only bots' or only people's, or those before or after a date, and sees roughly how many that is.
Touches: discord, clearing, commands
Depends on: S4
Acceptance:
  - S5.1 `last` 10 in a channel of 50 deletes exactly the newest 10. Killed after 5 and restarted, it still deletes exactly those 10 (invariant 3).
  - S5.2 In a channel with messages from Ann, Bob, a bot and a webhook: `user` Ann deletes only Ann's; `from` bots deletes the bot's and the webhook's; `from` people deletes Ann's and Bob's. On the test server, `from` works without access to message text.
  - S5.3 `before` and `after` leave out a message sent at exactly the given moment. Combined with `user`, only messages matching all of them are deleted (invariant 2).
  - S5.4 `user` together with `from`, or `after` later than `before`, is refused and names the option.
  - S5.5 A filtered clear deletes no thread (invariant 4).
  - S5.6 With 40 matching messages the preview says 40. With 1,500 messages it says at least 1,000, after reading no more than 1,000. It says messages in threads are not counted.
  - S5.7 When counting takes longer than 5 seconds, the preview appears anyway, with what was counted or without a count.
  - S5.8 When messages are added between the preview and Confirm, the clear deletes everything that matches, whatever the count said (invariant 57).
Out of scope: filtering by text, links, attachments, embeds or polls

## S6 — Forums
Status: todo
Delivers: Clearing a forum removes its posts, and filters pick whole posts by who started them and when.
Touches: discord, access, clearing, commands
Depends on: S5
Acceptance:
  - S6.1 A full clear of a forum deletes every post without a newer reply. A post with one stays, with only the newer replies.
  - S6.2 `user` Ann deletes the posts Ann started, including others' replies in them, and no other post.
  - S6.3 `from` bots deletes posts started by a bot or webhook. A post whose first message is gone stays and is counted as kept.
  - S6.4 With `keep-pinned`, a pinned post and a post holding a pinned message stay (invariant 5).
  - S6.5 The preview's count is in posts and says so.
  - S6.6 Without Manage Threads, clearing a forum is refused and the reply names that permission.
Out of scope: editing forum tags or settings

## S7 — Several channels at once, and skipping the confirmation
Status: todo
Delivers: One command clears a list of channels or a category, and people in a hurry can skip the confirmation.
Touches: discord, clearing, commands
Depends on: S6
Acceptance:
  - S7.1 `/clear` on a category lists every channel in it that can be cleared, and each one that cannot with the reason. Confirm clears exactly the listed ones.
  - S7.2 A channel added to the category after the preview is not cleared (invariant 9).
  - S7.3 101 channels are refused with the limit of 100. An 11th unfinished clear in a server is refused with the limit of 10.
  - S7.4 At most 3 channels of one server are being cleared at a time. A channel not started 1 hour after Confirm is cancelled, untouched, and named in the report. One that started before then finishes (invariant 16).
  - S7.5 If the requester loses the right to clear a waiting channel, that channel is cancelled with that reason and the others go on.
  - S7.6 With `skip-confirmation`, the clear starts at once, is recorded as skipped, and no count is made. Without it, the default, nothing starts before Confirm (invariant 8).
  - S7.7 A preview longer than 2,000 characters shows totals and the first channels, with the full list attached as a text file (invariant 55).
Out of scope: clearing a whole server with one choice

## S8 — Recreate a channel for a near-instant wipe
Status: todo
Delivers: Someone who may manage channels can replace a channel with an empty copy, after clear warnings, and a failure never loses the channel.
Touches: store, discord, access, clearing, commands
Depends on: S7
Acceptance:
  - S8.1 On the test server, the new channel has the old one's name, position, topic, slow mode and permissions, and the old channel is gone.
  - S8.2 Recreating happens only when that method is chosen. The preview warns about the new channel ID, webhooks and invites, and lost pins. A filter or `keep-pinned` with it is refused (invariant 6).
  - S8.3 If the new channel cannot be created, the old one is untouched. If the old one cannot be deleted, the new one is removed and the report says nothing was changed.
  - S8.4 The program is killed after each step in turn. After every restart exactly one of the two channels is left, with the right name (invariants 12, 18).
  - S8.5 If two channels carry the temporary name after a crash, nothing is deleted and the report names both.
  - S8.6 If the requester loses Manage Channels just before the old channel would be deleted, the old one stays and the new one is removed.
  - S8.7 The preview refuses a Community server's rules channel, and a channel with a permission rule the bot may not set, and offers clearing in place.
  - S8.8 If the final rename is refused, the report says the channel was cleared and must be renamed.
  - S8.9 Cancel after the old channel's deletion began answers that it is too late, and the recreate finishes.
Out of scope: copying messages, webhooks or invites

## S9 — Many servers side by side
Status: todo
Delivers: One server's work never holds up another's, the operator can block a server, and a server's data goes 30 days after the bot is removed.
Touches: store, discord, clearing, servers, app
Depends on: S3, S8
Acceptance:
  - S9.1 While server A clears 100 channels of 1,000 old messages, a 10-message clear in server B finishes before any of A's channels do.
  - S9.2 In any second, clears send at most 30 requests in total (invariant 50). With 5 clears running, `/about` is answered within 3 seconds.
  - S9.3 After 50 refused requests in 10 minutes from one server, no request goes out for it for 10 minutes and other servers go on (invariant 51). After 5,000 in total only commands and dashboard actions go out; after 8,000, nothing.
  - S9.4 The bot leaves a server listed in `BLOCKED_GUILD_IDS` at startup, and again right after being invited there.
  - S9.5 Removing the bot cancels that server's clears. Its data is there on day 29 and gone from every table on day 31 (invariants 44, 45).
  - S9.6 A server that Discord reports as unavailable for a day keeps its data and gets no removal date. A removal that happened while the bot was off is noticed at the next start.
  - S9.7 Added back on day 20, the server keeps its data.
Out of scope: more than one running copy, an operator page

## S10 — Sign in to the dashboard
Status: todo
Delivers: People sign in with Discord and see the servers they share with the bot, and nothing about any other.
Touches: store, discord, access, identity, web, app
Depends on: S9
Acceptance:
  - S10.1 After signing in, a person sees exactly the servers that both they and the bot are in, and an Invite link.
  - S10.2 A sign-in returned with a wrong or missing state starts no session and shows "Sign-in didn't work, try again".
  - S10.3 Asking for a server the person is not in gives the same 404 answer as one that does not exist.
  - S10.4 Once someone's rights are taken away in Discord, their next request that needs them is refused, without signing out.
  - S10.5 A change sent from another website's origin is refused with 403. A return address on another website is replaced by the dashboard's start page.
  - S10.6 The database holds neither the session token nor a Discord sign-in token, and the log holds neither them nor the client secret.
  - S10.7 A session ends after 7 days and at sign-out; the next request gives 401.
  - S10.8 Being the operator gives no access to a server (invariant 30).
  - S10.9 Every page's footer links to `SOURCE_URL`.
Out of scope: changing anything from the dashboard

## S11 — Settings, switches and the log channel
Status: todo
Delivers: Admins turn features on and off, choose a log channel and time zone, and see what the bot has done.
Touches: store, access, settings, journal, clearing, commands, web, app
Depends on: S10
Acceptance:
  - S11.1 `/feature` clearing off makes `/clear` answer that it is off, and cancels running clears except a recreate that is already deleting.
  - S11.2 Without Manage Server, `/feature` and saving on the dashboard are refused. `/settings` replies with a link to that server's page.
  - S11.3 Two admins open the same settings. The second to save is refused and shown the first one's version.
  - S11.4 With a log channel set, a finished clear adds one entry with its counts, posted there and shown on the dashboard. The channel is given as a mention, and nobody is notified (invariants 19, 52).
  - S11.5 With the log channel deleted, the entry shows as not posted on the dashboard. Once a new one is set within a day, it is posted.
  - S11.6 Someone who cannot see a channel does not get its ID in the log.
  - S11.7 Recreating the log channel makes the setting point to the new one (invariant 13).
  - S11.8 Log entries and ended clears 91 days old are deleted, and those 89 days old are kept (invariant 47).
  - S11.9 A damaged settings row turns off only that feature in only that server, and is logged.
Out of scope: settings of features that do not exist yet

## S12 — Clear from the dashboard
Status: todo
Delivers: Everything `/clear` does can be done on the dashboard, with live progress, and holding Shift skips the confirmation.
Touches: clearing, web
Depends on: S11
Acceptance:
  - S12.1 Choosing channels, a method and filters and pressing Clear opens a dialog with the channels, the method, the warnings and the rough count. Nothing is deleted until it is confirmed.
  - S12.2 Holding Shift while pressing Clear starts it with no dialog, and it is recorded as skipped. This works for clearing in place and for recreating.
  - S12.3 The page shows the count rising without being reloaded, and Cancel stops the clear.
  - S12.4 For the same person and channel, the dashboard and `/clear` allow and refuse the same things.
  - S12.5 Using a preview or clear ID from server A on server B gives 404, also for someone who is in both (invariant 58).
Out of scope: schedules

## S13 — Clear on a schedule
Status: todo
Delivers: Admins set up repeating clears by command, and a missed one runs once when the bot is back.
Touches: store, access, schedules, clearing, commands, app
Depends on: S11
Acceptance:
  - S13.1 `/schedule add` shows the channels and warnings and saves nothing until confirmed. It then clears at each due time with no further question.
  - S13.2 An hourly schedule, after 5 hours offline, creates one clear on return, and its next due time is in the future (invariant 21).
  - S13.3 The program is killed at any point around a due time. After a restart there is one clear for that run, not none or two (invariant 22).
  - S13.4 An age of 7 days deletes messages older than 7 days and leaves newer ones and threads. Recreating is not offered (invariant 7).
  - S13.5 It needs Manage Server and the right to clear every named channel. A 26th schedule, and a repeat under 1 hour, are refused.
  - S13.6 `/schedule pause` removes the due time, `resume` sets one counted from now, `list` shows both states, and `remove` stops it for good (invariant 23).
  - S13.7 A weekly schedule at 02:30 in Europe/Berlin runs once on the night clocks go forward and once on the night they go back.
  - S13.8 A run that deleted nothing and met no problem adds no log entry.
  - S13.9 Recreating a scheduled channel makes the schedule point to the new one (invariant 13).
Out of scope: categories, the dashboard

## S14 — Schedules for categories, and on the dashboard
Status: todo
Delivers: A schedule can cover a category, including channels added later, and schedules are managed on the dashboard.
Touches: settings, schedules, servers, commands, web, app
Depends on: S13
Acceptance:
  - S14.1 Setting up a category schedule warns that channels added later are included. One added later is cleared at the next run, and the log names it as new that time only.
  - S14.2 Turning clearing off holds every schedule. Turning it on again resumes them, except one an admin had paused (invariant 24).
  - S14.3 After the bot is removed and added back, schedules stay paused until an admin resumes them, also if clearing is switched off and on.
  - S14.4 While Discord has not yet sent a server's channels, or reports it unavailable, a due schedule keeps its due time and runs afterwards (invariant 25).
  - S14.5 A channel already being cleared is left out of that run and named in the log.
  - S14.6 On the dashboard, schedules can be added, changed, paused, resumed and removed, with the same confirmation and refusals as the command.
Out of scope: schedules that recreate channels

## S15 — Timeout, kick and slow mode
Status: todo
Delivers: Moderators can time out a member, end a timeout early, kick, and set a channel's slow mode, by command or dashboard.
Touches: store, discord, access, moderation, commands, web, app
Depends on: S11
Acceptance:
  - S15.1 `/timeout` for 10 minutes, `/untimeout` and `/kick` take effect on the test server, and each adds a record and a log entry with the reason.
  - S15.2 `/untimeout` on a member with no timeout says so and sends nothing.
  - S15.3 Acting on the owner, the bot, oneself, or someone ranked equal or higher is refused, and nothing is sent (invariant 28). A member ranked above the bot is refused with that reason.
  - S15.4 Each record is saved before the request goes out (invariant 31). If Discord refuses, it is marked failed and the reply gives the reason. If the program is killed in between, it is marked uncertain and is not sent again.
  - S15.5 A timeout over 28 days and a reason over 400 characters are refused.
  - S15.6 `/slowmode` 30 sets 30 seconds, and 0 turns it off. It needs Manage Channels in that channel. 21,601 seconds and an announcement channel are refused. The log gets an entry and no member gets a record.
  - S15.7 The dashboard offers the same four actions with the same refusals.
  - S15.8 With moderation off, all four are refused.
Out of scope: warnings, bans, looking up history

## S16 — Warnings and history
Status: todo
Delivers: Moderators can warn members, void a warning given by mistake, and look up everything recorded about a member.
Touches: moderation, commands, web
Depends on: S15
Acceptance:
  - S16.1 `/warn` adds a warning and replies with the member's number of active warnings.
  - S16.2 `/history` lists the member's warnings and actions, newest first, with reason, moderator and state. The dashboard shows the same.
  - S16.3 A voided warning stays in the history, marked with who voided it and when, and no longer counts (invariant 39).
  - S16.4 Someone with none of the Timeout, Kick, Ban or Manage Server permissions cannot see the history.
  - S16.5 A record's ID from server A used on server B gives "not found".
Out of scope: automatic punishments, warnings that expire

## S17 — Bans that can end by themselves
Status: todo
Delivers: Moderators can ban a member for good or for a set time, and the bot lifts only bans it placed.
Touches: store, discord, moderation, commands, web, app
Depends on: S16
Acceptance:
  - S17.1 On the test server, `/ban` for 1 minute bans the member, shows the end date in Discord's ban list, and lifts the ban within 2 minutes of its end.
  - S17.2 The end date is saved before the ban is sent (invariant 32). If the ban fails, no end date is left behind.
  - S17.3 A second `/ban` with a new duration changes the end date and sends nothing. One without a duration makes the ban permanent (invariants 33, 35).
  - S17.4 `/ban` on someone another person banned is refused, and that ban is unchanged.
  - S17.5 If a moderator lifts the bot's ban and bans again by hand, that ban is still there after the end date, and the log says so (invariant 34).
  - S17.6 A ban due while the bot was off is lifted at the next start. If Discord refuses, it is tried hourly and logged on the first failure and then daily.
  - S17.7 A permanent ban stays. Durations under 1 minute or over 5 years are refused.
Out of scope: a command to lift a ban early (Discord's own does it), deleting the banned member's messages

## S18 — Punishment after a number of warnings
Status: todo
Delivers: Admins choose what happens after a number of warnings, and nobody can hand out through it what they could not give directly.
Touches: settings, moderation, commands, web
Depends on: S17
Acceptance:
  - S18.1 With the rule "3 warnings: timeout for 1 hour", the third warning times the member out and records both, the second caused by the first. A fourth does it again. With no rule set, the default, nothing happens.
  - S18.2 Two warnings given at the same moment to a member with one cause exactly one punishment (invariant 36).
  - S18.3 With the rule "3 warnings: ban", a third warning by someone without Ban Members is saved, no ban is sent, and the log asks for someone who may ban (invariant 37).
  - S18.4 Someone who may ban can apply or dismiss it from `/history` or the dashboard and is recorded as the one who did. Someone who may not is refused.
  - S18.5 A member never has two waiting punishments (invariant 38). Voiding a warning so that two are left withdraws the waiting one.
  - S18.6 Setting a rule that bans needs both Manage Server and Ban Members.
Out of scope: several rules, warnings given by the bot itself

## S19 — Welcome, goodbye and automatic roles
Status: todo
Delivers: New members get a welcome and their roles, and leaving members a goodbye, each switched on separately.
Touches: discord, settings, roles, web, app
Depends on: S11
Acceptance:
  - S19.1 With "Hi {member}, welcome to {server}, you are number {count}" set, a joining member is greeted with all three filled in. Only that member can be notified (invariant 52).
  - S19.2 On the test server, a member who leaves, is kicked or is banned gets one goodbye with their name as plain text, and nobody is notified. Welcome and goodbye are both off until turned on.
  - S19.3 A name or text containing `@everyone` or a role mention notifies nobody.
  - S19.4 A joining member gets the chosen roles. In a server with rule screening, they get them once they pass it.
  - S19.5 A role ranked at or above the admin or the bot, or managed by an integration, cannot be chosen (invariant 29).
  - S19.6 The same join delivered twice gives one welcome.
  - S19.7 If a role can no longer be given, the member is still welcomed, and the log gets at most one entry an hour.
  - S19.8 Text over 1,500 characters and an 11th role are refused.
Out of scope: private messages, images, rule-acceptance steps of the bot's own

## S20 — Pick your own roles with buttons or a menu
Status: todo
Delivers: Admins post a message where members choose roles, by buttons or a menu, optionally limited to one.
Touches: store, discord, roles, clearing, commands, web, app
Depends on: S19
Acceptance:
  - S20.1 Pressing a button gives its role, and pressing it again takes it away. A menu leaves the member with exactly the chosen roles from that message.
  - S20.2 With one pick only, choosing Blue takes Red away. Two quick presses leave exactly one role.
  - S20.3 The admin needs Manage Server and Manage Roles, and can offer only roles below both their own and the bot's (invariant 29).
  - S20.4 Editing on the dashboard changes the posted message. Removing it there deletes the message.
  - S20.5 The preview of a clear says how many of these messages the channel holds.
  - S20.6 A 26th option and a 51st message are refused.
Out of scope: emoji reactions

## S21 — Pick your own roles with emoji reactions
Status: todo
Delivers: The same messages can use emoji reactions, and a message that was deleted can be posted again.
Touches: discord, roles, web, app
Depends on: S20
Acceptance:
  - S21.1 Adding the reaction gives the role and removing it takes the role away. With one pick only, a new reaction removes the member's earlier one and its role.
  - S21.2 A reaction that is not an option changes no role. A 21st option is refused.
  - S21.3 When the message is deleted by hand or by a clear, the dashboard shows it as missing, and "post again" restores it with the same options.
  - S21.4 Recreating its channel marks it missing and moves it to the new channel, where "post again" puts it (invariant 13).
Out of scope: changing the style of a message that is already posted

## S22 — XP for chatting, rank and leaderboard
Status: todo
Delivers: Members earn XP by chatting and can see their rank and the server's leaderboard.
Touches: store, discord, settings, levels, commands, web, app
Depends on: S11
Acceptance:
  - S22.1 With the defaults, two messages 30 seconds apart earn 20 XP in total, and two 61 seconds apart earn 40 (invariant 41). A bot or webhook earns none.
  - S22.2 The same message delivered twice earns XP once.
  - S22.3 A member with 100 XP is level 1, and one with 99 is level 0. With 255 XP they are level 2 (invariant 42).
  - S22.4 `/rank` gives level, rank and XP to the next level. `/leaderboard` and the dashboard list the same order, with ties in order of member ID.
  - S22.5 Messages in an excluded channel, and in its threads, earn nothing. Changed rates apply from the next message.
  - S22.6 XP is unchanged after a restart. With levels off, the default, nothing is earned and `/rank` says it is off.
Out of scope: voice time, rewards, rank images

## S23 — XP for voice time, and roles as rewards
Status: todo
Delivers: Time in voice channels earns XP, and members get chosen roles at chosen levels.
Touches: discord, settings, levels, web, app
Depends on: S22
Acceptance:
  - S23.1 Two members together in a voice channel for 10 minutes earn 50 XP each with the defaults. One member alone, or with only a bot, earns none.
  - S23.2 Excluded channels and the server's idle channel earn nothing. A voice rate of 0 turns it off.
  - S23.3 Reaching level 5 gives the role set for level 5. Passing two reward levels at once gives both roles. No role is taken away.
  - S23.4 A member who left and comes back gets their earned roles again.
  - S23.5 A reward role must rank below both the admin and the bot (invariant 29). A 51st reward is refused.
Out of scope: XP for the time the bot was offline

## S24 — Correct a member's XP
Status: todo
Delivers: Admins can add or take away a member's XP, with a reason, and it is logged.
Touches: access, levels, journal, commands, web
Depends on: S23
Acceptance:
  - S24.1 `/xp` with +500 on a member with 100 XP leaves 600, and with -1,000 leaves 0 (invariant 40). The log names the admin, the member, the change and the reason.
  - S24.2 If saving the log entry fails, the XP is unchanged (invariant 60).
  - S24.3 A correction that reaches a reward level gives the role. If the admin could not give that role directly, the correction is refused and the XP is unchanged (invariant 59).
  - S24.4 A correction below a reward level leaves the role in place, and the reply names it.
  - S24.5 XP earned by a message at the same moment is not lost.
  - S24.6 It needs Manage Server. Admins can correct their own XP but not that of someone ranked equal or higher. A bot, or someone not in the server, is refused.
  - S24.7 The dashboard offers the same with the same refusals.
Out of scope: resetting everyone at once, importing XP from another bot

## S25 — See which permissions are missing
Status: todo
Delivers: A dashboard page tells admins what the bot cannot do in their server, and where.
Touches: access, servers, web
Depends on: S14, S18, S21, S23
Acceptance:
  - S25.1 After Manage Messages is taken from the bot in one channel, the page names clearing, that permission and that channel. After it is given back, the entry is gone.
  - S25.2 Without Ban Members, the page names banning for the whole server.
  - S25.3 A welcome, goodbye or log channel the bot cannot post in is listed under its feature.
  - S25.4 An automatic, self-chosen or reward role that has moved above the bot is listed.
  - S25.5 A feature that is off is not listed.
  - S25.6 Channels the reader cannot see are given only as a number (invariant 62).
  - S25.7 With nothing missing, the page says so. Without Manage Server, it is refused.
Out of scope: changing permissions from the dashboard

## S26 — Members delete their own data
Status: todo
Delivers: Anyone can delete everything the bot holds about them, in one server by command or everywhere from the dashboard.
Touches: store, journal, clearing, schedules, moderation, levels, identity, servers, commands, web
Depends on: S14, S18, S24
Acceptance:
  - S26.1 After `/my-data delete` and its confirmation, the member's ID is in no table for that server, except in a pending unban and in clears that have not ended (invariant 46).
  - S26.2 Someone who left, was banned, or whose server removed the bot can sign in to the dashboard, see what is held and delete it for every server.
  - S26.3 During a clear limited to that member's messages, no one else's message is deleted. The ID is gone once the clear ends (invariant 20).
  - S26.4 A temporary ban still ends on time and carries no reason.
  - S26.5 A warning being given at that moment leaves no record after the deletion.
  - S26.6 The server's log says that a member deleted their data, and not who.
  - S26.7 One person's request never changes another's XP or warnings.
Out of scope: deleting posts in Discord, exporting data

## S27 — Health figures for the operator
Status: todo
Delivers: Whoever runs a copy can watch how it is doing, without exposing anything about the servers in it.
Touches: discord, clearing, schedules, app, the Compose file
Depends on: S14
Acceptance:
  - S27.1 With `METRICS_PORT` set, `GET /metrics` on that port gives reconnects, fresh starts, rate-limit waits, refused requests, waiting requests per kind, running and waiting clears, messages deleted, the longest time without progress, and late schedules.
  - S27.2 After one forced reconnect the reconnect figure is one higher. A schedule 10 minutes overdue counts as late.
  - S27.3 Without `METRICS_PORT`, no second port is opened. The supplied Compose file does not publish one.
  - S27.4 Neither `/metrics` nor `/healthz` contains a server's, channel's or person's name or ID (invariant 61).
Out of scope: alerts, stored history, a page in the dashboard

## S28 — A package anyone can install
Status: todo
Delivers: Each release is one image for ordinary and ARM servers, with instructions and a list of its parts and their licences.
Touches: app, the container image, the Compose file, the release build, the documentation
Depends on: S3, S25, S26, S27
Acceptance:
  - S28.1 The release build makes an image for amd64 and arm64, tagged with its version. Each starts and passes `check`.
  - S28.2 The image holds a list of every package in it with its version and licence. The build fails when a package without a licence, or with one that does not fit AGPL-3.0, is added.
  - S28.3 Building from a fresh copy of the source works with no private package or sign-in.
  - S28.4 On a clean machine with only Docker, following only the published instructions leads to a working `/clear` and dashboard sign-in.
  - S28.5 With only the permissions the invite link asks for, every feature works on the test server.
  - S28.6 A database from the S11 build, with settings and clears in it, opens after the upgrade with everything still there. Restoring the pre-upgrade copy lets the older version start again.
  - S28.7 The instructions cover setup, permissions, every command, backup and restore, upgrading and going back, a secure proxy, never running two copies with one token, and what a restore brings back.
Out of scope: publishing the image or the source, which waits for the owner's word

## S29 — The full run, and the first release
Status: todo
Delivers: Every feature is proven together on the test server, and the first version is published for self-hosters.
Touches: the documentation, the release build, and any module where the run finds a fault
Depends on: S12, S28
Acceptance:
  - S29.1 A written checklist with at least one step for each line of the brief's definition of done, except the public bot's launch, passes on the test server with the release image. Its results are kept with the release.
  - S29.2 A clear of 5,000 messages, half of them older than 14 days, finishes across one restart and one lost connection.
  - S29.3 The bot runs for 24 hours with 100 simulated servers, with a clear in 10 of them at a time, and every command is answered within 3 seconds.
  - S29.4 A search of the release image, the logs of the run and the source history finds no token, secret or message text.
  - S29.5 After the owner says to publish, the source is public under AGPL-3.0, and someone not signed in can download the image and the Compose file.
Out of scope: any later release, the public bot

## S30 — Launch the public bot
Status: todo
Delivers: Anyone can add the bot to their server from a link.
Touches: the public server's setup, web, the documentation
Depends on: S29
Acceptance:
  - S30.1 The owner has read Discord's developer policy, and each thing it asks for is either met or written down as a change to the data rules and made.
  - S30.2 The dashboard answers on the chosen subdomain of SubZeroDev.com over a secure connection, and links to a privacy policy and terms of service.
  - S30.3 Someone outside the project adds the bot from the public link, clears a channel and signs in to the dashboard.
  - S30.4 A backup from the public server is restored on another machine and opens. It is not connected to Discord while the public bot runs.
Out of scope: Discord's verification, more than 100 servers
