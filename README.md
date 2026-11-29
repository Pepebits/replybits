<p align="center"><img src="docs/banner.png" alt="ReplyBits" width="720"></p>

Someone comments a keyword on a post or reel of your professional Instagram account and gets one private message with your link. ReplyBits is a small service you host yourself: one Node 22 process, no dependencies, SQLite, the official Instagram API, and a web panel.

<p align="center"><img src="docs/screenshots/02-summary.jpg" alt="The panel's summary page" width="720"></p>

## What it does

- **Keyword rules.** A rule has one or more keywords, a private message and, if you want, a public reply under the comment. The keyword has to appear as a whole word, whatever the case or the accents: `demo`, `Démo!!` and `I want the DEMO` match, `demos` does not.
- **Several messages per rule.** Give a rule more than one private message or public reply and one is drawn at random for each comment. A weight changes the odds: weights 3 and 1 send the first one three times out of four.
- **Several Instagram accounts** in one install. A rule applies to one account or to all of them. Each account has its own token, its own hourly budget and its own state.
- **A web panel** behind a password: accounts, rules, a log of comments and decisions with filters, four numbers (comments, replies sent, failures, queue), and a simulator that runs a comment you type through the rules without sending anything.
- **A notification** to your own URL (signed) or to Telegram each time a private reply goes out.
- **Careful sending.** Each comment is stored before Meta gets its `200`, so a redelivered webhook never sends twice. A queue in SQLite retries with backoff, respects Instagram's limits and survives restarts. Tokens never reach the logs.

It never answers the account's own comments.

## Quick start

You need Docker, a domain with HTTPS in front of the service, and a Meta app. The Meta part takes the longest: follow [docs/meta-setup.md](docs/meta-setup.md) ([en español](docs/meta-setup.es.md)).

```bash
curl -O https://raw.githubusercontent.com/Pepebits/replybits/main/docker-compose.yml
curl -o .env https://raw.githubusercontent.com/Pepebits/replybits/main/.env.example
```

Fill in `.env` (at least `META_APP_SECRET`, `META_VERIFY_TOKEN`, `PUBLIC_URL` and `PANEL_PASSWORD`), keep `DRY_RUN=true` for the first run, then:

```bash
docker compose up -d
```

The container listens on `127.0.0.1:8787` only. Put your reverse proxy in front of it. With Caddy:

```caddy
replybits.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Open `https://replybits.example.com/panel`, sign in, connect your Instagram account under **Cuentas** and create a rule under **Reglas**. Comment the keyword from another account: the log shows the comment and what would have been sent. When that looks right, set `DRY_RUN=false` and run `docker compose up -d --force-recreate`.

`/healthz` reports the state of every account. Leave it out of the proxy if you do not want it public: only `/webhook`, `/auth/callback` and `/panel` have to be reachable.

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

Everything is an environment variable. Secrets are never logged.

| Variable | Default | What it is |
| --- | --- | --- |
| `META_APP_SECRET` | required | The app secret. Checks the signature of every webhook |
| `META_VERIFY_TOKEN` | required | A random string you make up. Meta sends it back when it checks the webhook |
| `META_APP_ID` | | The app id. Needed to connect accounts |
| `META_LOGIN_CONFIG_ID` | | The Configuration ID of the Unified login configuration. Needed to connect accounts |
| `PUBLIC_URL` | | The public address of the service, without a trailing slash |
| `PANEL_PASSWORD` | | The panel's password, 12 characters or more. Without it the panel is off |
| `DRY_RUN` | `false` | `true` logs what would be sent and sends nothing |
| `PORT` | `8787` | Port to listen on |
| `DATA_DIR` | `./data` | Where the SQLite database lives (`/data` in the image) |
| `HOURLY_BUDGET` | `700` | Private replies per hour and account. Instagram allows 750 |
| `LOG_RETENTION_DAYS` | `30` | Days the comment text and usernames stay in the log |
| `TRUST_PROXY` | `false` | `true` behind a proxy that sets `X-Forwarded-For`, so the login limit counts per visitor |
| `NOTIFY_WEBHOOK_URL` | | Where to POST a notification for each private reply |
| `NOTIFY_WEBHOOK_SECRET` | | Signs the notification. Required with the URL |
| `NOTIFY_TELEGRAM_BOT_TOKEN`, `NOTIFY_TELEGRAM_CHAT_ID` | | A short Telegram message for each private reply |
| `NOTIFY_MAX_ATTEMPTS` | `6` | Tries per notification |
| `SEND_GAP_MS` | `1000` | Pause between two sends |
| `MAX_ATTEMPTS` | `12` | Tries per private reply |
| `GRAPH_VERSION` | `v26.0` | Version of Meta's API |
| `IG_ACCOUNT_ID`, `IG_ACCESS_TOKEN` | | Single-account setup: read once, on the first start, to create the first account |
| `RULES_FILE` | `./rules.json` | Imported once when the database has no rules |

