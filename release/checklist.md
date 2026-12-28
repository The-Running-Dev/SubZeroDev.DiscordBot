# Release checklist

One or more steps for every line of the definition of done in [the brief](../design/00-brief.md), except the launch of the
public bot. Write `pass` or `fail` in the last column, with the date. A release is refused until every step before
publishing says `pass`. Write no server, channel or member names or IDs here: this file is public.

`release/run-checklist.ps1` prepares most steps, watches Discord and writes their results: `Get-Help ./release/run-checklist.ps1 -Full`.

## Before publishing

Build the release image and run it on a server kept only for testing, with a second account as an ordinary member.
Start with an empty data volume: a clear left unfinished in old data goes on, and deletes.

```sh
npm ci
npm run build:release
export COMPOSE_FILE=compose.release.yaml BOT_IMAGE=subzerodev-discordbot:1.0.0-amd64
docker compose up -d
```

Use `arm64` in place of `amd64` on an ARM machine, and for a later release its version in place of `1.0.0`. In PowerShell, set the two with
`$env:COMPOSE_FILE = 'compose.release.yaml'` and `$env:BOT_IMAGE = 'subzerodev-discordbot:1.0.0-amd64'` instead of the
`export` line. Do every step below in that same shell: elsewhere `docker compose` runs the image built from source.

## Clearing

### 1

> One command empties a whole channel, including messages older than 14 days.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 1.1 | Run `/clear` in a channel with messages both older and newer than 14 days, and press Confirm | The channel is empty; the report says it is clean |  |

### 2

> Two methods are offered. The default deletes messages in place, so the channel stays the same. A separate, clearly warned option recreates the channel for a near-instant wipe.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 2.1 | Note the ID of a channel, then clear it with `/clear` | Same channel, same ID, emptied |  |
| 2.2 | `/clear method: recreate` on a channel with its own permissions | A clear warning first; after Confirm, a new channel with the same name, place and permissions; the old one is gone |  |

### 3

> Filters clear only some messages: the last N, one user's, or older/newer than a date. A filter can also clear only messages from bots, or only messages from people.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 3.1 | `/clear last: 3` | Only the newest 3 go |  |
| 3.2 | `/clear user:` naming one of two people who wrote | Only theirs go |  |
| 3.3 | `/clear before:` a date, then `after:` a date | Only messages on that side of the date go |  |
| 3.4 | `/clear from:` bots, then from people, in a channel with both | Only that kind goes |  |

### 4

> Scheduled clearing empties chosen channels on a repeating schedule, or removes messages past a set age. A schedule on a category also clears channels added to it later, and warns about this when it is set up.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 4.1 | `/schedule add channel: every-hours: 1 older-than-days: 1` and confirm; wait for the run | Messages older than a day go, newer ones stay |  |
| 4.2 | `/schedule add` with `weekdays` and `time` a few minutes ahead | It runs at that time |  |
| 4.3 | Schedule a category, then add a channel to it with a message in it | The setup warned about new channels; the next run clears the new one and the log names it |  |

### 5

> One command clears a list of channels or a whole category.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 5.1 | `/clear channels:` mentioning two channels | Both listed, then both emptied |  |
| 5.2 | `/clear channel:` naming a category | All its channels listed, then emptied |  |

### 6

> Clearing works on text, announcement and forum channels, and on voice-channel chat. Clearing a forum deletes every post. Threads inside a cleared channel are deleted too. A thread or post with replies newer than the clear, or with pins that are being kept, stays, and only its old messages are deleted.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 6.1 | Clear a text channel with a thread, an announcement channel, a forum and a voice channel's chat | All are emptied; the thread and every post are deleted |  |
| 6.2 | Pin a message in a thread, then clear its channel with `keep-pinned` | The thread stays with the pin only |  |
| 6.3 | Reply in a forum post while a long clear of the forum runs, before it reaches that post | The post stays, with only the newer reply |  |

### 7

> A clear works on a channel of any size. Large ones run in the background with progress, and the bot points out that recreating the channel is faster.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 7.1 | Clear a channel with several thousand messages, at least 100 of them older than 14 days; watch `/clears` | Progress rises, recreating is pointed out as faster, and it finishes |  |

### 8

> A full wipe deletes pinned messages, with a "keep pinned" choice on the command. Recreating the channel always loses them.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 8.1 | Clear a channel with a pinned message | The pinned message goes |  |
| 8.2 | Clear another with `keep-pinned` | The pinned message stays |  |
| 8.3 | Recreate a channel with a pinned message | It is lost, as the warning said |  |

### 9

