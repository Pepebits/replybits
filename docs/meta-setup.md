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

Copy the **App ID** to `META_APP_ID` and the **App secret** to `META_APP_SECRET` in your `.env`.

> **Pitfall: Enter saves the form.** In this form the Enter key saves and reloads the page, even halfway through a field. Fill it in with the mouse or Tab, and check every field again after each save.

## 4. The login configuration

In the app dashboard: **Use cases → Customize** (on the Instagram use case) **→ API setup with Unified login**.

1. **Create new configuration → Create from template.**
2. Assets: keep **Instagram accounts**. Remove **Pages** and **Ad accounts**.
3. Permissions: `business_management`, `instagram_basic`, `instagram_manage_comments`, `instagram_manage_messages`.
4. Save, and copy the **Configuration ID** to `META_LOGIN_CONFIG_ID`.
5. Under **Register a new redirect URL** add `https://YOUR-DOMAIN/auth/callback` and save.

> **Pitfall: Pages in the configuration.** If the configuration asks for Pages, the login dialog only offers to create a Facebook Page and never shows your Instagram account. Take Pages out of the configuration: the Instagram account connects without one.

Restart ReplyBits so it reads the new values:

```bash
docker compose up -d --force-recreate
```

## 5. Publish the app

**Publish** in the left menu, then **Publish** again. This is Live mode. Until then Instagram only delivers events from accounts that have a role in the app. Your own accounts need no App Review.

## 6. The webhook

Make up `META_VERIFY_TOKEN` if you have not yet (`openssl rand -hex 16`), restart, and choose one:

- From the server:
  ```bash
  docker compose exec replybits node src/cli.js set-webhook
  ```
- By hand: **API setup with Unified login → Configure webhooks**. Callback URL `https://YOUR-DOMAIN/webhook`, your verify token, **Verify and save**, and switch on the `comments` field.

## 7. Connect the Instagram account

1. Open `https://YOUR-DOMAIN/panel`, sign in, and go to **Cuentas → Conectar una cuenta**.
2. Click **Abrir el login de Meta**. The link is valid for 15 minutes.
3. In Meta's dialog, check the portfolio first, then choose the Instagram account and accept.
4. Meta sends you back to `https://YOUR-DOMAIN/auth/callback`, and the page says which accounts were connected. Each one is subscribed to `comments` by itself.

> **Pitfall: the dialog preselects another portfolio.** Meta's dialog often opens with a different portfolio selected. Change it to the one that owns the Instagram account before anything else, or the account will not be in the list.

> **Pitfall: the page you come back to does not load.** The return from Meta goes through your browser. If your network cannot reach the service (a company or school network that blocks it, a domain that only resolves elsewhere), the browser shows an error. The code is still good: copy the whole address from the address bar, it starts with `https://YOUR-DOMAIN/auth/callback?code=`, and paste it into **Cuentas → Dirección de vuelta** from a network that does reach the panel. It works once and for 15 minutes.

To add another Instagram account later, repeat this step. One login can share several accounts at once.

## 8. Try it

1. Create a rule under **Reglas**, or try your keyword in **Simulador**.
2. From **another** Instagram account, comment the keyword on one of your posts. Your own comments are never answered.
3. **Registro** shows the comment within seconds, with the decision. With `DRY_RUN=true` it says *Simulado*.
4. Set `DRY_RUN=false`, recreate the container, and comment again from the other account.

## If something goes wrong

| What you see | What to check |
| --- | --- |
| Nothing arrives in **Registro** | The app is not published, the webhook does not point at your domain, or the `comments` field is off |
| The log says `bad_signature` | `META_APP_SECRET` is not the secret of the app that sends the webhook |
| Meta's dialog does not list the Instagram account | Wrong portfolio selected, the account is not in the app's portfolio, or the configuration still asks for Pages |
| Meta's dialog only offers to create a Page | Remove Pages from the login configuration |
| "El enlace caducó o ya se usó" | Open the login link again: each one works once, for 15 minutes |
| Token state **No válido** | The token was revoked or expired. Connect the account again |
| Meta refuses the webhook | The service is not reachable over HTTPS, or `META_VERIFY_TOKEN` in `.env` is not the one you typed |

`curl -s 127.0.0.1:8787/healthz` on the server shows the state of every account, the queue and the time of the last webhook.

### Older apps with Instagram login

An app that still offers **API setup with Instagram login** gives you a token directly. Put it in `IG_ACCESS_TOKEN` and the account's id in `IG_ACCOUNT_ID` before the first start. That token lasts 60 days and ReplyBits renews it by itself.
