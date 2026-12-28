# SubZeroDev.DiscordBot

A free, open-source Discord bot. Its main job is emptying a channel, however old the messages are.
Moderation, welcome messages, roles and levels are planned for the same first release, with a web dashboard.

**Status: being built. There is no release yet.**

It runs as one container with one database file, on your own machine or server. It never asks Discord for access to
message text.

## Running it

You need Docker with Compose. `/clear` deletes for good, so try it first on a server that holds nothing you want to keep.

1. In the [Discord developer portal](https://discord.com/developers/applications), create an application.
2. On its **Bot** page, switch on **Server Members Intent**. Without it Discord refuses the bot.
3. Copy `.env.example` to `.env` and fill in the token, the client secret and the web address. The file says where each one is.
4. Check the settings, then start the bot:

   ```sh
   docker compose run --rm bot check
   docker compose up -d --build
   ```

5. On the application's **OAuth2** page, add your web address with `/auth/callback` behind it as a redirect, for example
   `http://localhost:8080/auth/callback`. The dashboard's sign-in needs it.
6. Open the web address, sign in with Discord, and press **Invite the bot to a server**.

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

A bot that was invited before these commands existed needs Timeout Members and Kick Members added to its role, or a new invite
from the dashboard.

A bot invited before members could pick roles with reactions needs Add Reactions added to its role. Where members
may pick only one role with reactions, the bot also needs Manage Messages in that channel, to take their earlier reaction off.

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

To reach it from elsewhere, put a proxy with https in front of it and set `PUBLIC_URL` to the address people use. If that
address has a path, the proxy has to take the path off before passing a request on.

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

Make a backup first, as below. Without `--build` the old version keeps running.

```sh
git pull
docker compose up -d --build
```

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
database it replaces is kept in the folder `replaced` until the next time you do this.

```sh
docker compose stop
docker compose create
docker compose cp ./backup.sqlite bot:/data/restore.sqlite
docker compose run --rm --entrypoint sh bot -c "cd /data && cp restore.sqlite new.sqlite && rm -rf replaced && mkdir replaced && if [ -e bot.sqlite ]; then mv bot.sqlite* replaced/; fi && mv new.sqlite bot.sqlite && rm restore.sqlite"
docker compose up -d
```

A copy from before an upgrade is already in the data folder: `docker compose run --rm --entrypoint ls bot /data` shows its name.
Leave out the `docker compose cp` line and write that name in both places where the line after it has `restore.sqlite`. Such a
copy needs the version of the bot from before the upgrade, so check that version out first and end with
`docker compose up -d --build`.

## Working on it

Needs Node.js 24.12 or newer.

```sh
npm ci
npm run check
```

`npm run check:image` builds the container image and needs Docker. To run without a container, set `DATA_DIR` to a folder outside
any synced folder and start with `node --env-file=path/to/settings.env src/app/main.ts`.

The plan is in [design/](design/): the [brief](design/00-brief.md), the [design](design/10-design.md), the
[contract](design/20-contract.md) and the [slices](design/30-slices.md) it is built in.

## Licence

[AGPL-3.0](LICENSE). If you run a changed copy for other people, you must offer them its source.
