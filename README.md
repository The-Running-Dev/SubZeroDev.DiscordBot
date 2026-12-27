# SubZeroDev.DiscordBot

A free, open-source Discord bot. Its main job is emptying a channel, however old the messages are.
Moderation, welcome messages, roles and levels are planned for the same first release, with a web dashboard.

**Status: being built. There is no release yet.**

It runs as one container with one database file, on your own machine or server. It never asks Discord for access to
message text.

## Working on it

Needs Node.js 24.12 or newer.

```sh
npm ci
npm run check
```

## Trying it on a test server

`/clear` deletes for good. Use a server that holds nothing you want to keep.

1. In the [Discord developer portal](https://discord.com/developers/applications), create an application and copy its bot token.
2. Add the bot to your server, with your application's ID in this address:
   `https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&scope=bot+applications.commands&permissions=76800`
3. Make a settings file outside this folder and outside any synced folder. `DATA_DIR` must not be synced either:

   ```ini
   DISCORD_TOKEN=your bot token
   DATA_DIR=C:/bot-data
   ```

4. Start it with `node --env-file=path/to/settings.env src/app/main.ts`, then use `/clear` in a text channel. `/clears` shows how far a clear is and can stop it. A clear that was cut off by a stop goes on at the next start.

The plan is in [design/](design/): the [brief](design/00-brief.md), the [design](design/10-design.md), the
[contract](design/20-contract.md) and the [slices](design/30-slices.md) it is built in.

## Licence

[AGPL-3.0](LICENSE). If you run a changed copy for other people, you must offer them its source.
