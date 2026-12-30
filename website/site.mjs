// One entry per site. Every statement comes from the named repository's source on 2026-12-30.
const gh = (r) => `https://github.com/The-Running-Dev/SubZeroDev.${r}`;

export const site = { name: "discord-bot", title: "Discord Bot", projects: "DiscordBot", group: "Apps and Demos",
  card: "Empties Discord channels, however old the messages are.",
  headline: "Empty a Channel, However Old the Messages",
  source: gh("DiscordBot"), licence: "AGPL-3.0",
  intro: "A free, open-source Discord bot. Its main job is emptying a channel. It also does moderation, welcome and goodbye messages, roles and levels, and has a web dashboard. It runs as one container with one database file, on your own machine or server, and never asks Discord for access to message text.",
  status: "Being built. No release is tagged yet.",
  picture: (h) => h.flow(["/clear in a channel", "Bot says roughly how many", "You confirm", "Messages are deleted for good"], "A clear asks first"),
  overview: (h) => h.part("What It Does", ["Clears channels, threads and forum posts, by number, person or time.", "Recreates a channel to empty it at once.", "Repeats clears on a schedule.", "Timeouts, kicks, bans, warnings and slow mode.", "Welcome messages, self roles and levels, off until you turn them on."]),
  docs: (h) => h.head("Run It") + h.p("You need Docker with Compose. It runs on amd64 and arm64.") + h.steps(["Get the source and open a terminal in its folder.", "Create an application in the Discord developer portal and switch on Server Members Intent.", "Copy .env.example to .env and fill in the token, client secret and web address.", "Check the settings and start it:"]) + h.code("docker compose run --rm bot check\ndocker compose up -d --build") + h.p("Add your web address with /auth/callback as an OAuth2 redirect, sign in to the dashboard, and invite the bot.")
    + h.head("Main Commands") + h.table([["/clear", "Deletes the messages of channels"], ["/clears", "Shows running and past clears, and stops one"], ["/schedule", "Repeating clears"], ["/warn, /timeout, /kick, /ban", "Moderation"], ["/rank, /leaderboard", "Levels"], ["/my-data", "What the bot holds about you, and removing it"]])
    + h.p("Run one copy only. The dashboard is served without encryption, so put an HTTPS proxy in front of it before reaching it from elsewhere.") };
