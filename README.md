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

The plan is in [design/](design/): the [brief](design/00-brief.md), the [design](design/10-design.md), the
[contract](design/20-contract.md) and the [slices](design/30-slices.md) it is built in.

## Licence

[AGPL-3.0](LICENSE). If you run a changed copy for other people, you must offer them its source.
