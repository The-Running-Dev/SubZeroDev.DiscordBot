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

5. Add the bot to your server, with your application's ID in this address:
   `https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&scope=bot+applications.commands&permissions=76800`

Then use `/clear` in a text channel. `/clears` shows how far a clear is and can stop it. A clear that was cut off by a stop
goes on at the next start.

**If something is wrong,** `docker compose logs bot` names the setting and the fix. `http://localhost:8080/healthz` says whether
the bot is connected and can save. After a refused token or a switch that is off, the bot does not try again by itself: fix it,
then run `docker compose up -d --force-recreate`.

A secret can also come from a file: set `DISCORD_TOKEN_FILE` or `DISCORD_CLIENT_SECRET_FILE` to its path instead.

**Run one copy only.** A second copy on the same data does not start. Two copies with the same token but separate data cannot
be noticed, and both would answer every command.

## Backing up

```sh
docker compose run --rm bot backup /data/backup.sqlite
docker compose cp bot:/data/backup.sqlite ./backup.sqlite
docker compose exec bot rm /data/backup.sqlite
```

This works while the bot runs. Do not copy `bot.sqlite` itself: while the bot runs, part of the data is in other files, and
the copy can be broken.

Before an upgrade changes the database, the bot saves a copy of it as `bot.v….sqlite` in the data folder and keeps the newest
one for 30 days.

To go back to a backup or to such a copy, stop the bot, put the file in the place of `bot.sqlite`, and start again. Everything
saved after that copy is lost.

```sh
docker compose stop
docker compose cp ./backup.sqlite bot:/data/restore.sqlite
docker compose run --rm --entrypoint sh bot -c "cd /data && cp restore.sqlite new.sqlite && rm -f bot.sqlite-wal bot.sqlite-shm restore.sqlite && mv new.sqlite bot.sqlite"
docker compose start
```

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