> Every clear started by hand first shows the channels, the method, a rough count of the messages to be deleted and a Confirm button. In a large channel the count may read "at least" a number. The confirmation can be skipped by holding Shift on the dashboard, or with an optional "skip confirmation" choice on the Discord command, off by default. This applies to every kind of clear.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 9.1 | Start a clear by command and from the dashboard, and press no Confirm yet | Both show channels, method, rough count and Confirm, and nothing is deleted |  |
| 9.2 | `/clear skip-confirmation: True` | It starts at once |  |
| 9.3 | On the dashboard hold Shift and press Clear | It starts at once |  |

### 10

> A schedule is confirmed once, when it is set up. If the bot was offline when clears were due, it runs one late clear on return, however many were missed, then goes back to the schedule.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 10.1 | Set up a schedule with `every-hours: 1`, stop the bot for 3 hours, start it | No question is asked; exactly one late run, then the usual times |  |

### 11

> In a clear started by hand, channels that have not started within an hour are cancelled and I am told. Ones that have started always finish.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 11.1 | Clear four channels that hold many messages, stop the bot at once, start it after 61 minutes | The three started ones finish; the fourth is cancelled and the report says so |  |

## Moderation

### 12

> Warn, timeout, kick and ban commands. Bans can be permanent or end by themselves after a set time.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 12.1 | As a moderator, `/warn`, `/timeout`, `/kick` a second account (invite it back) | Each happens and is in `/history` |  |
| 12.2 | `/ban duration: 2m`, then `/ban` with no duration | The first is lifted by itself after 2 minutes; the second stays |  |

### 13

> A timeout can be removed early.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 13.1 | `/untimeout` a member who is timed out | They can write again |  |

### 14

> Moderators can set a channel's slow mode.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 14.1 | `/slowmode seconds: 30` | An ordinary member has to wait between messages |  |

### 15

> Members can be punished automatically after a number of warnings, for example a timeout after three. Moderators still give the warnings; the bot does not judge messages in this release (see Non-goals). If the moderator could not give that punishment themselves, the warning counts and the log channel asks someone who can.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 15.1 | On the dashboard set a timeout after 3 warnings; warn a member who has no standing warnings 3 times (void earlier ones with `/history`) | The third warning times them out |  |
| 15.2 | Do the same, again with a member who has no standing warnings, as a moderator who may not give that punishment | The warning counts, and the log channel asks someone who can |  |

### 16

> The bot's own actions, including clears, are posted to a log channel.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 16.1 | Set a log channel; clear a channel and warn a member | Both are posted there |  |

### 17

> Warnings and actions are also stored per member, so past ones can be looked up on the dashboard.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 17.1 | Open the member on the dashboard | The earlier warnings and actions are listed |  |

## Welcome and roles

### 18

> Welcome messages: text posted in a channel, which can include the member's name, the server name and the member count.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 18.1 | Turn welcome on with a text using name, server name and member count; join with a second account | The text is posted with all three filled in |  |

### 19

> Optional goodbye messages when a member leaves.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 19.1 | Turn goodbye on; the second account leaves | The goodbye text is posted |  |
| 19.2 | Turn it off; join and leave again | No goodbye |  |

### 20

> Automatic roles for new members.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 20.1 | Set an automatic role; join | The new member gets it |  |

### 21

> Self-assigned roles, by buttons or a menu, or by emoji reactions. Admins choose the style for each message. A group of roles can be limited to one pick.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 21.1 | Make one message with buttons, one with a menu and one with reactions; pick and unpick on each | The role is given and taken away |  |
| 21.2 | Limit a group to one pick, then pick two | Only the last one is kept |  |

## Levels

### 22

> XP for chatting, with rank and leaderboard commands in Discord.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 22.1 | Chat for a few minutes, then `/rank` and `/leaderboard` | XP rose and the member is listed |  |

### 23

> Members get chosen roles when they reach chosen levels.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 23.1 | Set a role for level 1 and reach it | The role is given |  |

### 24

> Admins can change XP rates, exclude channels and count voice time.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 24.1 | Raise the XP rate, exclude a channel, turn voice time on | More XP per message, none in the excluded channel, XP for time in voice with another person |  |

### 25

> Admins can correct a member's XP. Every correction is logged.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 25.1 | `/xp member: change: 100 reason: test` | The XP changes and the correction is in the log |  |

## Control

### 26

> Admins can control the bot with slash commands in Discord.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 26.1 | Run `/about`, `/feature`, `/settings` | Each answers; a feature turned off stops working until turned on |  |

### 27