### Rules as a file

Rules live in the panel. A `rules.json` is still read once on the first start, and the panel imports one at any time (**Reglas → Importar**). Rules whose name already exists are left alone.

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
| `keywords` | One or more words or phrases |
| `media_id` | The id of one post, or `"all"`. A rule for one post wins over a rule for all |
| `account_id` | The id of one connected account, or `"all"`. A rule for one account wins over a rule for all |
| `dm_text` | The private message, up to 1000 characters. One text, or a list of texts and `{ "text", "weight" }` to draw from |
| `public_reply` | Optional. Same shape as `dm_text` |
| `cooldown_days` | Optional. One message per person and rule every N days. `0`: one per comment |
| `enabled` | Optional. `false` switches it off |

## The notification

With `NOTIFY_WEBHOOK_URL` set, each private reply (or each one a dry run would have sent) is followed by a `POST` like this:

```json
{
  "event": "reply.sent",
  "dry_run": false,
  "account": { "id": "17841400000000000", "username": "yourshop" },
  "rule": "demo",
  "commenter": { "id": "1000000000000001", "username": "ana" },
  "comment": { "id": "17900000000000009", "text": "I want the demo" },
  "media_id": "17900000000000001",
  "commented_at": "2026-11-29T17:14:33.790Z",
  "replied_at": "2026-11-29T17:14:35.102Z"
}
```

It carries nothing beyond what Meta's webhook gave. Headers: `X-ReplyBits-Event`, `X-ReplyBits-Delivery`, `X-ReplyBits-Timestamp` (seconds) and `X-ReplyBits-Signature`, which is `sha256=` followed by the HMAC-SHA256 of `<timestamp>.<raw body>` with your secret. Check it before you trust the body, and refuse old timestamps:

```js
const expected = "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
const ok = timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
```

Answer with any `2xx`. Anything else is retried after 1, 2, 4, 8 and 16 minutes, then given up. [scripts/notify-receiver.js](scripts/notify-receiver.js) is a complete receiver to try it locally.

## Instagram's rules and limits

- **Private reply:** one per comment, up to 7 days after the comment. ReplyBits lets older ones expire.
- **After that message** nothing else can be sent until the person answers. ReplyBits sends a single message.
- **750 private replies per hour** and account. ReplyBits stops at `HOURLY_BUDGET` (700) and the rest wait in the queue.
- **New conversations** are capped as well. Past the cap Instagram refuses messages to people who never wrote to you. Those are retried every hour.
- **App rate limits:** when Meta says the app or the account is calling too much, that account stops for 5 minutes, then twice as long each time, up to an hour. The other accounts keep going.
- **Retries:** 2, 4, 8... minutes, capped at an hour, 12 tries at most. A deleted comment is not retried.
- **An invalid token** stops that account, keeps its comments queued and shows in the panel and in `/healthz`. Connect the account again to fix it.
- **Your own comments** never count. Test from another account.

## Security notes

- Webhooks without a valid `X-Hub-Signature-256` get a `401` and nothing else happens.
- The panel: one password, a signed `HttpOnly` session cookie (`__Host-` over HTTPS), a CSRF token on every write, five wrong passwords per visitor every 15 minutes, a strict Content-Security-Policy and no third-party requests.
- Account tokens are stored unencrypted in the SQLite file, in the `data` volume. Protect that volume like you protect `.env`.
- The image runs as a non-root user and works with a read-only root filesystem.

## Development

```bash
npm test                       # node:test, no dependencies to install
docker build -t replybits .    # the image
```

A version tag (`git tag -a v1.2.3`) runs the tests, publishes `pepebits/replybits:1.2.3`, `:1.2` and `:latest`, and announces the release. The tag's message is the release notes.

## License

[MIT](LICENSE)
