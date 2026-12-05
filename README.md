<p align="center"><img src="docs/banner.png" alt="ReplyBits" width="720"></p>

Someone comments a keyword on a post or reel of your professional Instagram account and gets one private message with your link. ReplyBits is a small service you host yourself: one Node 26 process, no dependencies, SQLite, the official Instagram API, and a web panel.

<p align="center"><img src="docs/screenshots/01-summary.png" alt="The panel's summary page: figures for the last 30 days" width="720"></p>

## What it does

- **Keyword automations.** An automation has one or more keywords, a private message and, if you want, a public reply under the comment. The keyword has to appear as a whole word, whatever the case or the accents: `demo`, `Démo!!` and `I want the DEMO` match, `demos` does not, unless the automation counts plurals.
- **Six triggers.** A comment with a keyword, a comment with a keyword on a live video, a direct message with a keyword (optionally only someone's first message), a reply to one of your stories (with a keyword or any), a mention in someone's story, or a mention in someone's post or comment. See [Triggers](#triggers).
- **`{username}`** in a private message, a public reply or a step's message becomes the person's `@name`, and goes cleanly when Meta did not send it.
- **A preview beside the form**, "Así lo verá la persona": the comment, the public reply under it and the private message with its first button, as you type.
- **Several messages per automation.** Give an automation more than one private message or public reply and one is drawn at random for each comment. A weight changes the odds: weights 3 and 1 send the first one three times out of four.
- **Several Instagram accounts and several Meta apps** in one install. An automation applies to one account or to all of them. Each account has its own token, its own hourly budget and its own state, and remembers the Meta app it was connected through.
- **A web panel** for several users, each with a username, a password and, when they turn it on, a code from an authenticator app: accounts, automations, a log of comments and decisions with filters, kept for the days you choose, figures over 7, 30 or 90 days or all time (see [Figures](#figures)), a simulator that runs a comment or message you type through the automations without sending anything, a code to test an automation on the real account, and the settings. In Spanish or English, light, dark or following the device, with a menu that folds to its icons.
- **Several steps per automation**: messages with buttons, waits, conditions, splits and tags, drawn on a canvas or edited with a form, published as versions. See [Steps](#steps).
- **Contacts with tags**: every person who wrote or was written to, with search, filters by tag and automation, and a CSV download for administrators. See [Contacts](#contacts).
- **An inbox** for the direct messages people send to your accounts: conversations with search and filters, unread counts, and replies typed by hand inside Instagram's 24-hour window, through the same queue and hourly budget as the automatic ones. See [Inbox](#inbox).
- **Secrets sealed at rest.** Account tokens, app secrets and the secrets you type in the panel are encrypted in the database with a key you keep.
- **Optional error reporting** to your own GlitchTip or Sentry project.
- **A notification** to your own URL (signed) or to Telegram each time a private reply goes out.
- **Careful sending.** Each comment is stored before Meta gets its `200`, so a redelivered webhook never sends twice. A queue in SQLite retries with backoff, respects Instagram's limits and survives restarts. Tokens never reach the logs.

It never answers the account's own comments.

## Screenshots

The panel in Spanish, its default language, with made-up data. English is one setting away.

| | |
|---|---|
| <img src="docs/screenshots/02-inbox.png" alt="The inbox: the list of conversations, newest first" width="420"><br>**Inbox.** Every conversation, newest first, updated live. | <img src="docs/screenshots/03-thread.png" alt="A conversation as a chat, with the list beside it and the reply box" width="420"><br>**A conversation.** A chat, with the reply window and the composer. |
| <img src="docs/screenshots/04-automations.png" alt="The list of automations with their runs and click rate" width="420"><br>**Automations.** What sets each one off, its runs and clicks. | <img src="docs/screenshots/05-canvas.png" alt="The canvas editor with step cards joined by arrows and the selected step's fields" width="420"><br>**Canvas.** Steps as cards, joined by arrows, fields at the side. |
| <img src="docs/screenshots/06-flow-view.png" alt="The published steps drawn with each step's figures" width="420"><br>**Published steps.** Each step with its figures for the period. | <img src="docs/screenshots/07-contacts.png" alt="The contacts list with tags and filters" width="420"><br>**Contacts.** Everyone who wrote or was written to, with tags. |
| <img src="docs/screenshots/08-account-notifications.png" alt="My account: browser notifications turned on, with the list of browsers" width="420"><br>**Browser notifications.** Turned on per browser in My account. | <img src="docs/screenshots/09-settings.png" alt="Settings: dry run and behaviour" width="420"><br>**Settings.** Dry run, limits, apps, notifications, users, history. |
| <img src="docs/screenshots/12-summary-dark.png" alt="The summary in the dark theme" width="420"><br>**Dark theme.** The summary. | <img src="docs/screenshots/13-thread-dark.png" alt="A conversation in the dark theme" width="420"><br>**Dark theme.** A conversation. |

<p align="center"><img src="docs/screenshots/10-phone-inbox.png" alt="The inbox on a phone" width="240"> <img src="docs/screenshots/11-phone-thread.png" alt="A conversation on a phone, with the composer" width="240"><br><b>On a phone.</b> The inbox and a conversation.</p>

## Quick start

You need Docker, a domain with HTTPS in front of the service, and a Meta app. The Meta part takes the longest: follow [docs/meta-setup.md](docs/meta-setup.md) ([en español](docs/meta-setup.es.md)).

```bash
curl -O https://raw.githubusercontent.com/Pepebits/replybits/main/docker-compose.yml
curl -o .env https://raw.githubusercontent.com/Pepebits/replybits/main/.env.example
```

Fill in `.env` (at least `PUBLIC_URL`, `PANEL_PASSWORD` and `REPLYBITS_SECRET_KEY`; the Meta app can go in `.env` or in the panel), keep `DRY_RUN=true` for the first run, then:

```bash
docker compose up -d
```

The container listens on `127.0.0.1:8787` only, and Docker keeps at most three 10 MB files of its output (`logging` in the compose file). Put your reverse proxy in front of it. With Caddy:

```caddy
replybits.example.com {
    # Compressed pages and assets, but never the live stream (it must reach the browser as it comes).
    @compress not path /panel/events
    encode @compress zstd gzip
    reverse_proxy 127.0.0.1:8787
}
```

Set `TRUST_PROXY=true` in `.env` so the sign-in limits count each visitor apart. **Ajustes → General → Tu dirección** shows the address the server sees for you and where it read it: it should be the one you browse from.

### Behind Cloudflare

With Cloudflare in front of Caddy, every request reaches Caddy from a Cloudflare address, and that is what the service would see: one visitor's wrong passwords would lock the sign-in for everybody near them. Tell Caddy which addresses are Cloudflare's and which header carries the visitor's, and pass it on in a header of its own:

```caddy
{
    servers {
        # Cloudflare's ranges: https://www.cloudflare.com/ips/ (they change rarely; check them now and then).
        trusted_proxies static 173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22 2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32
        client_ip_headers CF-Connecting-IP
    }
}

replybits.example.com {
    reverse_proxy 127.0.0.1:8787 {
        header_up X-Real-IP {client_ip}
    }
}
```

and in `.env`:

```bash
TRUST_PROXY=true
CLIENT_IP_HEADER=X-Real-IP
```

`{client_ip}` is the `CF-Connecting-IP` value only when the request really comes from Cloudflare; anybody else gets their own address, and `header_up` replaces whatever `X-Real-IP` the visitor sent. The service reads `X-Real-IP` only from the proxy's own connection (this machine or a private network such as Docker's, or `TRUSTED_PROXIES`). If your site imports a snippet that already sets `X-Real-IP`, make it use `{client_ip}` (not `{remote_host}`, which is Cloudflare's address). With `trusted_proxies` alone and no header, `TRUST_PROXY=2` works too: Caddy then adds Cloudflare's address after the one Cloudflare added. Reading `CF-Connecting-IP` straight from the request (`CLIENT_IP_HEADER=CF-Connecting-IP`) is only safe when the server takes connections from Cloudflare alone: anybody reaching Caddy directly could send their own. Check the result in **Ajustes → General → Tu dirección**.

Open `https://replybits.example.com/panel`, sign in, connect your Instagram account under **Cuentas** and create an automation under **Automatizaciones**. Comment the keyword from another account: the log shows the comment and what would have been sent. When that looks right, set `DRY_RUN=false` and run `docker compose up -d --force-recreate`.

`/healthz` answers `{"ok":true}` with a 200 to anybody, which is what Docker's health check and an uptime monitor need. It answers `{"ok":false}` with a 503 when something is wrong: the database cannot be written (a full disk, a read-only file), or the queue stopped (no turn ended for 2 minutes, one has run for 15, or a message that could go out has waited more than `ALERT_QUEUE_MINUTES`). Docker then marks the container unhealthy. The state of every account (token, sent in the last hour, queue, holds), dry run, pending notifications, the last webhook, the version, `last_tick`, `oldest_due_s` and, when it fails, `problems` (`database`, `queue`) come only with `Authorization: Bearer <HEALTH_TOKEN>`, or to an administrator signed in to the panel. Only `/webhook`, `/auth/callback`, `/l/` and `/panel` have to be reachable from outside.

### Try it without Meta

```bash
git clone https://github.com/Pepebits/replybits && cd replybits
cp .env.example .env    # invent META_APP_SECRET, META_VERIFY_TOKEN and PANEL_PASSWORD, set IG_ACCOUNT_ID=17841400000000000
cp rules.example.json rules.json
node --env-file=.env src/index.js
```

In another terminal, send a fake comment with a valid signature:

```bash
node --env-file=.env scripts/fake-comment.js "I want the demo"
```

It shows up at `http://localhost:8787/panel/log`. The tests run with `npm test`.

## Configuration

Two kinds of values. Secrets are never logged.

**Only in the environment.** They are read when the service starts.

| Variable | Default | What it is |
| --- | --- | --- |
| `PUBLIC_URL` | | The public address of the service, without a trailing slash |
| `PANEL_PASSWORD` | | The first user's password, 12 characters or more. Without it (and without a user already there) the panel is off. A new value later resets the password of `PANEL_USERNAME`. See [Signing in](#signing-in) |
| `PANEL_USERNAME` | `admin` | The user `PANEL_PASSWORD` is for: created as an administrator if it does not exist, made an active administrator if it was an editor or disabled |
| `REPLYBITS_SECRET_KEY` | | The key that seals tokens and secrets in the database, 32 characters or more (`openssl rand -base64 32`). Keep a copy outside the server |
| `PORT` | `8787` | Port to listen on |
| `DATA_DIR` | `./data` | Where the SQLite database lives (`/data` in the image) |
| `TRUST_PROXY` | `false` | `true` behind a proxy that sets `X-Forwarded-For`, so failed sign-ins count per visitor: the last entry is the visitor. A number (`2`) is how many proxies add an entry: the visitor is that many entries from the end. See [Behind Cloudflare](#behind-cloudflare) |
| `CLIENT_IP_HEADER` | | With `TRUST_PROXY`: a header your proxy sets to the visitor's address (`X-Real-IP`, `CF-Connecting-IP`), read instead of `X-Forwarded-For`, and only on requests that come from the proxy |
| `TRUSTED_PROXIES` | this machine and private networks | Addresses or ranges your proxy connects from, comma-separated (`172.18.0.1`, `172.16.0.0/12`). `CLIENT_IP_HEADER` is only read from them; set, `X-Forwarded-For` too |
| `PUSH_HOSTS` | the browsers' push services | Where browser notifications may go: domains, comma-separated, each matching itself and any name under it. Empty means `fcm.googleapis.com,push.services.mozilla.com,notify.windows.com,push.apple.com`; `*` means any public name. See [Browser notifications](#browser-notifications) |
| `HEALTH_TOKEN` | | 16 characters or more (`openssl rand -base64 24`). With `Authorization: Bearer <it>`, `/healthz` gives the details; without, only `{"ok":true}` |
| `REPLYBITS_ENVIRONMENT` | `production` | The environment name sent with error reports |
| `NOTIFY_MAX_ATTEMPTS` | `6` | Tries per notification |
| `ALERT_QUEUE_MINUTES` | `15` | Minutes a message that could go out (not held by Meta, not over the hourly budget) may wait before the "queue stuck" alert. See [Alerts](#alerts) |
| `ALERT_WEBHOOK_HOURS` | `48` | Hours without a webhook, while automations are on, before the "nothing comes from Meta" alert |
| `SEND_GAP_MS` | `1000` | Pause between two sends |
| `MAX_ATTEMPTS` | `12` | Tries per private reply |
| `GRAPH_VERSION` | `v26.0` | Version of Meta's API |
| `IG_ACCOUNT_ID`, `IG_ACCESS_TOKEN` | | Single-account setup: read once, on the first start, to create the first account |
| `RULES_FILE` | `./rules.json` | Imported once when the database has no rules |

**In the panel, under Ajustes.** The variable gives the first value. After that the panel is where it is changed, at once and without a restart. A variable counts again only when you give it a new value: an old `.env` never undoes a change made in the panel.

| Variable | Default | What it is |
| --- | --- | --- |
| `META_APP_ID`, `META_APP_SECRET`, `META_VERIFY_TOKEN`, `META_LOGIN_CONFIG_ID` | | The first Meta app. More apps are added in the panel |
| `DRY_RUN` | `false` | `true` logs what would be sent and sends nothing |
| `HOURLY_BUDGET` | `700` | Private replies per hour and account. Instagram allows 750 |
| `PERSON_DAILY_CAP` | `5` | Automated messages one person may get from one account in a day, whatever set them off (1–100). See [Triggers](#triggers) |
| `APP_SYNC` | `true` | Reads back every few minutes what the account types in the Instagram app, so it shows in the inbox. See [Inbox](#inbox) |
| `APP_SYNC_MINUTES` | `5` | Minutes between two reads of the sync (2 to 60) |
| `HUMAN_AGENT` | `true` | Replies typed in the inbox may go up to 7 days after the person's last message, tagged as human agent. Needs Meta's approval of the Human Agent feature; it switches itself off when Meta refuses it. See [Inbox](#inbox) |
| `OVER_LIMIT_MINUTES` | `30` | Minutes a comment waits in the queue, with the account at its hourly budget, before it is asked to write by private message (5–1440). See [Over the hourly limit](#over-the-hourly-limit) |
| `PUBLIC_REPLY_BUDGET` | `20` | Those public replies per hour and account (1–200) |
| `CONVERSATION_RETENTION_DAYS` | `30` | Days the inbox keeps messages (1–3650). See [Inbox](#inbox) |
| `TAGGED_CONTACT_RETENTION_DAYS` | `0` | Days a contact with tags is kept after its last message, when longer than the conversations (0–730; 0 is the same). See [Contacts](#contacts) |
| `LINK_RETENTION_DAYS` | `90` | Days a counted link keeps working (7–3650). See [Counting clicks](#counting-clicks) |
| `LOG_RETENTION_DAYS` | `30` | Days the log keeps (1–3650). An older entry is deleted, comment text and username included. A row that an automation's `cooldown_days` still counts (or, for an automation answering once per post, one up to a year old), a queued comment, or one from the last 8 days (so a webhook Meta delivers twice is answered once) is kept without text or username, and out of the log, until nothing needs it. Lowering it in the panel deletes at once, after asking |
| `NOTIFY_WEBHOOK_URL` | | Where to POST a notification for each private reply |
| `NOTIFY_WEBHOOK_SECRET` | | Signs the notification. Needed with the URL |
| `NOTIFY_TELEGRAM_BOT_TOKEN`, `NOTIFY_TELEGRAM_CHAT_ID` | | A short Telegram message for each private reply |
| `ERROR_REPORTING_DSN` | | The DSN of a GlitchTip or Sentry project. See [Error reporting](#error-reporting) |
| `SESSION_IDLE_MINUTES` | `30` | Minutes a panel session may go unused before it ends (5–720). See [Signing in](#signing-in) |
| `PANEL_LANGUAGE` | `es` | The panel's language (`es` or `en`) for anyone who has not picked their own under **Mi cuenta**, and for the sign-in page |

A secret typed in the panel is never shown again: the page only says that one is stored and how it ends.

### Several Meta apps

One install can answer for more than one Meta app, each with its own App ID, secret, verify token and login configuration. Add them under **Ajustes → Apps de Meta**. They all use the same webhook address, `PUBLIC_URL/webhook`: the signature of each delivery tells which app sent it. **Cuentas** shows one login button per app, and every account remembers its app. An app with accounts cannot be removed.

**The webhook from the panel.** Each app has a **Webhook** card under **Ajustes → Apps de Meta**: the callback URL and the verify token to paste in Meta (the token shows only its last characters; its copy button asks the server for it, so it is never in the page), the fields to tick, when Meta last checked the address and the last delivery from that app. **Comprobar** reads what Meta has for the app (`GET /<app id>/subscriptions` with the app's own token) and lists the active and the missing fields. **Configurar** asks first, then does what `set-webhook` does: every field, then without `message_echoes` (Meta refuses it for some app types), then without reactions and edits; the history keeps who did it. Under **Cuentas** each account lists the fields it is subscribed to and has **Volver a suscribir**. Administrators only.

From the command line, `apps` lists them, and `login-url` and `set-webhook` take the app's name:

```bash
docker compose exec replybits node src/cli.js apps
docker compose exec replybits node src/cli.js set-webhook "my shop"
```

### Signing in

The panel asks for a username and a password. The first user is `admin` (or `PANEL_USERNAME`), with `PANEL_PASSWORD`. An install from before users keeps working: its password becomes the password of `admin`, with the same second step, recovery codes and open sessions.

Each user turns on their own second step under **Mi cuenta → Verificación en dos pasos** (open it from your name at the foot of the menu): from then on the panel also asks them for a 6-digit code from an authenticator app (1Password, Google Authenticator, Aegis...). Setting it up is scanning a QR code, typing the code, and saving the ten recovery codes it shows once. It is optional, but until it is on the password is the only lock, and the panel keeps saying so.

| | Administrador | Editor |
| --- | --- | --- |
| Resumen, Automatizaciones, Registro, Simulador | yes | yes |
| Their own language, theme, password, second step, recovery codes and sessions (Mi cuenta) | yes | yes |
| Cuentas, Ajustes and every tab in it (General, Apps de Meta, Avisos, Registro, Usuarios, Historial) | yes | no |

The server checks the role on every request; an editor gets "No permitido" for anything else. Under **Ajustes → Usuarios** an administrator adds users (with a first password the user replaces at their first sign-in), changes roles, sets a new password, removes a user's second step, disables and deletes. Changing someone's role, password or second step, or deleting them, asks for the administrator's own password (and code). There is always at least one active administrator: the last one cannot be demoted, disabled or deleted.

- **Usernames:** 3 to 32 of `a-z`, `0-9`, `.`, `-`, `_`, kept lower-case. No e-mail addresses.
- **Sessions** end after 30 minutes without use (**Ajustes → General → Sesiones**, 5 minutes to 12 hours, or `SESSION_IDLE_MINUTES`) and after 12 hours at most. **Recordar este navegador** at sign-in makes that browser's session last 30 days instead of 12 hours, with a cookie that outlives closing the browser; the second step is still asked, the idle time still holds, and **Mi cuenta** shows it as remembered and closes it like any other. The live stream and the background checks never keep a session alive, so a tab left open with nobody at it still ends at the idle time. A tab in sight that somebody uses (a click, a key, a touch, the wheel, a scroll) tells the server so at most once every 5 minutes (`POST /panel/session/alive`), which keeps the inbox open while you work in it. **Mi cuenta** lists a user's own sessions and closes them one by one. A change of role, a disable or a delete ends that user's sessions at once.
- **Five wrong passwords for one name from one visitor** lock that name for that visitor for 15 minutes, then an hour; signing in as somebody else does not wipe them. **Twenty wrong passwords from one visitor**, whatever the names, lock that visitor. **Ten wrong passwords for one name**, from anywhere, lock that name for 15 minutes, except at an address that user signed in from in the last 30 days. **Five wrong codes** lock that user's second step for 15 minutes, then an hour, then a day. An IPv6 visitor counts as its whole /64. An unknown username gets the same answer, after the same work, as a wrong password. The locks survive a restart.
- **A first password** chosen by an administrator works once, to choose one's own, and stops working after 7 days unused.
- **Administrators prove it is them:** adding a user, and changing, disabling, enabling or deleting one, asks for the administrator's own password (and code), and a wrong one counts as a failed sign-in.
- **Lost phone:** use a recovery code. Each one works once.
- **Lost phone and recovery codes:** an administrator removes the second step under **Ajustes → Usuarios**, or `docker compose exec replybits node src/cli.js reset-2fa <username>` (without a name: `admin`). Turn it on again from the panel.
- **Lost password:** an administrator sets a new one under **Ajustes → Usuarios**. Locked out of every administrator: put a new value in `PANEL_PASSWORD` (and the name in `PANEL_USERNAME` if it is not `admin`) and restart. That user gets the password, becomes an active administrator if they were not, and their sessions end; the second step stays as it was. `node src/cli.js users` lists the users and `node src/cli.js set-role <username> admin|editor` changes a role.

### Alerts

ReplyBits tells the owner when something stops working, without waiting for a customer to say so. Each condition is checked every minute and when it happens:

| Alert | When | Who sees it |
| --- | --- | --- |
| Token refused | Meta answers a send with code 190, or the account's token is marked as not working | everyone |
| Messages turned off in Instagram | Meta answers `403 code 200: ... disabled access to Instagram Direct Messaging Outside of Instagram App`. The fix: in the account's Instagram app, **Settings and activity → Messages and story replies → Connected tools → Allow access to messages** | everyone |
| Meta block | code 368, a temporary block under Meta's rules | everyone |
| Not subscribed to messages | the account's last subscription did not include `messages` (or failed) | everyone |
| Queue stuck | a message that could go out has waited more than `ALERT_QUEUE_MINUTES` | everyone |
| Nothing from Meta | no webhook for `ALERT_WEBHOOK_HOURS` while automations are on and an account is connected | everyone |
| Token renewal failed | renewing an Instagram login token failed (tried again every 6 hours) | administrators |
| Token about to expire | the token ends in less than 7 days | administrators |
| Notifications failing | an outgoing notification (Telegram or webhook) failed 3 times or for good | administrators |
| Browser notifications failing | a push service refused 3 deliveries in a row | administrators |

An alert shows as a banner at the top of every page of the panel and in **Resumen → Estado del servicio → Avisos del servicio**, with since when, how to fix it and a link to where. It clears by itself when the condition does: the next message that goes out ends a block or "messages turned off", a working token ends "token refused", and a block nothing repeats for a day is taken as over. It is delivered through the outgoing notifications (an `alert.raised` or `alert.resolved` event to the webhook, a line to Telegram) and as a browser notification to every administrator who has them on: once when it starts and once when it ends, and never more than once a day for the same condition, however often it comes and goes. Failing outgoing notifications are only told through browser notifications, and failing browser notifications only through the outgoing ones. Instagram login tokens are renewed every week, in a dry run too, and their end date is kept and shown in **Cuentas**. The 6-hour task also subscribes again any account that lost its webhook fields. The log puts a plain explanation next to Meta's known refusals.

### Error reporting

Off by default. With a DSN under **Ajustes → Avisos → Aviso de errores** (or `ERROR_REPORTING_DSN`), ReplyBits sends what it logs as an error, and what crashes it, to that GlitchTip or Sentry project: the event name, the error text and a few labels. Tokens, e-mail addresses and IP addresses are taken out first, and comment text, usernames and commenter ids are never sent. The same error goes out once every ten minutes, 30 events an hour at most. A button sends a test event.

### First steps

Until everything is set up, **Resumen** shows administrators a numbered list instead of figures at zero: the Meta app's keys, the webhook verified by Meta, an Instagram account connected, the account subscribed to its messages, a first automation published, a first test with a test code. Each step is ticked from real data (not by hand) and links to where it is done. The figures come back as soon as there is something to count. Once every step is done, **Ocultar esta lista** hides it. When an app lacks what the login needs, **Cuentas** names the missing fields as the app's form does and links to it.

### Figures

**Resumen** covers the last 7, 30 or 90 days, or all time, chosen in the page's title row. A line on top counts the contacts, the automations switched on and the conversations waiting for a reply inside Instagram's 24 hours, each a link to its page. Eight figures follow, each compared with the same number of days just before (an arrow and words, never colour alone):

| Figure | What it counts |
| --- | --- |
| Messages received | Direct messages people wrote to the account |
| People who wrote | Distinct people among them |
| New contacts | People who wrote, or got a message, for the first time |
| Comments | Comments received by webhook |
| Automation reach | Distinct people who got a real automated message (dry run is not a message) |
| Reply rate | Of the people reached, those who wrote a direct message that day or later; compared in points |
| Click rate | Of the people who got a counted link, those who opened it; "—" with the reason when nobody got one or no automation counts clicks |
| Failures | Private replies Meta refused or that ran out of time |

Then a chart of messages per day (per week past 120 days): received (comments and direct messages) and sent (real direct messages) as lines, simulated ones dashed. Pointing at a day, or moving through the days with the arrow keys, shows its numbers; without the page's script every day takes the focus on its own, and the same numbers are in a table. A card follows what people did with the automated messages (got one, saw it, opened a link, wrote back), another what set the automations off, then the automations with people reached, seen, clicks and click rate, the service's state and the latest comments. **Automatizaciones** lists each automation's runs and click rate over the last 30 days and sorts by them. Each automation's own page has the same figures for it alone, and its clicks per link.

"Seen" is a minimum: only people who share read receipts send one. Everything is counted when it happens, in the same write, and kept per day for good: shortening the log or the inbox does not change it. On the first start after an upgrade it is filled once from what the log and the inbox still hold. Days are UTC. People are counted from a keyed hash of their id, never the id, kept 180 days, so "all time" counts the people of those days. The reply rate matches the person who got the automated message with the person who wrote, by the id Instagram gives in its messages; the click rate matches the person who got the link with the one who opened it, by the commenter's id.

### Counting clicks

An automation with **Contar los clics en los enlaces** on sends each link of its private message as `PUBLIC_URL/l/<code>`, with a random code of its own for each person and link. Opening it counts the click and redirects to the real link, which is stored on the server: the address never decides where it goes. The person sees your installation's address instead of the final link. It needs `PUBLIC_URL`, and the reverse proxy must pass `/l/` to the service as it does `/webhook`. Link previews and robots are sent on without counting, and one visitor counts at most 5 clicks a minute on one link; a valid link always redirects. A link works for `LINK_RETENTION_DAYS` days (Ajustes → Registro), then answers "this link does not exist or has expired" and is deleted; its clicks stay in the figures. The simulator and dry run show the message with the rewritten links.

### Inbox

**Bandeja** lists the conversations of every connected account, newest first, with a search by username and four filters in one control (all, unread, to answer now, closed; `?filter=unanswered` still works). A conversation shows who wrote each message, in words: the person, you or another user of the panel, an automation, or the Instagram app. Photos, voice notes, videos, shared posts and story mentions are never downloaded or shown: the message says what it was and to open it in Instagram, because Meta's media addresses expire and come from Meta's servers. Opening a conversation marks it read; the menu shows how many open conversations have something unread. Each conversation in the list has the person's initials in a colour of their own (from their Instagram id), the time of the last message, its first line and the unread count. A conversation reads as a chat: the person's messages at the left on grey, the account's at the right on yellow (an automation's with "Automático · its name" above), a line between days, a "Nuevos" line where the unread ones start, a run of messages by one author grouped, and the time and status of the account's messages (sent, seen, queued, simulated, failed) in words with an icon under them; the composer sits at the foot of the conversation, and stays at the bottom of the screen on a phone. A conversation appears as soon as someone writes to the account or an automation writes to them; until the first message arrives the inbox is empty, and it says so, with what to check: an account not subscribed to its messages, or no message event ever received from Meta.

**Replies from the Instagram app.** Meta does not let this app subscribe to `message_echoes` (the field is not offered to apps on Instagram login or Unified login), so a reply typed in the Instagram app never comes by webhook. The sync reads it back instead: every `APP_SYNC_MINUTES` (5 by default, **Respuestas desde la app de Instagram** under Ajustes → General, with its off switch), for each account with a working token and its messages subscribed, it lists the conversations Meta changed since the last read (`GET /<account>/conversations?platform=instagram`, newest first, stopping at the last read) and reads each one's messages. What the account sent that is not here yet is stored as typed in the Instagram app, with its real time, and shown on the account's side as **Desde la app de Instagram**; a message the webhook missed is stored too, and never sets off an automation or a browser notification. A message is matched by Meta's id, so nothing is stored twice: not a reply sent from here, not an automation's message, not an echo. A reply sent from here whose id was never kept (Meta did not say it, or the send timed out) is found by its text and time and gets the id; one kept as "may have been sent" is then marked sent. A reply from the app counts as answered by hand from its real time: it stops the person's runs started before it, keeps direct message automations quiet for 24 hours, and marks as read what the person wrote up to then. It only reads: it never sends, so a dry run syncs too. Its limits: Meta gives only the 20 most recent messages of a conversation, so a burst longer than that between two reads loses the older ones; a reply shows up to the interval late (a message newer than a minute waits for the next read, in case it is one sent from here); a run reads at most 50 conversations and 500 messages, one call every half second (Meta allows 2 a second per account), and stops after 4 minutes; the first read of an account looks back one day. A rate limit pauses the account for 15 minutes, doubling up to 4 hours. Under **Cuentas** each account says when it last synced and why it failed, and has **Sincronizar ahora** (administrators). Three failed reads in a row, or a refused permission or token, raise an alert with the cause; the next read that works resolves it. It needs `instagram_business_manage_messages` (`instagram_manage_messages` with Facebook login), the same as the inbox.

A reply is text only, up to Instagram's 1000 bytes, with its line breaks and spaces kept as typed (only the whitespace around the whole message is taken off), and goes out through the same queue and hourly budget as the private replies, with the same retries. Instagram allows it within 24 hours of the person's last message and, for a person answering by hand, up to 7 days tagged as human agent (`messaging_type: MESSAGE_TAG`, `tag: HUMAN_AGENT`). That second window is **Respuestas hasta 7 días** under Ajustes → General, on by default (`HUMAN_AGENT`): it needs the Human Agent feature approved for the Meta app, and using it for anything but a person's own answers puts the account at risk. Automations never use it. The composer says which window applies (the 24-hour one, or the human agent one with its own label) and how long is left, or why the box is off. The server checks it when you send and again when it goes out. If Meta refuses the first tagged reply, the setting switches itself off, the reply is marked failed with the reason, the history records it, and both Ajustes and the composer say when and what Meta answered; switching it on again clears that. Meta does not document the exact error for an app without the feature, so any refusal that is a permission error (codes 10, 200, 230, subcode 2018278) or names the tag counts; that is to be confirmed on a real refusal. In dry run it is kept as simulated and nothing is sent. Every reply is written to the history with who sent it, never the text. Administrators and editors read and reply; only administrators delete a conversation, which deletes the person and every message of theirs from the server after asking. The simulator can make up an incoming message, kept as simulated, to try it all without Instagram.

What is stored: per account and person, their Instagram-scoped id, their username (asked for after a message arrives), and their messages both ways with time, kind and, for text, the text sealed with a key of its own derived from `REPLYBITS_SECRET_KEY`. Messages older than `CONVERSATION_RETENTION_DAYS` (Ajustes → Registro, 30 by default) are deleted every night, and a person with none left goes too. Disconnecting an account deletes its conversations too. The history names a conversation by its number, never the person. Read receipts (`messaging_seen`) mark the account's messages as seen and feed the "seen, at least" figure: only people who share read receipts send them. Reactions (`message_reactions`) are a mark on the message they refer to, said in words beside it ("@ana reacted: love ❤️"): never a message, never unread, never an automation trigger, and gone when the person takes it back. An edit (`message_edit`) replaces the stored text, sealed like any other, and marks the message "Edited"; it sets nothing off. An unsent message loses its text and shows "message removed", as before.

With the page's script, every page of the panel listens to a Server-Sent Events stream (`/panel/events`) while its tab is in sight. The stream carries ids and counts only, never a message's text or a name: a new or changed message (its id and its conversation's), "the list changed", and the unread number for the menu. The page then asks the JSON it needs with its session: an open conversation adds its new messages at the end and redraws a changed one, built from `/panel/inbox/<n>/messages?after=<id>` (the same fields the server writes the page from, never HTML), and announces them once to screen readers; the page keeps its place unless you were already at the bottom. A list of conversations is redrawn in place from `/panel/inbox/rows` (order, unread badge, last message). The menu's number leaves out the conversation you have open and in sight, and that conversation's new messages count as read. The stream never keeps a session alive and ends when the session does. Each user has at most five at once: a sixth takes the place of that user's oldest, which is told so (`replaced`) and goes on asking now and then until its tab is shown again, so tabs that reconnect together never lock each other out. A stream that has not taken what it was sent for two pings in a row (a laptop closed, a network gone) is closed. The stream opens with a `ready` event and a 2 KB padding comment and sends a `ping` event every 15 seconds; it asks proxies not to compress it (`Cache-Control: no-store, no-transform`) and nginx not to buffer it (`X-Accel-Buffering: no`). Where the browser has no `EventSource`, the stream keeps failing, or it opens and then brings nothing (a proxy that holds it back: no `ready` within 10 seconds, or no `ping` for 30), the inbox pages ask every 5 seconds instead and try the stream again later; "Reconectando…" shows only while neither works. In an open conversation a reply is sent in the background and its status (queued, sent, seen, failed) follows by itself. Without the script every page is a plain page, current when loaded. The webhook fields to switch on in the Meta app are in [docs/meta-setup.md](docs/meta-setup.md#6-the-webhook).

**Detalles** shows the person beside the conversation (a third column on a wide screen, over the page on a narrower one): their Instagram profile, first contact, messages in and out, the reply window as a bar with the exact time it ends, their tags, the automations that reached them with what came of each, and **internal notes**: free text about the person (up to 2000 characters) that only the panel's users see. A note is sealed in the database with its own key, as message text is; the history says that a note changed and on whom, never what it says; it goes with the contact.

**Respuestas rápidas** (Bandeja → the pencil above the text box, or `/panel/inbox/replies`): up to 20 saved texts with a short title, each within the reply's 1000 bytes. Their buttons above the text box put the text where the cursor is, to change it if needed and send it; nothing is sent by picking one. Without the page's script each one opens the conversation with its text in the box. Administrators and editors manage them (they write the same replies by hand anyway). They are the business's own texts, not anybody's personal data, so they are stored as they are.

### Browser notifications

Each user can get a system notification when somebody writes to an account, even with the panel closed: **Mi cuenta → Avisos en este navegador**, browser by browser (the inbox offers it too). The browser asks for permission only when you press the button. It is standard Web Push: the panel's service worker (`/panel/sw.js`, scope `/panel/`) shows the notification and a click opens the conversation. The server's key pair (VAPID) is made on the first start and kept sealed with the other secrets; every message is encrypted for the browser that subscribed (RFC 8291), so the browser's push service (Google, Mozilla, Apple) only relays ciphertext. By default a notification only says "Nuevo mensaje en ReplyBits"; **Mostrar quién escribe y el principio del mensaje** adds the name and the first line, which then show on a locked screen too. There is no notification for the account's own messages, for simulated ones, or for a conversation you have open and in sight. Notifications are sent after the message is stored, a few at a time, never while a webhook waits. Mi cuenta lists the browsers with notifications (browser, since when, last one delivered) with a test and a way to remove each; a browser its push service reports as gone (404 or 410) is removed by itself. Each browser is kept with the session that turned it on: signing out or closing that session removes it; changing your password or closing your other sessions removes every browser but the ones this session turned on; an administrator resetting a user's password or second step, disabling or deleting them, or a new `PANEL_PASSWORD`, removes all of that user's. So whoever had a session cannot keep reading the first lines of new messages after it is taken away.

The server sends each notification to the address the browser gave, so that address is held to what a push service looks like: `https` on the standard port, a name and never an IP address, without a user or password, under one of the domains in `PUSH_HOSTS` (by default the push services of Chrome and the browsers built on it, Firefox, Edge and Safari). Its name must resolve only to public addresses: never this machine, a private, shared (CGNAT) or link-local network, multicast, or IPv6 unique-local, link-local or mapped forms of those. The name is resolved again before every notification and the connection goes to the address that was checked, so a name whose answer changes later cannot turn it inward; a browser whose address no longer passes is skipped (the log says so) and stays in the list. Redirects are never followed. An address refused for any reason gets the same answer, "not valid". A browser on a push service outside the list (a self-hosted one) needs its domain added to `PUSH_HOSTS`.

It needs the panel on **HTTPS** (browsers only allow it there, `localhost` aside), and the server must reach the push services over the internet. On **iPhone and iPad** (iOS 16.4 or later) a page cannot subscribe from Safari: add the panel to the home screen (Share → Add to Home Screen), open it from there and turn notifications on in that window.

### Steps

An automation is a small graph of at most 20 steps, joined by their ways out:

| Step | What it does | Ways out |
|---|---|---|
| Start | What sets it off (the automation's form) | one |
| Message | Text, with up to three buttons: a button opens a link or continues | one per "continue" button, plus "after sending" |
| Wait | Pauses, at most 23 hours, so the next step is still inside the 24-hour window | one |
| Condition | Tapped a button, opened a counted link, wrote back, has a tag | yes, no |
| Split | Sends people down one of two to four paths by weight | one per path |
| Tag | Adds or removes a tag on the contact | one |

The first step after the start is always a message: for a comment it is the private reply, the only message Instagram allows before the person writes or taps. A way out left unconnected ends the run; a graph that loops is refused. A tap on a button arrives as a postback (`messaging_postbacks`), opens the 24-hour window and moves that person down the button's way. Every later message is checked against the window when it is sent; outside it the run ends as "too late". Buttons only show in Instagram's phone apps.

Each person's place is a run, which keeps the version it started with: publishing makes a new version for whoever starts next. Changes are kept as a draft until **Publish**; the page of the steps shows the published version, drawn and in text, with each step's figures for the period (reached, sent, tapped, each way out of a condition or split). Editing is a canvas (drag from a way out's handle to a card to join them, click a line to pick it and remove it with its "×" or Delete, drag a line's end to move it, undo and redo, zoom, and the keyboard: arrow keys move a card, Tab reaches each line after the cards, each way out has "connect to…" and "disconnect") or, without the page's script, a form with a "then go to" choice for each way out; both save the same data and the server checks every graph either one sends. A new automation starts with a short first step (name, trigger, keywords, account) and opens on the canvas with its message selected; it stays off until its steps are published with a message, and publishing switches it on. The whole form is still there ("Edit with the form"), grouped in sections that open and close. Dry run, the simulator and test codes follow the steps too; tests are counted nowhere.

A run stops where it is when its automation is switched off, archived or deleted, and when somebody answers that person by hand (from **Bandeja**, or from the Instagram app); a tap on an old button never brings back a run that ended. A run's message is taken for sending before Meta is called, so it goes out once: if writing it down fails it is written down on the next turn, never sent again, and a message whose send got no answer from Meta (a timeout, a dropped connection) is marked as "may have been sent" and not retried. Each run sends at most one message per turn of the queue.

Automations from before steps became a start and their message, with their message variants, as version 1.

### Contacts

**Contactos** lists every person who wrote to a connected account or was written to, newest first, 25 a page: username, account, first contact, last message, messages each way, the automations that wrote to them and their tags. It searches by username and filters by tag and by automation. Each contact has a page with the same details and a link to the conversation.

**Tags** are free text chosen in the panel, at most 30 per installation and 10 per contact, up to 32 characters. They are added and removed on the contact's page and inside the conversation. Administrators and editors read contacts and change their tags; only administrators delete a contact or a tag, after asking. Deleting a person (from the contact or the conversation) takes everything the server keeps about them, in one go: their messages, tags and runs; their comments keep only a keyed hash in place of their id (so a comment Meta delivers again is still not answered twice), without text, name or error; what was still queued for them is not sent; their counted links, their rows among the people counted, the notifications still to deliver and their test-code tries go. The figures keep their totals.

Administrators can download the contacts that match the current filters as CSV, after a confirmation. The file holds the username, account, dates, message counts, automations and tags, never the text of a message; any cell that a spreadsheet would read as a formula starts with an apostrophe. Each download is written to the history with who made it.

What is stored, and for how long: the contact row the inbox already keeps, plus its tags. A contact is deleted when no message of theirs is left (`CONVERSATION_RETENTION_DAYS`), and its tags with it. `TAGGED_CONTACT_RETENTION_DAYS` (Ajustes → Registro) keeps a contact with tags longer, never more than 730 days after its last message. This is a list of people: the owner of the installation is responsible for having a reason to keep it.

### Triggers

Each automation has one trigger, picked in its form. Changing it takes out what that trigger cannot have (a public reply, posts to pick, once per post, keywords) and says why in one line; the server drops the same things from a form or a rules file.

| Trigger | Sets it off | Answer |
| --- | --- | --- |
| Comment | A comment with a keyword, on every post or on one | A private reply to the comment, and a public reply if you want |
| Live comment | A comment with a keyword on one of your live videos (`live_comments` field) | A private reply to the comment, only while the live video lasts. No public reply |
| Mention | Another account mentions yours in a post or a comment, not a story (`mentions` field) | In a comment on your post: a private reply to that comment. In a comment on another account's post: the automation's public reply under the comment, when it has one. In a post's caption there is nothing to answer: the log keeps it as such |
| Direct message | A direct message with a keyword. **Only when the person has never written before** turns it into a welcome | An ordinary message |
| Story reply | A reply to one of your stories, with a keyword or any reply | An ordinary message |
| Story mention | Someone mentions the account in their story | An ordinary message |

A mention's webhook names no author and no text (Meta's example has only `media_id`, and `comment_id` for a comment). ReplyBits reads the comment's author from Instagram before answering (as a comment the account is mentioned in, `mentioned_comment`); when Instagram does not let the account read that comment, the mention stays in the log as unanswered and nothing is sent.

Instagram only allows a private reply to a comment on the account's own posts. For a mention in a comment on another account's post Meta refuses it (`code 100`, "El comentario no es válido para una respuesta privada" in Spanish, seen in production), and the person's id is not one a message can go to either. So ReplyBits tries the private reply first, and when Meta refuses it with exactly that error it posts the automation's **public reply** under the comment instead, with `POST /<account id>/mentions` (`comment_id`, `media_id`, `message`). It is the field "Respuesta pública (cuando no se puede responder por privado)" of a mention automation, with weighted variants and `{username}` like a comment's public replies. The private reply is never tried again for that mention, a public reply Meta took is never posted again, and one that got no answer from Meta is kept as "may have been sent", as a message is. It counts as sent for the trigger, not against the hourly budget of private messages, and the log and the notification say it went in public. Without a public reply the mention stays in the log as unanswered, with why. Meta documents this endpoint for Facebook login tokens; that it works the same with Unified login (and on `graph.instagram.com` with Instagram login) is assumed until a real mention is answered. Instagram allows a private reply to a live comment only during the broadcast: after it, Meta refuses it and the log says so.

**Keywords and plurals.** "Count plurals" (off by default) makes each word of a keyword also match its plural with `-s` or `-es`, and a keyword written in plural its singular: `demo`/`demos`, `mes`/`meses`, `voz`/`voces`, `city`/`cities`, `box`/`boxes`. Spanish and English endings only, still whole words, accent and case free. Words of one or two letters never change (`no` never matches `nos`), and irregular plurals (`man`/`men`) are not known.

**The same person again.** The waiting days count one answer per person every N days, across posts. **Once per post** counts one answer per person and post instead: another post the same day is fine. Either way `PERSON_DAILY_CAP` still applies.

The answer to a message, a story reply or a mention goes inside Instagram's 24-hour window, through the same queue and hourly budget; one still queued when the window closes expires. A direct message automation does not fire while somebody answered that person by hand (from **Bandeja** or the Instagram app) in the last 24 hours: they expect a person. The waiting days per person count for every trigger, and no person gets more than `PERSON_DAILY_CAP` automated messages a day from one account (Ajustes → General, 5 by default): past it the run is logged as **Daily limit** and nothing is sent, which stops two automated accounts from answering each other for ever. A run set off by a message keeps no text in the log: the message is in the inbox, sealed. The summary's "what set them off" card, the automations list (column and filter) and the simulator know every trigger. Story mentions only arrive from public accounts or from private ones that follow you.

### Organising automations

**Automatizaciones** searches by name and filters by trigger, account and on or off; the filters stay in the address, so a filtered list can be bookmarked. **Duplicar** opens the form filled with a copy, switched off and named "<name> (copy)" (or "(copy 2)" and on), stored only when you create it. **Archivar** takes an automation out of the list and out of the matching: it never runs, and it keeps its name and its figures, which the summary marks as archived. The **Archivadas** tab lists them; **Recuperar** brings one back switched off. Deleting for good is only offered there, to administrators, after asking; its figures then stay as "no longer exists". Names are unique among archived automations too, so a restore never clashes. There are no folders: the filters by account and trigger do that job.

### Choosing the post

A comment automation answers on **every post**, on **these posts** or on **the next post I publish**. "The next post" is bound only by a comment with one of its keywords, and only once Instagram confirms the post belongs to the account and was published after the automation started waiting (`GET /<media id>?fields=id,timestamp,owner`); that comment is then answered. If the check cannot be made (no token, an error, no answer within 5 seconds) nothing is bound and the automation does not run; the log says why. An imported rules file never sets when an automation started waiting: it waits from the import. For "these posts" the form lists the account's latest 25 posts and reels as caption, type and date, each with a link to open it on Instagram, and several can be ticked; ids can also be typed, for older posts. The pictures are not shown: they live on Instagram's servers and the panel loads nothing from other sites. The list is asked for once every five minutes per account and never makes the form wait more than a moment: when Instagram does not answer in time, or refuses (Meta documents the caption for Facebook login only, so with some tokens the list comes without captions), the form says so and the id field does the job. When "the next post" is tied, every other automation waiting with that keyword is tied to it too; the history says so. A failed list is not asked again for a minute. A post nobody comments on with the keyword is never tied, which is harmless.

### Testing on the real account

The simulator never touches Instagram and dry run holds everything. To see an automation's message arrive on a phone, open the automation and press **Pedir un código de prueba**: a random three-digit code shows on the page for 15 minutes. Send it by private message to the account (to the automation's own account, if it has one) from any other Instagram account, and the automation answers that sender, **for real, even with dry run on and with the automation switched off**: this is the only path that sends while dry run is on, and the button says so. The first account that sends the code takes it: from any other account it counts as a wrong code. It works 3 times at most until it expires; asking for a new one cancels the old one. A test counts in the hourly budget, as Meta counts it, and none starts while less than a tenth of that budget is left. A comment automation's message goes as an ordinary direct message. A test is kept out of every figure, does not start the waiting days nor count against the daily cap, shows in the log as a test, and is written to the history with who asked for the code. Wrong codes are counted per sender: after 5 in 15 minutes that sender's codes are ignored until the 15 minutes are up. Editors may test too. It needs the `messages` webhook field, as the inbox does.

### Over the hourly limit

When a post takes off, the queue can grow faster than `HOURLY_BUDGET` lets it drain, and a comment at the back may wait until its 7 days run out. A comment automation can ask for help instead: tick **Pedir por respuesta pública que escriban por privado** in its form. Then, while an account is at its hourly budget, a comment of that automation that has waited more than `OVER_LIMIT_MINUTES` (Ajustes → General, 30 by default) gets a public reply under it asking the person to send the keyword by private message, and leaves the queue as **Se le pidió escribir**. Oldest first, at most `PUBLIC_REPLY_BUDGET` such replies per hour and account (20 by default): everybody sees them, and many identical ones look like spam. Past that budget, comments wait and expire as before.

The public reply is one of the texts written in the form, drawn by weight, or a default one in the panel's language; `{keyword}` becomes the automation's first keyword. A reply Meta refused, or that timed out, is never tried again and the comment stays queued.

If that person then sends one of the automation's keywords by private message within 7 days, the message runs **that** automation for them once, as a direct message, even though it is a comment automation and even when the account is still at its hourly budget: they started the conversation, so only Meta's own holds stop it. The automation must still be switched on and not archived; the daily cap per person counts as for any automated message; a conversation somebody answered by hand in the last 24 hours is left to them; a test code is a test and nothing else. This assumes Instagram gives the commenter and the person who writes the same id, which has to be checked on a real account. A second message with the keyword is an ordinary message. Nothing of this happens in dry run: nothing is sent, so the queue never reaches the budget.

**Resumen** gains a card with how many people were asked to write and how many then did, both counted on the day of the comment, and the log can filter by **Se le pidió escribir**.

### Automations as a file

Automations live in the panel. A `rules.json` is still read once on the first start, and the panel imports one at any time (**Automatizaciones → Importar**). Automations whose name already exists are left alone.

```json
{
  "rules": [
    {
      "name": "demo",
      "keywords": ["DEMO", "info"],
      "media_id": "all",
      "account_id": "all",
      "dm_text": ["Hi! Here is your link: https://example.com/demo", { "text": "Thanks! This is the link: https://example.com/demo", "weight": 3 }],
      "public_reply": ["Sent!", "Check your messages."],
      "cooldown_days": 30
    }
  ]
}
```

| Field | What it is |
| --- | --- |
| `name` | Unique name |
| `trigger` | Optional. `comment` (the default), `live_comment`, `dm`, `story_reply`, `story_mention` or `mention` |
| `first_only` | Optional, `dm` only. `true`: only someone's first direct message to the account |
| `any_reply` | Optional, `story_reply` only. `true`: any reply, without keywords |
| `keywords` | One or more words or phrases. Not for `story_mention` or `mention`, nor for `story_reply` with `any_reply` |
| `plurals` | Optional. `true`: each keyword also matches its plural (and a plural its singular). Off by default |
| `media_id` | `comment` only. The id of one post, or `"all"`. An automation for one post wins over one for all |
| `media_ids` | `comment` only. A list of post ids, instead of `media_id` |
| `media_mode` | Optional. `all`, `these` (the posts in `media_ids`) or `next` (the next post published) |
| `account_id` | The id of one connected account, or `"all"`. An automation for one account wins over one for all |
| `dm_text` | The private message, up to 1000 characters (`{username}` counts as 31). One text, or a list of texts and `{ "text", "weight" }` to draw from. `{username}` becomes the person's `@name` |
| `public_reply` | Optional, `comment` and `mention` only. Same shape as `dm_text`. For a `mention` it is only posted when Instagram allows no private reply (a mention on another account's post) |
| `over_limit` | Optional, `comment` only. `true`: over the hourly limit, ask in a public reply for a private message. See [Over the hourly limit](#over-the-hourly-limit) |
| `over_limit_variants` | Optional, with `over_limit`. The public reply, same shape as `dm_text`. Without it a default text is used |
| `cooldown_days` | Optional. One message per person and automation every N days. `0`: one per comment |
| `once_per_post` | Optional, `comment`, `live_comment` and `mention` only. `true`: one message per person and post, instead of `cooldown_days` |
| `enabled` | Optional. `false` switches it off |
| `track_clicks` | Optional. `true` counts the clicks on the links of its private message. See [Counting clicks](#counting-clicks) |

## The notification

With `NOTIFY_WEBHOOK_URL` set, each private reply (or each one a dry run would have sent) is followed by a `POST` like this:

```json
{
  "event": "reply.sent",
  "dry_run": false,
  "account": { "id": "17841400000000000", "username": "yourshop" },
  "rule": "demo",
  "trigger": "comment",
  "public_reply": false,
  "commenter": { "id": "1000000000000001", "username": "ana" },
  "comment": { "id": "17900000000000009", "text": "I want the demo" },
  "media_id": "17900000000000001",
  "commented_at": "2026-11-29T17:14:33.790Z",
  "replied_at": "2026-11-29T17:14:35.102Z"
}
```

`trigger` says what set the automation off: `comment`, `live_comment`, `mention`, `dm`, `story_reply` or `story_mention`. `public_reply` is `true` for a mention answered with a public reply under the comment instead of a private one (the Telegram message adds `Reply: public, under the comment`). A live comment or a mention carries its `comment` as a comment does. For `dm`, `story_reply` and `story_mention`, `comment` is `null`, `media_id` is `null`, `commenter` is the person who wrote and `commented_at` is when their message came in: the text of a message stays in the inbox. The Telegram message says `Trigger: dm` (or the other trigger) instead of the comment. It carries nothing beyond what Meta's webhook gave. Headers: `X-ReplyBits-Event`, `X-ReplyBits-Delivery`, `X-ReplyBits-Timestamp` (seconds) and `X-ReplyBits-Signature`, which is `sha256=` followed by the HMAC-SHA256 of `<timestamp>.<raw body>` with your secret. Check it before you trust the body, and refuse old timestamps:

```js
const expected = "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
const ok = timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
```

The same receiver gets the owner's [alerts](#alerts), with `X-ReplyBits-Event: alert.raised` or `alert.resolved`:

```json
{
  "event": "alert.raised",
  "alert": { "kind": "messaging_disabled", "state": "raised", "title": "...", "fix": "...", "started_at": "2026-12-04T10:00:00.000Z" },
  "account": { "id": "17841400000000000", "username": "yourshop" },
  "text": "Aviso: ..."
}
```

`kind` is one of `token_invalid`, `messaging_disabled`, `blocked`, `not_subscribed`, `queue_stuck`, `webhook_silent`, `token_refresh_failed`, `token_expiring`, `notify_failing` (never sent through itself) and `push_failing`; `account` is `null` for the ones about the whole service; `title`, `fix` and `text` are in the installation's language. Telegram gets `text`.

Answer with any `2xx`. Anything else is retried after 1, 2, 4, 8 and 16 minutes, then given up. [scripts/notify-receiver.js](scripts/notify-receiver.js) is a complete receiver to try it locally.

## Instagram's rules and limits

- **Private reply:** one per comment, up to 7 days after the comment. ReplyBits lets older ones expire. On a live video, only while it lasts.
- **Message, story reply or mention:** answered inside the 24 hours after the person's message. ReplyBits lets older ones expire.
- **After that message** nothing else can be sent until the person answers. ReplyBits sends a single message.
- **750 private replies per hour** and account. ReplyBits stops at `HOURLY_BUDGET` (700) and the rest wait in the queue, or get a public reply asking for a private message when their automation allows it. Meta's current pages on private replies and on replies to comments (`POST /<comment id>/replies`) give no hourly figure, so 750 is an assumption to check against the errors Meta returns.
- **New conversations** are capped as well. Past the cap Instagram refuses messages to people who never wrote to you. Those are retried every hour.
- **App rate limits:** when Meta says the app or the account is calling too much (codes 4, 17, 32, 80002, 80006, or an HTTP 429), that account stops for 5 minutes, then twice as long each time, up to an hour. The other accounts keep going.
- **A temporary block** (code 368, an action Meta considers abusive): that account stops for an hour, the log says so as an error, and the message is tried again after it.
- **Retries:** 2, 4, 8... minutes, capped at an hour, 12 tries at most, for timeouts (408), server errors and Meta's own transient errors. An answer that is not Meta's (a proxy's page, an error without Meta's code) is tried 3 times at most, and the log keeps the start of its text. A deleted comment is not retried.
- **Never twice:** an ordinary message (one set off by a message, a step, a reply typed in the inbox) that got no answer at all, or a gateway's 5xx without Meta's error, may have reached the person: it ends as "may have been sent" and is never sent again. So does any message that was on its way when the service stopped or crashed. A private reply to a comment keeps retrying, because Meta refuses a second one for the same comment.
- **An invalid token** stops that account, keeps its comments queued and shows in the panel and in `/healthz`. Connect the account again to fix it.
- **Your own comments** never count. Test from another account.

## Backups and restore

Everything lives in one SQLite file in the data folder: `replybits.sqlite` (`comenta-dm.sqlite` on an install from before the rename), in the `data` volume. Tokens, app secrets and push keys inside it are sealed with the secret key, which is **not** in the file: it is `REPLYBITS_SECRET_KEY`, or, without that variable, `/data/.secret_key`. A copy of the database is no use without its key, and the service refuses to start on a database its key does not open.

Do not copy the file while the service runs: it is in WAL mode, and a plain copy can miss what was written last. Take a copy with the command line instead; it works while the service runs, writes a consistent snapshot into a new file, opens it on its own and checks it (integrity, and that the current key opens it), and says where your key is:

```bash
docker compose exec replybits node src/cli.js backup /data/backup.sqlite
docker compose cp replybits:/data/backup.sqlite ./replybits-$(date +%F).sqlite
docker compose exec replybits rm /data/backup.sqlite
```

The copy never holds the key. Keep the key apart from the copies (a password manager is a good place). `--with-key` also writes it to `<file>.key`, readable by its owner only, for when you want both at once; move it away from the copy afterwards. Every night at 03:00, from the folder with `docker-compose.yml` (`crontab -e`):

```bash
0 3 * * * cd /srv/replybits && docker compose exec -T replybits node src/cli.js backup /data/backup.sqlite && docker compose cp replybits:/data/backup.sqlite ./backups/replybits-$(date +\%F).sqlite; docker compose exec -T replybits rm -f /data/backup.sqlite
```

To restore, stop the service, put the copy in place of the database (and drop the old `-wal` and `-shm` files, if any), and start it with the same key:

```bash
docker compose stop replybits
docker compose run --rm --no-deps -v "$PWD/replybits-2026-11-30.sqlite:/restore.sqlite:ro" replybits \
  sh -c 'rm -f /data/replybits.sqlite-wal /data/replybits.sqlite-shm && cp /restore.sqlite /data/replybits.sqlite'
docker compose up -d
```

With the key in `/data/.secret_key`, a restore onto a new server needs that file back in the volume too (or its value in `REPLYBITS_SECRET_KEY`). With another key the service stops at start with "the secret key does not open this database" and changes nothing. A copy taken before an upgrade is the way back to the earlier version: the image tag in `docker-compose.yml` (`pepebits/replybits:1.5`) moves only within 1.5.x, so a new minor version is a change you make on purpose.

### The schema and going back

Since 1.5.0 the database says which schema wrote it (`PRAGMA user_version`; 1.5.0 writes 1, every release before it left 0). On start:

- **A database from an older release** is copied, as it is, next to it before anything changes (`replybits.pre-schema-1-2026-12-04T10-00-00Z.sqlite` in `/data`); only the newest three such copies are kept. The log says `schema` `migrated`, with the copy's path.
- **A database from a newer release** is refused: the service stops at once with "the database was written by a newer release of ReplyBits (schema N, this release knows up to M)" and changes nothing. Start the newer release again, or go back with the copy taken before that upgrade: stop the service, put the copy in place of the database as in the restore above, and start the older image. Releases before 1.5.0 do not read the schema, so they cannot refuse a newer file: go back to one of them only with such a copy.

## Security notes

- Webhooks without a valid `X-Hub-Signature-256` from one of your apps get a `401` and nothing else happens. A delivery signed by one app is ignored for accounts connected through another.
- A signed-in session can change where notifications and error reports are sent, and the server will call whatever address it is given. Keep the panel behind HTTPS and sign out on shared computers.
- The panel: users with two roles, checked on the server for every page; passwords kept as scrypt hashes; an optional second step with an authenticator app per user; sessions in the database behind an `HttpOnly` cookie (`__Host-` over HTTPS), a CSRF token on every write, locks on failed sign-ins, recovery codes kept as keyed hashes, a strict Content-Security-Policy and no third-party requests.
- Account tokens, app secrets and the secrets set in the panel are sealed with AES-256-GCM. The key is `REPLYBITS_SECRET_KEY`. Without that variable a key is made and kept in the data folder (`.secret_key`), which protects nothing if the whole folder is copied: the panel warns about it. To move to the variable, copy that file's content into `REPLYBITS_SECRET_KEY` (`docker compose exec replybits cat /data/.secret_key`), restart, and delete the file. Keep the key outside the server too, because without it the database cannot be read.
- **Ajustes → Historial** (administrators only) records what was changed, by whom and from which address, never the values. It keeps 180 days: at most the last 2000 changes (users, roles, passwords, second steps, settings, apps), and apart from them the last 1000 sign-ins, locks and automation edits, so a flood of those never pushes the changes out.
- **Behind a reverse proxy, set `TRUST_PROXY=true`.** Without it every visitor counts as one address: five wrong passwords for a name lock that name for everyone, and twenty from anyone lock sign-in for everyone, for 15 minutes. The service logs a warning, and shows one on **Ajustes → General**, when it sees `X-Forwarded-For` without it. Behind Cloudflare see [Behind Cloudflare](#behind-cloudflare); **Ajustes → General** shows the address the server sees for you and where it came from.
- The log keeps `LOG_RETENTION_DAYS` days. Deleted rows are overwritten in the database file (`secure_delete`), and the write-ahead log is reset after each clean-up, so they do not linger in free pages.
- Browser notifications go to the push service each browser names (only `http(s)` addresses, no redirects followed, a 10-second limit), encrypted end to end; their addresses and keys are sealed in the database. A signed-in user can only add or remove their own.
- The image runs as a non-root user and works with a read-only root filesystem.

## Development

```bash
npm test                       # node:test, no dependencies to install
docker build -t replybits .    # the image
```

A version tag on `main` (`git tag -a v1.2.3`) runs the tests, builds the image and starts it (it must answer `/healthz`), then publishes `pepebits/replybits:1.2.3` and `:1.2`, and `:latest` only when it is the highest version, and announces the release. The notes come from the version's section in `CHANGELOG.md`, read at the tag. Every action is pinned by its commit (the version is in a comment beside it, and Dependabot proposes updates); the announcement gets only its Telegram secrets. `test/fixtures/*.sqlite` are databases written by earlier releases, made with `scripts/migration-fixture.js`; add one for each release that changes the schema.

## License

[MIT](LICENSE)
