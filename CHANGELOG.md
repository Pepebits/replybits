# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0] - 2026-11-30

### Added
- **The inbox updates itself.** Every page of the panel listens to a Server-Sent Events stream
  while its tab is in sight: the open conversation adds new messages and redraws changed ones, the
  list of conversations reorders itself with its unread badges and last messages, and the menu's
  unread number follows on every page. The stream carries ids and counts only; the page asks for
  the content with its session.
- **Browser notifications.** Each user can turn on a system notification per browser in Mi cuenta
  (the inbox offers it too), with a test and a list of browsers to remove. By default it only says
  there is a new message; the name and first line are an opt-in. Standard Web Push, encrypted end
  to end, with the server's key made on the first start.
- The panel has a web app manifest, so a phone can add it to its home screen.
- **Backups.** `node src/cli.js backup <file>` writes a consistent copy of the database while the
  service runs, checks it (integrity, and that the current key opens it) and says where the secret
  key lives. The key is never in the copy; `--with-key` writes it to `<file>.key` only when asked.
  The README has a new section, "Backups and restore".
- **Ajustes → General → Tu dirección** shows the address the server sees for you and where it read
  it (the connection, `X-Forwarded-For` or your proxy's header), to check the proxy setup.

### Changed
- **A shorter steps form.** With the page's script each step folds to its name and a summary line,
  and a message shows only the buttons it has plus "Añadir un botón". Without the script the form
  is as before, and both store the same draft.
- On a touch screen one finger scrolls the page over the canvas; "Mover el lienzo" or the zoom
  buttons move it, and a card moves after holding it for a moment.
- The menu's unread number leaves out the conversation open and in sight, and that conversation's
  new messages count as read.
- New README screenshots.
- `TRUST_PROXY` also takes a number of proxies (`2` behind Cloudflare and Caddy), and
  `CLIENT_IP_HEADER` reads the visitor's address from a header your proxy sets (`X-Real-IP`), only
  on requests from the proxy itself (`TRUSTED_PROXIES`, by default this machine and private networks).
- `docker-compose.yml` uses `pepebits/replybits:1.2` instead of `:latest`, so a new minor version
  is never pulled by surprise, and gives the container 30 seconds to stop.
- Meta's answers are read more carefully: an HTTP 429 holds the account like Meta's rate-limit
  codes, a 408 is retried, a temporary block (code 368) holds the account for an hour and logs an
  error, and an answer without Meta's error (a proxy's page) is retried 3 times, with the start of
  its text in the log. Before, all of these were dropped at once.

### Fixed
- The canvas's "Conectar a…" and "Añadir un paso" menus stay next to their button when the page
  scrolls, and flip at the edge of the window.
- The canvas toolbar wraps on a narrow screen.
- **A stop or a crash never sends a message twice.** The first message of an automation and a reply
  typed in the inbox are taken in the database before Meta is called, as the steps' messages were.
  One still taken at the next start may have gone out: it ends as "may have been sent" and is never
  sent again. On `SIGTERM` the service starts nothing new and waits up to 20 seconds for the message
  being sent before it closes the database.
- An ordinary message that got a gateway's 5xx (no Meta error in it) may have been sent, and is no
  longer retried.
