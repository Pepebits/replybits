# Setting up the Meta app

[En español](meta-setup.es.md)

ReplyBits talks to Instagram through an app that you create in your own Meta developer account. Nobody else sees your data and there is no App Review for your own accounts. Allow half an hour the first time.

Meta renames and moves things often. If a name here is not on your screen, look for the closest one on the same page.

## Before you start

- A professional Instagram account (Business or Creator).
- A Facebook profile, and a **business portfolio** that owns that Instagram account.
- ReplyBits already running at `https://YOUR-DOMAIN` with HTTPS, with `PANEL_PASSWORD` set. Meta calls the webhook to check it, so the service has to be reachable first. `DRY_RUN=true` is fine.

## 1. Put your Facebook profile and the Instagram account in the same portfolio

Open [business.facebook.com/settings](https://business.facebook.com/settings) and choose the portfolio that owns the Instagram account.

1. **Users → People:** your Facebook profile has to be listed, with full control. Add it if it is not.
2. **Accounts → Instagram accounts:** the Instagram account has to be listed. Add it if it is not.

> **Pitfall: the wrong portfolio.** If you have more than one portfolio, everything below has to happen in the one that owns the Instagram account. An app created in another portfolio will not be offered that account, and nothing on screen tells you why.

## 2. Create the app

1. Go to [developers.facebook.com/apps](https://developers.facebook.com/apps) with that Facebook profile. Register as a developer if asked.
2. **Create app** → use case **Manage messaging & content on Instagram**.
3. When it asks for a business portfolio, choose **the one that owns the Instagram account**. This cannot be changed easily afterwards.
4. Finish creating the app.

## 3. Basic settings

**App settings → Basic:**

- App domain: `YOUR-DOMAIN`.
- Privacy policy URL, terms of service URL and data deletion URL: pages of your own site.
- A category.

Copy the **App ID** and the **App secret**. They go either in your `.env` (`META_APP_ID`, `META_APP_SECRET`) or in the panel, under **Ajustes → Apps de Meta → Añadir app**.

> **Pitfall: Enter saves the form.** In this form the Enter key saves and reloads the page, even halfway through a field. Fill it in with the mouse or Tab, and check every field again after each save.

## 4. The login configuration

In the app dashboard: **Use cases → Customize** (on the Instagram use case) **→ API setup with Unified login**.

1. **Create new configuration → Create from template.**
2. Assets: keep **Instagram accounts**. Remove **Pages** and **Ad accounts**.
3. Permissions: `business_management`, `instagram_basic`, `instagram_manage_comments`, `instagram_manage_messages`. `instagram_basic` also lets the automation form list the account's latest posts (`GET /<account>/media`); if Meta refuses that list, the form asks for post ids instead.
4. Save, and copy the **Configuration ID** to `META_LOGIN_CONFIG_ID`, or to the **Id de la configuración de inicio de sesión** field of the app in the panel.
5. Under **Register a new redirect URL** add `https://YOUR-DOMAIN/auth/callback` and save.

> **Pitfall: Pages in the configuration.** If the configuration asks for Pages, the login dialog only offers to create a Facebook Page and never shows your Instagram account. Take Pages out of the configuration: the Instagram account connects without one.

Restart ReplyBits so it reads the new values:

```bash
docker compose up -d --force-recreate
```

## 5. Publish the app

**Publish** in the left menu, then **Publish** again. This is Live mode. Until then Instagram only delivers events from accounts that have a role in the app. Your own accounts need no App Review.

## 6. The webhook

Make up the verify token if you have not yet (`openssl rand -hex 16`). It is `META_VERIFY_TOKEN` in `.env` (restart after changing it) or the **Token de verificación** field of the app in the panel. Then choose one:

- From the panel: **Ajustes → Apps de Meta**, the app's **Webhook** card, **Set up** (it asks first). The card also shows the callback URL and the verify token with copy buttons, the fields to tick, when Meta last checked the address and the last delivery, and **Check** reads what Meta has (`GET /<app id>/subscriptions`) and lists the active and missing fields.
- From the server:
  ```bash
  docker compose exec replybits node src/cli.js set-webhook
  ```
- By hand: **API setup with Unified login → Configure webhooks**. Callback URL `https://YOUR-DOMAIN/webhook`, your verify token, **Verify and save**, and switch on these fields:

  | Field | What for |
  | --- | --- |
  | `comments` | The automations: comments with a keyword |
  | `live_comments` | Automations for comments on your live videos |
  | `mentions` | Automations for mentions of the account in someone's post or comment |
  | `messages` | **Bandeja**: direct messages people send to the account, story replies and story mentions. Also the automations set off by a direct message, a story reply or a mention |
  | `message_echoes` | **Bandeja**: messages the account sends, also those typed in the Instagram app |
  | `messaging_seen` | Read receipts: the "seen, at least" figure |
  | `messaging_postbacks` | Buttons people tap (icebreakers), shown in the conversation |
  | `message_reactions` | Reactions to a message (a heart on your reply), shown beside it in the conversation |
  | `message_edit` | A message the person edited: the conversation shows the new text, marked as edited |

  `set-webhook` (and **Set up**) asks for the nine. When Meta refuses a field and names it, the next try leaves out only that one; `live_comments` and `mentions` are tried with each set, so one Meta refuses never takes the other away. Meta's table has no separate `mentions` field for Instagram login (there, mentions come inside `comments`), so such an app may refuse it. Meta does not let every app type have `message_echoes` (an app made for Instagram API with Instagram login refuses it), so it then asks for the other eight, and without reactions and edits after that, and says what it set. Without `message_echoes` what you type in the Instagram app reaches the inbox through the sync instead, a few minutes later (see **Replies from the Instagram app** in the README). Each account is then subscribed to the same fields except `message_echoes`, which Meta does not take for an account (`subscribed_apps`), and **Cuentas** says when one has the messages without reactions or edits. Meta lists `message_reactions` among the Instagram webhook fields and shows a `message_edit` payload, but does not list `message_edit` as a field to tick: if the dashboard does not offer it, leave it out. Without `messages` and the three after it the comment automations work, the inbox stays empty and the other triggers never fire; **Cuentas** says which accounts only get comments. Without `live_comments` or `mentions` only the automations of those triggers never fire: **Check** lists them apart, **Cuentas** says "Without live_comments" (or `mentions`), and an alert says so while an automation that needs one is on.

  **Replies up to 7 days (human agent).** The inbox can reply between 24 hours and 7 days after a person's last message, tagged as human agent, only for answers typed by a person. Meta requires the **Human Agent** feature to be approved for the app (App Review, with business verification). **Ajustes → General → Respuestas hasta 7 días** is on by default; if your app does not have the feature, the first such reply is refused and the setting switches itself off with Meta's answer on that page.

  Story mentions only arrive from public accounts, or from private ones that follow yours (Meta's rule). Mentions in a post or a comment are another trigger, **Mention**, from the `mentions` field: a mention in a comment on your post gets a private reply to that comment, one in a comment on another account's post gets the automation's public reply under the comment (Instagram allows no private reply there, `POST /<account id>/mentions`), and one in a post's caption has nothing to answer and only stays in the log. Their webhook carries no author, so ReplyBits reads the comment from Instagram first (`mentioned_comment`). A private reply to a live comment is only allowed while the live video lasts. Both, and the public reply to a mention, need the comment permissions (`instagram_manage_comments`, or `instagram_business_manage_comments` with Instagram login), which the setup already asks for: nothing new to approve. Answering a message, a story reply or a mention needs the `instagram_manage_messages` permission (`instagram_business_manage_messages` with Instagram login), as the inbox does.

## 7. Connect the Instagram account

1. Open `https://YOUR-DOMAIN/panel`, sign in, and go to **Cuentas → Conectar una cuenta**.
2. Click **Abrir el login de Meta**. The link is valid for 15 minutes.
3. In Meta's dialog, check the portfolio first, then choose the Instagram account and accept.
4. Meta sends you back to `https://YOUR-DOMAIN/auth/callback`, and the page says which accounts were connected. Each one is subscribed to those fields by itself; an account whose app does not have the message fields on yet is subscribed to `comments` alone, and **Cuentas** says so. The service asks again at every start until it gets them all.

> **Pitfall: the dialog preselects another portfolio.** Meta's dialog often opens with a different portfolio selected. Change it to the one that owns the Instagram account before anything else, or the account will not be in the list.

> **Pitfall: the page you come back to does not load.** The return from Meta goes through your browser. If your network cannot reach the service (a company or school network that blocks it, a domain that only resolves elsewhere), the browser shows an error. The code is still good: copy the whole address from the address bar, it starts with `https://YOUR-DOMAIN/auth/callback?code=`, and paste it into **Cuentas → Dirección de vuelta** from a network that does reach the panel. It works once and for 15 minutes.

To add another Instagram account later, repeat this step. One login can share several accounts at once.

### A second Meta app

When an Instagram account cannot go through your first app, for example because it belongs to another business portfolio, give it an app of its own. Do steps 1 to 6 again for it and add it under **Ajustes → Apps de Meta → Añadir app** with its own App ID, secret, verify token and Configuration ID. It uses the same webhook address and the same return address as the first one. **Cuentas** then shows one login button per app: use the one of the app that owns the account.

## 8. Try it

1. Create an automation under **Automatizaciones**, or try your keyword in **Simulador**.
2. From **another** Instagram account, comment the keyword on one of your posts. Your own comments are never answered.
3. **Registro** shows the comment within seconds, with the decision. With `DRY_RUN=true` it says *Simulado*.
4. Set `DRY_RUN=false`, recreate the container, and comment again from the other account.

## If something goes wrong

| What you see | What to check |
| --- | --- |
| **Bandeja** stays empty, **Cuentas** says "Solo comentarios" | The `messages` fields are not on in the app's webhook: switch them on and restart the service |
| Nothing arrives in **Registro** | The app is not published, the webhook does not point at your domain, or the `comments` field is off |
| The log says `bad_signature` | None of the apps under **Ajustes → Apps de Meta** has the secret of the app that sends the webhook |
| Meta's dialog does not list the Instagram account | Wrong portfolio selected, the account is not in the app's portfolio, or the configuration still asks for Pages |
| Meta's dialog only offers to create a Page | Remove Pages from the login configuration |
| "Esa cuenta de Instagram es personal" | The account is personal. The page shows the four steps in the Instagram app to switch it to professional (business or creator); then connect it again |
| Automations for live videos or mentions never fire | `live_comments` or `mentions` is not on: **Ajustes → Apps de Meta → Check** lists them under "Missing for live videos and mentions". Tick them, then **Subscribe again** in **Cuentas** |
| "El enlace caducó o ya se usó" | Open the login link again: each one works once, for 15 minutes |
| Token state **No válido** | The token was revoked or expired. Connect the account again |
| Meta refuses the webhook | The service is not reachable over HTTPS, or the verify token of the app (in the panel or in `.env`) is not the one you typed |

`curl -s 127.0.0.1:8787/healthz` on the server shows the state of every account, the queue and the time of the last webhook.

### Older apps with Instagram login

An app that still offers **API setup with Instagram login** gives you a token directly. Put it in `IG_ACCESS_TOKEN` and the account's id in `IG_ACCOUNT_ID` before the first start. That token lasts 60 days and ReplyBits renews it by itself.