> Admins sign in to a web dashboard with Discord. There they can change every feature's settings and clearing schedules, view the moderation log, warnings and leaderboard, start and cancel clears, and take moderation actions.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 27.1 | Sign in on the dashboard; change a setting, read the log, warnings and leaderboard | All work and the change applies |  |
| 27.2 | Start a clear there and cancel it; time out a member from there | Both work |  |

### 28

> A dashboard page shows which permissions the bot is missing, and where.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 28.1 | Deny the bot Manage Messages in one channel and open the page | It names the permission and the channel |  |

### 29

> Access follows each person's Discord permissions, in commands and on the dashboard: people who can kick can kick, people who can manage messages can clear, and people who can manage the server can change settings.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 29.1 | With a member without rights, try `/clear`, `/kick` and the dashboard settings | All refused |  |
| 29.2 | Give them Manage Messages only | They can clear and nothing more |  |

## Data

### 30

> The bot stores server settings, warnings, moderation actions and XP, but no message text.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 30.1 | Post a sentence you will recognise, warn that member, make a backup, and run `node tools/find-secrets.ts --text "that sentence" backup.sqlite` | Nothing found |  |

### 31

> The public bot keeps a server's data while it is in that server and deletes it 30 days after it is removed. Clear records and log entries are deleted after 90 days; warnings and actions are not.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 31.1 | Remove the bot and invite it back the same day | Settings, warnings and XP are still there |  |
| 31.2 | The 30 and 90 day limits cannot be waited for: check that `npm test` passed on this version | It passed |  |

### 32

> Members can delete everything about them at once: XP, warnings and past punishments, and their ID in other records. They can do this with a command, or on the dashboard even after leaving the server.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 32.1 | `/my-data`, then `/my-data delete` with a second account | What is held is shown, then gone |  |
| 32.2 | Leave the server with that account and delete from the dashboard | It works without being in the server |  |

## Distribution

### 33

> Someone else can run their own copy from the published package and instructions, which include a public Docker Compose file. This is tested on a clean machine that has none of my accounts or private packages.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 33.1 | On a machine with none of your accounts, follow the README from the source | `/clear` and the dashboard sign-in work |  |

### 34

> Each release comes with a list of everything it is built from and the licence of each part.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 34.1 | `docker compose run --rm --entrypoint cat bot /app/parts.txt` | Every part has a version and a licence |  |

### 35

> Whoever runs a copy can see its health: reconnects, Discord's rate limits, how clears are going and schedules that are running late.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 35.1 | First save the log, which recreating the container discards: `docker compose logs bot > bot-1.log`. Open `/healthz`; set `METRICS_PORT`, publish it to this machine and open `/metrics` | Both answer |  |
| 35.2 | Set a schedule due in a minute, then take this machine off the internet for 8 minutes and read `/metrics` meanwhile. Reconnect, clear a large channel and read `/metrics` again | During the cut a schedule is late; afterwards the figures show the reconnect, rate limits and the clear |  |

### 36

> Before release, everything is run from start to finish on a Discord server kept only for testing.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 36.1 | Do every step above on the server kept for testing, with the release image | All pass |  |

### 37

> The source is public under AGPL-3.0. The bot is completely free, with no paid tier or locked features, on the public bot too.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 37.1 | Open the repository signed out; look at LICENSE and the pages of the bot | Public, AGPL-3.0, nothing paid or locked |  |

### 38

> The first release is in English only.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 38.1 | Look over the replies and pages met in the steps above | All in English |  |

## Secrets

### 39

Search the history, the image and the log of this run. `--env` also looks for your own token and client secret, and prints neither.

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 39.1 | `docker compose logs bot > bot-2.log`, then `node tools/find-secrets.ts --env .env --text "that sentence" --history --image subzerodev-discordbot:1.0.0-amd64 bot-1.log bot-2.log`, with the sentence of 30.1, and `node tools/find-secrets.ts --env .env --image subzerodev-discordbot:1.0.0-arm64` | Both end without `FOUND` |  |

## After publishing

Write each result into this file, merge it, and push the tag `v1.0.0` on that commit. That publishes. (A later release
needs its `version` set in `package.json` first: `npm version <version> --no-git-tag-version`.) GitHub makes a new image package private: change its visibility to public in the package's settings.

### 40

| Step | Do | Expect | Result |
| --- | --- | --- | --- |
| 40.1 | Signed out of GitHub, open the release and download `compose.yaml` and `env.example` | Both download |  |
| 40.2 | On a machine that has none of your accounts, follow "From a published release" in the README | The image downloads; `/clear` and the dashboard sign-in work |  |