- **Outgoing notifications for every trigger.** A message, story reply or mention trigger made the
  webhook and Telegram notification fail (and, in dry run, stopped the queue's turn). They are now
  sent with `"comment": null`, and an error while queueing one is logged without stopping the queue.
- SQLite keeps its temporary data in memory (`temp_store`), so `VACUUM`, big sorts and the CSV export
  work in the read-only container.

### Security
- The live stream needs a session, never keeps it alive, ends with it and is capped per user.
- **Browser notifications only reach push services.** A browser's push address must be `https` on
  the standard port, a name and not an IP address, under the browsers' push service domains
  (`PUSH_HOSTS` to change them), and resolve only to public addresses. The name is checked again
  before every notification and the connection goes to the checked address. Redirects are never
  followed. A refused address gets one answer, so the panel cannot be used to probe the server's
  network. Notifications go with a time limit, after the message is stored and never while a webhook
  waits. Push addresses and keys are sealed.
- **Browser notifications end with the sessions that turned them on.** Signing out or closing a
  session removes that session's browsers; changing your password or closing your other sessions
  removes every other browser; an administrator resetting a password or second step, disabling or
  deleting a user, or a new `PANEL_PASSWORD`, removes all of that user's. Mi cuenta says so.
- **`/healthz` tells strangers only `{"ok":true}`.** The state of each account, the queues and the
  last webhook need `Authorization: Bearer <HEALTH_TOKEN>` or an administrator's panel session.
- Behind Cloudflare the sign-in limits can count each visitor apart (see `TRUST_PROXY` and
  `CLIENT_IP_HEADER` above): before, every visitor near one Cloudflare edge shared its address.
- The Content-Security-Policy adds `worker-src 'self'` and `manifest-src 'self'`, and the service
  worker is registered through a Trusted Types policy that allows only `/panel/sw.js`.

### Upgrade
- Nothing to change for Caddy: it passes the event stream through as it comes. Another proxy must
  not buffer `/panel/events` (the response sends `X-Accel-Buffering: no` for nginx) and must allow
  long-lived responses.
- The proxy must pass `/panel/sw.js` and `/panel/manifest.webmanifest` (they are under `/panel`).
- Browser notifications need the panel on HTTPS and the server able to reach the browsers' push
  services over the internet. On iPhone and iPad the panel must be added to the home screen first.
  A self-hosted push service needs its domain in `PUSH_HOSTS`.
- **Take a backup before upgrading:** `docker compose exec replybits node src/cli.js backup
  /data/backup.sqlite`, then copy it out (README, "Backups and restore").
- **Pin the image:** in your `docker-compose.yml`, change `image: pepebits/replybits:latest` to
  `image: pepebits/replybits:1.2` and add `stop_grace_period: 30s` (or download the new file).
- **Behind Cloudflare:** add Cloudflare's ranges to Caddy's `trusted_proxies`, set
  `client_ip_headers CF-Connecting-IP` and `header_up X-Real-IP {client_ip}`, then set
  `TRUST_PROXY=true` and `CLIENT_IP_HEADER=X-Real-IP` (README, "Behind Cloudflare"). Check
  **Ajustes → General → Tu dirección** afterwards.
- **A monitor that reads `/healthz`'s details** needs `HEALTH_TOKEN` set and sent as
  `Authorization: Bearer <token>`. One that only checks the status code needs nothing.
- Browser notifications turned on before this version are not tied to a session: closing your
  other sessions or changing your password removes them, and they can be turned on again.

## [1.1.2] - 2026-11-30

### Added
- **An empty inbox explains itself.** It says conversations appear when someone writes or an
  automation sends a message, and warns when an account is not subscribed to messages or Meta has
  never sent a message event, with links to the webhook guide, Cuentas and the simulator.

### Changed
- **The conversation reads as a chat.** The person's messages on the left with their initial, the
  account's on the right in ink, consecutive messages grouped, a line between days, the
  automation's name as a tag, and the reply box at the bottom with the time left beside it.
- The contact page fills the column: the contact and its tags side by side.
- Adding a tag: the field and the button on one row, at the same height.

### Fixed
- Message previews on the steps canvas and list keep the first line instead of joining all lines.
- The simulator keeps the line breaks of a simulated message or comment.
- The reply box counts bytes, as Instagram's limit does.

## [1.1.1] - 2026-11-30

### Fixed
- **Accounts get their messages.** Subscribing an account asked Meta for `message_echoes`, which
  the account subscription does not take, so every account fell back to comments only and the
  inbox, the message triggers, read receipts and buttons got nothing. Accounts are now subscribed
  without it; `set-webhook` still switches it on for the app.
- Subscriptions are tried again on the next start, so an account left on comments only by 1.1.0
  is fixed by upgrading.

## [1.1.0] - 2026-11-30

### Added
- **Users with two roles.** Administrators manage everything; editors work on automations, the
  inbox and contacts. Each user signs in with a username and password, and a two-step code from
  an authenticator app is optional but recommended.
- **Inbox.** Read and answer private messages from the panel, with reactions, edited and removed
  messages, and new messages appearing live. Replies share the queue and hourly budget with the
  automatic ones. Typed replies can go out up to 7 days after the person's last message when the
  Meta app has the human agent feature; automations stay within 24 hours.
- **New triggers.** An automation can start from a comment, a private message (optionally only
  someone's first), a story reply or a story mention.
- **Multi-step automations.** Messages with up to three buttons, waits, conditions, A/B splits and
  tags, edited on a canvas with mouse or keyboard, or in a form without scripts. Drafts save
  themselves; publishing creates a new version and runs in progress keep theirs.
- **Contacts** with tags, filters and a CSV download for administrators.
- **Figures by period** (7, 30 or 90 days, or all time) compared with the period before: messages,
  people, reach, reply rate, click rate, a chart per day, what people did with the automated
  messages, and figures for each automation and each step.
- **Click counting**, optional per automation, through short links on your own address.
- **Post picker.** Choose posts from the account's latest 25, or wait for the next one published.
- **Test codes** to receive an automation on your own phone, even in dry run.
- **Duplicate, archive and restore** automations; search and filters on the list.
- **Over the hourly limit**, an optional public reply asks the person to write by private message,
  and the automation runs when they do.
- **Daily cap per person** on automated messages, `PERSON_DAILY_CAP` (5 by default).
- Light, dark or automatic theme, Spanish and English, a foldable menu and tabbed settings.

### Changed
- **Requires Node 26.** The Docker image is built on `node:26-alpine`.
- "Rules" are now called "Automations", and "Security" is now "My account". Old addresses
  redirect.
- Statistics are kept as daily counters, so they outlive the log's retention.
- Deleting an automation is for administrators only, from the archive.
- Switching an automation off stops its runs in progress.

### Fixed
- A message Meta has accepted is never sent again, even when recording it fails or Meta's echo
  arrives first.
- A private message that got no answer from Meta is marked "may have been sent" instead of
  retried.

### Security
- Message text is sealed at rest with its own key; photos, audio and video are never stored.
- Login limits per address, per name and per user's second step, with IPv6 counted per /64.
- A visit from another site neither marks a conversation read nor extends the session.
- "The next post" only binds after Instagram confirms the post is the account's and new.

### Upgrade
- Back up the data volume first. The database is migrated on the first start and cannot go back.
- Set `TRUST_PROXY=true` behind a reverse proxy, and `PUBLIC_URL` for counted links. The proxy
  must pass `/l/`.
- Tick the new webhook fields in the Meta app: `messages`, `message_echoes`, `messaging_seen`,
  `messaging_postbacks` and `message_reactions`.
- Conversations are kept 30 days by default (`CONVERSATION_RETENTION_DAYS`).

## [1.0.0] - 2026-11-29

### Added
- Keyword rules: a comment with the keyword gets one private message, and a public reply if you
  want. Several messages per rule, drawn at random by weight.
- Several Instagram accounts and several Meta apps in one install.
- Web panel with accounts, rules, log, simulator and settings, behind a password and a code from
  an authenticator app.
- Tokens and secrets sealed at rest with your own key.
- Signed notification to your URL, or to Telegram, for each private reply.
- Optional error reporting to GlitchTip or Sentry.
- Docker image for amd64 and arm64: non-root, read-only root filesystem, health check.

[1.2.0]: https://github.com/Pepebits/replybits/compare/v1.1.2...v1.2.0
[1.1.2]: https://github.com/Pepebits/replybits/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/Pepebits/replybits/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/Pepebits/replybits/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/Pepebits/replybits/releases/tag/v1.0.0
