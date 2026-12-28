# SubZeroDev.DiscordBot

A free, open-source Discord bot. Its main job is emptying a channel, however old the messages are.
It also does moderation, welcome and goodbye messages, roles and levels, and has a web dashboard.

**Status: being built.** The repository's releases page shows what has been published.

It runs as one container with one database file, on your own machine or server. It never asks Discord for access to
message text.

## Running it

You need Docker with Compose, and nothing else: no Node.js, no account besides Discord's, no private package. It runs on
ordinary (amd64) and ARM (arm64) machines. `/clear` deletes for good, so try it first on a server that holds nothing you
want to keep.

1. Get the source: on the project's GitHub page press **Code**, then **Download ZIP**, and unpack it (or `git clone` it).
   Open a terminal in that folder.
2. In the [Discord developer portal](https://discord.com/developers/applications), create an application.
3. On its **Bot** page, switch on **Server Members Intent**. Without it Discord refuses the bot.
4. Copy `.env.example` to `.env` and fill in the token, the client secret and the web address. The file says where each one is.
   To try it on your own machine, the address is `http://localhost:8080`.
5. Check the settings, then start the bot:

   ```sh
   docker compose run --rm bot check
   docker compose up -d --build
   ```

6. On the application's **OAuth2** page, add your web address with `/auth/callback` behind it as a redirect, for example
   `http://localhost:8080/auth/callback`. The dashboard's sign-in needs it.
7. Open the web address, sign in with Discord, and press **Invite the bot to a server**.
8. In the server, move the bot's role above the roles it should give out or moderate.

### From a published release

A release saves you the source: download `compose.yaml` and `env.example` from the newest one's page into an empty folder
(if the releases page lists none, nothing is published yet), save the second as `.env`, and do steps 2 to 8 above, with `docker compose up -d` in
step 5. The image is `ghcr.io/the-running-dev/subzerodev-discordbot`, for amd64 and arm64.

The newest version is used unless `.env` names one, such as `BOT_IMAGE=ghcr.io/the-running-dev/subzerodev-discordbot:1.0.0`.
To upgrade, make a backup and run `docker compose pull`, then `docker compose up -d`. Where this page says to put an older
source back and to end with `--build`, set `BOT_IMAGE` to the older version instead, and leave `--build` out.

### Using it

Then use `/clear` in a text or announcement channel, or in the chat of a voice channel, or name another one with `channel`. It
deletes the threads too, if you have Manage Threads. The confirmation says roughly how many messages there are. To delete only
some of them, which leaves all threads alone:

| Option | Deletes only |
| --- | --- |
| `last` | the newest N that match the other options |
| `user` | messages from one person or bot |
| `from` | messages from bots (with apps and webhooks), or from people |
| `before`, `after` | messages sent before or after a moment, such as `2026-12-31` or `2026-12-31 18:00`, in UTC; a date alone means 00:00 |

With `keep-pinned`, pinned messages stay.

To clear several channels at once, name a category with `channel`, or mention channels and categories in `channels`. The
confirmation lists what will be cleared, and what will not with the reason; a channel added to a category later is left alone. One
clear takes up to 100 channels, a server can have 10 unfinished clears, and 3 channels of a server are cleared at a time. A channel
that has not been started an hour after you confirmed is left alone, and the report says so.

**To empty a channel at once, however full it is,** use `method: recreate`. The bot makes a new channel with the same name, place,
settings and permissions, and then deletes the old one with everything in it. The new channel has a new ID: links to the old one,
its webhooks, its invites and its pinned messages are gone, and other bots may have to be told about it. You and the bot need Manage
Channels, and Connect for a voice channel. If someone changes the old channel meanwhile, the new one is made again with the change.
A channel with a permission rule that the bot may not set, because it lacks that permission itself, cannot be recreated;
neither can the rules or updates channel of a Community server. If anything goes wrong before the old channel is deleted, it stays as it was.

With `skip-confirmation`, the clear starts at once: nothing is counted, and nobody is asked.

To clear a forum, name it with `channel`, from anywhere in the server; it needs Manage Threads. A forum is cleared by whole posts:
the options above are then about who started a post and when, and its replies go with it. A post with a reply newer than the
clear stays, with only what is newer.

`/clears` shows how far a clear is and can stop it, until an old channel is being deleted. A clear that was cut off by a stop
goes on at the next start.

**To clear again and again,** use `/schedule add`. Name channels as for `/clear`, or a category, which also covers channels
added to it later, private ones included; the log names each one the first time a run reaches it. Give either `every-hours`, or `weekdays` (such as `mon thu`, or `daily`) with a `time`, in the time zone set for the server, which
is UTC until changed. `older-than-days` deletes only what is older than that; without it, everything goes. The bot shows what it
will do and saves nothing until you confirm; after that no run asks again. Setting up, changing and removing need Manage Server
as well as the rights a clear needs. `/schedule list` shows each schedule with its next run; `pause`, `resume` and `remove` are
next to it. Turning clearing off holds every schedule until it is turned on again, and removing the bot holds them until
someone resumes them. Runs missed while the bot was stopped are made
up once. A server can have 25 schedules.

**Moderation:** `/timeout` (such as `10m`, `2h` or `7d`, at most 28 days), `/untimeout`, `/kick` and `/slowmode`. You need
Timeout Members, Kick Members or, for slow mode, Manage Channels in that channel, and so does the bot. Nobody can act on the
server owner, the bot, themselves, or someone ranked equal to or above them. Actions on members are recorded with their reason
and written to the log. The dashboard offers the same four. `/feature` turns moderation off and on.

## Commands

Discord shows a command to those who have the rights for it; a server's admins can change that in the server's own settings.

| Command | What it does | Who |
| --- | --- | --- |
| `/clear` | Deletes the messages of channels, as above | Manage Messages there |
| `/clears` | Shows running and past clears, and stops one | Manage Messages |
| `/schedule add`, `list`, `pause`, `resume`, `remove` | Repeating clears | Manage Server, and what a clear needs |
| `/warn` | Warns a member and keeps it in their history | Timeout Members |
| `/history` | Warnings and actions; voids a warning given by mistake | Anyone who may moderate, or Manage Server |
| `/timeout`, `/untimeout` | Stops a member writing and speaking for a while, or ends that | Timeout Members |
| `/kick` | Removes a member, who can join again | Kick Members |
| `/ban` | Bans, for good or for a time such as `30m` or `7d` | Ban Members |
| `/slowmode` | How often each member can write in a channel | Manage Channels there |
| `/rank` | Your level and XP, or another member's | Everyone |
| `/leaderboard` | Who has the most XP | Everyone |
| `/xp` | Adds to or takes from a member's XP | Manage Server |
| `/feature` | Turns a feature on or off | Manage Server |
| `/settings` | Opens the server's settings on the dashboard | Manage Server |
| `/my-data`, `/my-data delete` | What the bot holds about you, and removing it | Everyone, about themselves |
| `/about` | The version, the licence and where the source is | Everyone |

Clearing and moderation are on from the start. Welcome, goodbye, automatic roles, self roles and levels are off until you turn
them on. Their settings are on the dashboard: the texts and channels, which roles members get or can pick with buttons, menus
or reactions, what XP messages and voice time give and which levels give a role, and what happens after a number of warnings.

## Permissions

The invite link asks for these and no more. Without one, the features that need it say so, and the dashboard lists where.

| Permission | Used for |
| --- | --- |
| View Channels, Read Message History, Manage Messages | Clearing |
| Manage Threads | Deleting threads and forum posts |
| Manage Channels, Connect | Recreating a channel, slow mode, the chat of voice channels |
| Send Messages, Attach Files | Progress, the log, welcome texts and the posts members pick roles from |
| Manage Roles | Automatic roles, self roles and level rewards |
| Add Reactions | Self roles by reaction |
| Timeout Members, Kick Members, Ban Members | Moderation |

It does not ask for Administrator. A bot invited by an earlier build can lack some of these: add them to its role, or invite
it again from the dashboard.

## The dashboard

At the web address, people sign in with Discord and see the servers that they and the bot are both in, with the channels they
can see there, the roles, and what they may do. Admins can change settings there and read what the bot has done. A sign-in
lasts 7 days; a server you join later appears after signing in again.

Channels can be cleared there too, with what `/clear` offers and under the same rights: choose the channels, or a category,
and press Clear. The bot shows what it is about to do and waits for a yes. **Holding Shift while pressing Clear starts at once,
without asking.** The count rises on the page while it works, and Cancel stops it.

**Missing permissions** are listed there for those with Manage Server: what the features that are on cannot do, where, and
which roles rank above the bot. A bot invited before this list existed may need Attach Files and Send Messages added to its
role.

Repeating clears can be added, changed, paused, resumed and removed there as well, with the same rights and refusals as
`/schedule`. Saving always asks first.

### Reaching it from elsewhere

The dashboard is served without encryption and `compose.yaml` opens it to this machine only. To reach it from elsewhere, put a
proxy with https in front of it, set `PUBLIC_URL` to the `https://` address people use, and add that address with
`/auth/callback` as a redirect. For example, with [Caddy](https://caddyserver.com) on the same machine, this gets and renews
the certificate by itself:

```
bot.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

If `PUBLIC_URL` has a path, the proxy has to take the path off before passing a request on. Do not open port 8080 itself to
the internet.

**If something is wrong,** `docker compose logs bot` names the setting and the fix. `http://localhost:8080/healthz` says whether
the bot is connected and can save. After a refused token or a switch that is off, the bot does not try again by itself: fix it,
then run `docker compose up -d --force-recreate`.

A secret can also come from a file: leave `DISCORD_TOKEN` empty in `.env`, and set `DISCORD_TOKEN_FILE` to the file's path inside
the container. With Compose, put this in `compose.override.yaml`. The same works for `DISCORD_CLIENT_SECRET`.

```yaml
services:
  bot:
    environment:
      DISCORD_TOKEN_FILE: /run/secrets/discord_token
    secrets: [discord_token]
secrets:
  discord_token:
    file: ../discord_token.txt # on Linux, user 1000 must be able to read it
```

**Run one copy only.** A second copy on the same data does not start. Two copies with the same token but separate data cannot
be noticed, and both would answer every command.

## Upgrading

Make a backup first, as below. Then get the newer source: `git pull`, or download the ZIP again and unpack it over the folder,
which leaves your `.env` as it is. Then build and start it; without `--build` the old version keeps running.

```sh
docker compose up -d --build
```

**Going back:** a newer version may change the database, and an older one refuses a database that a newer one changed. To go
back, put the older source back and restore the copy made before the upgrade (below), ending with `docker compose up -d --build`.
Without `--build` the newer version starts again and changes the restored database once more.

## Backing up

```sh
docker compose run --rm bot backup /data/backup.sqlite
docker compose cp bot:/data/backup.sqlite ./backup.sqlite
docker compose run --rm --entrypoint rm bot /data/backup.sqlite
```

This works while the bot runs. Do not copy `bot.sqlite` itself: while the bot runs, part of the data is in other files, and
the copy can be broken.

Before an upgrade changes the database, the bot saves a copy of it as `bot.v….sqlite` in the data folder and keeps the newest
one for 30 days.

To go back to a backup, put it in the place of `bot.sqlite`. What was saved after the backup is then no longer used. The
database it replaces is kept in the folder `replaced` until the next time you do this. **If you are also going back to an older
version,** put its source back first, and make the last line `docker compose up -d --build`.

```sh
docker compose stop
docker compose create
docker compose cp ./backup.sqlite bot:/data/restore.sqlite
docker compose run --rm --entrypoint sh bot -c "cd /data && cp restore.sqlite new.sqlite && rm -rf replaced && mkdir replaced && if [ -e bot.sqlite ]; then mv bot.sqlite* replaced/; fi && mv new.sqlite bot.sqlite && rm restore.sqlite"
docker compose up -d
```

A copy from before an upgrade is already in the data folder: `docker compose run --rm --entrypoint ls bot /data` shows its name.
Leave out the `docker compose cp` line and write that name in both places where the line after it has `restore.sqlite`. Such a
copy needs the version of the bot from before the upgrade, so put that source back first and end with
`docker compose up -d --build`.

**What a restore brings back:** everything as it was when the copy was made, and nothing newer. So settings changed since are
lost, XP, warnings and history since are gone, and **data that someone removed since (with `/my-data delete`, or by removing
the bot) is there again**: remove it again. A clear that was running when the copy was made goes on at the next start and
deletes, and schedules in the copy run again. Stop such clears with `/clears`, or do not restore a copy made during one.
**A ban that had an end date in the copy is lifted at that date, at once if it has passed, even if the ban was since made longer
or permanent:** ban those members again after the restore. A restore never brings back messages that were deleted in Discord.

## Working on it

Needs Node.js 24.12 or newer.

```sh
npm ci
npm run check
```

`npm run check:image` builds the container image and needs Docker. `npm run build:release` builds it for amd64 and arm64,
tagged with the version, and has each run `check`; it publishes nothing, and on an amd64 machine needs Docker's emulation of
arm64 (Docker Desktop has it). Each image lists every package in it, with version and licence, in `/app/parts.txt`, and the
build stops at one without a licence or with one that does not fit AGPL-3.0:

```sh
docker compose run --rm --entrypoint cat bot /app/parts.txt
```

To run without a container, set `DATA_DIR` to a folder outside
any synced folder and start with `node --env-file=path/to/settings.env src/app/main.ts`.

The plan is in [design/](design/): the [brief](design/00-brief.md), the [design](design/10-design.md), the
[contract](design/20-contract.md) and the [slices](design/30-slices.md) it is built in.

## Licence

[AGPL-3.0](LICENSE). If you run a changed copy for other people, you must offer them its source.
