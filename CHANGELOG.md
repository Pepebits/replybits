# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.8.1] - 2026-12-05

### Fixed
- **The home screen icon is the real logo.** Added to an iPhone's home screen the panel showed a plain "R", because
  iPhone and iPad only take a PNG icon. The panel now offers `apple-touch-icon.png` (180 px) and 192 and 512 px PNG
  icons in its manifest, drawn from the same logo by `scripts/make-icons.js`.
- Opened from the home screen on a phone, the menu keeps some room under the status bar.
- The hint under a checkbox, such as the one about notification previews, sits a little below its words and lines up
  with them instead of touching the box.

## [1.8.0] - 2026-12-05

### Added
- **Mentions on other accounts' posts get a public reply.** Instagram only allows a private reply to a comment on the
  account's own posts, and refuses it for a mention in a comment on another account's post ("El comentario no es
  válido para una respuesta privada"). The private reply is still tried first. When Meta refuses it with that error,
  the automation's public reply goes under the comment through the mentions endpoint (`POST /<account id>/mentions`)
  and the mention counts as sent. The private reply is never tried again for it, a public reply Meta took is never
  posted again, and one with no answer from Meta is kept as "may have been sent".
- A mention automation has a field **Respuesta pública (cuando no se puede responder por privado)**, with weighted
  variants and `{username}`, as a comment's public replies. The rules file takes it as `public_reply` (or
  `public_variants`), the preview shows both cases and the simulator asks where the mention is.
- The notification carries `public_reply` (`true` for such a reply), and Telegram says so.

### Changed
- Meta's refusal reads as a plain cause in the log: "Instagram no deja responder por privado a una mención en la
  publicación de otra cuenta". A mention answered in public says so in its row, and one whose automation has no public
  reply stays unanswered with that note, not as a failure.
- A mention answered in public does not count against the hourly budget of private messages.

### Upgrade
- The database goes to schema 4 (two columns for comments). On the first start a copy is kept next to it, as in
  1.5.0.
- To answer mentions on other accounts' posts, give the mention automation a public reply. No new permission: it uses
  the comment permission the login already asks for.

## [1.7.1] - 2026-12-05

### Fixed
- **Mentions in comments on other accounts' posts are answered.** Instagram does not let the account read such a
  comment by its id, so the mention was left as "comment_unreadable". The comment is now read as one the account is
  mentioned in (`mentioned_comment`), which gives its author, and the private reply goes out. Reading by id stays for
  comments on the account's own posts.

## [1.7.0] - 2026-12-05

### Added
- **Replies from the Instagram app reach the inbox.** Meta does not offer `message_echoes` to apps on Instagram login
  or Unified login, so what the owner types in the app never came by webhook. A sync now reads the conversations Meta
  changed lately (Conversations API) every 5 minutes and stores what the account sent that is not here yet, labelled
  "Desde la app de Instagram", with its real time. A message the webhook missed is stored too, without setting off an
  automation or a browser notification. It only reads and never sends, so it also runs in dry run.
- A reply from the app counts as answered by hand from its real time: it stops the person's runs started before it,
  keeps direct message automations quiet for 24 hours and marks what the person wrote up to then as read.
- **Respuestas desde la app de Instagram** under Ajustes → General: on or off, and the interval (2 to 60 minutes).
  `APP_SYNC` and `APP_SYNC_MINUTES` set where they start.
- Cuentas: a "Mensajes de la app" column with the last sync, why the last one failed, and **Sincronizar ahora**
  (administrators).
- An alert, for administrators, when the sync fails three times in a row or Meta refuses its permission or token, with
  the cause in plain words. It resolves itself on the next sync that works.

### Changed
- Nothing is stored twice: a message is matched by Meta's id, whether it was sent from here, by an automation or came
  as an echo. A reply sent from here whose id was never kept is matched by its text and time, and one kept as "may have
  been sent" that Meta shows is marked sent (never sent again).
- The webhook check in Ajustes no longer says that without `message_echoes` the app's messages stay out of the inbox.

### Upgrade
- The database goes to schema 3 (five columns for accounts, one for messages). On the first start a copy is kept next
  to it, as in 1.5.0.
- No change in Meta: the sync uses `instagram_business_manage_messages` (or `instagram_manage_messages`), which the
  inbox already needs. Each read makes a few calls per account, inside Meta's 2 calls a second for this API.
- Meta gives only the 20 most recent messages of a conversation, and a reply shows up to the interval late. The first
  read of each account looks back one day.

## [1.6.0] - 2026-12-04

### Added
- **Live comment trigger.** A keyword in a comment on one of your live videos (`live_comments` webhook field) gets a
  private reply, never a public one, and only while the live video lasts (Meta refuses it after). The notification says
  `trigger: "live_comment"` and carries the comment.
- **Mention trigger.** Another account mentions yours in a post or a comment (`mentions` webhook field), apart from the
  story mention. In a comment it gets a private reply to that comment, its author read from Instagram since the webhook
  has none. In a post's caption there is nothing to answer: the log keeps it as "Mención en una publicación" and
  nothing is sent. To be confirmed with a real mention.
- **Count plurals**, per automation and off by default: each keyword also matches its plural with `-s` or `-es` (and a
  keyword in plural its singular), Spanish and English endings only. `mes`/`meses`, `voz`/`voces`, `city`/`cities`.
  Words of one or two letters never change. Rules file field `plurals`.
- **`{username}`** in a private message, a public reply, the over-limit reply and every step's message: the person's
  `@name`, or taken out with the space or comma beside it when Meta did not send it. It counts as 31 characters
  toward the limits. The simulator fills it with a name you type or an example.
- **Once per post**, a choice next to the waiting days: one answer per person and post, another post the same day is
  fine, and `PERSON_DAILY_CAP` still counts. Rules file field `once_per_post`.
- **"Así lo verá la persona"**, a preview beside the automation form and the new automation's first step: the comment,
  the public reply under it and the private message with its first button, updated as you type. Without the page's
  script it shows what is saved.
- **Personal accounts.** Connecting one shows the four steps in the Instagram app to switch it to professional instead
  of Meta's error. An account that turns personal later raises an alert with the same steps in Cuentas.
- An alert when an automation for live comments or mentions is on and its account lacks that webhook field.

### Changed
- Changing an automation's trigger takes out what it cannot have (a public reply, posts, once per post, keywords) and
  says why in one line, read out once. The server drops the same things from any form and from a rules file.
- Subscribing an account or an app: when Meta refuses a field and names it, only that field is left out of the next
  try. `live_comments` and `mentions` are tried with every set, so one refused never takes the other away.
- Ajustes → Apps de Meta → Comprobar lists `live_comments` and `mentions` apart, under "Faltan para directos y
  menciones". Cuentas says when an account is without one of them.
- The Telegram notification says the trigger of a live comment or a mention as well as the comment.

### Upgrade
- The database goes to schema 2 (two columns for automations). On the first start a copy is kept next to it, as in
  1.5.0. Every automation keeps working as before: plurals off, waiting days as they were.
- In the Meta app, tick the two new webhook fields **`live_comments`** and **`mentions`** (App Dashboard → the
  Instagram webhook, or **Ajustes → Apps de Meta → Configurar**, which asks for them). Then **Comprobar** in the same
  card: with both on there is no "Faltan para directos y menciones" list. The service subscribes each account to them
  on its next start; **Cuentas → Volver a suscribir** does it at once. Only needed for the new triggers.
- The two fields need the comment permissions the app already has (`instagram_manage_comments`, or
  `instagram_business_manage_comments` with Instagram login). An app with Instagram login may not offer `mentions`:
  there Meta sends mentions inside `comments`, and the mention trigger stays quiet.
- `docker-compose.yml` now follows `pepebits/replybits:1.6`.

## [1.5.0] - 2026-12-04

### Added
- **Alerts for the owner.** ReplyBits says when something stops working: a token Meta refused (190), one about to
  expire or that could not be renewed, messages turned off in the Instagram app ("Allow access to messages" in
  Connected tools, with the exact fix in Spanish), a Meta block (368), an account not subscribed to its messages, a
  queue that stopped sending, nothing from Meta for too long while automations are on, and failing notifications. Each
  one is a banner on every page and a line in Resumen → Estado del servicio → Avisos del servicio, with since when,
  how to fix it and a link. It clears by itself when the condition does. It is delivered by Telegram, the
  notifications webhook (`alert.raised` and `alert.resolved`) and browser notifications to administrators, at most once
  a day per condition. Editors see the ones that stop their work.
- **The webhook from the panel.** Ajustes → Apps de Meta shows each app's callback URL and verify token with copy
  buttons (the token never in the page), the fields to tick, when Meta last checked the address and the last
  delivery. "Comprobar" reads what Meta has and lists the active and missing fields. "Configurar" asks first and sets
  it, without `message_echoes` when Meta refuses it for the app type. Cuentas lists each account's fields and has
  "Volver a suscribir".
- **First steps in Resumen.** Until the install works, administrators see six steps read from real data (app keys,
  webhook verified, account connected, messages subscribed, first automation, first test) instead of figures at
  zero, each with a link. Hidden once all are done.
- **Recordar este navegador.** Ticked at sign-in, that browser's session lasts 30 days. The second step is still
  asked, and Mi cuenta shows it and closes it.
- **Idle time in Ajustes → General → Sesiones**, from 5 minutes to 12 hours (`SESSION_IDLE_MINUTES`).
- `/healthz` answers 503 when the database cannot be written or the queue stopped, with `problems`, `version`,
  `last_tick` and `oldest_due_s` for the token holder.
- The log explains Meta's known refusals in plain words. Cuentas shows when a token expires.
- `ALERT_QUEUE_MINUTES` (15) and `ALERT_WEBHOOK_HOURS` (48).

### Changed
- A visible tab you are using keeps the session open (a signal at most every 5 minutes). A tab nobody uses still
  ends at the idle time, and the live stream never keeps a session alive.
- At the per-user limit of live streams, a new tab takes the place of the oldest one, which goes on asking now and
  then. Tabs that reconnect together no longer lock each other out. A stream that takes nothing for two pings is closed.
- Instagram login tokens are renewed in dry run too, and their end date is kept. The 6-hour task subscribes accounts
  again when they lost fields.
- `set-webhook` tries without `message_echoes` when Meta refuses it, and writes to the history.
- Deleting a person takes everything that names them: their comments keep only a keyed hash, what was queued for
  them is not sent, and their links, people counted, pending notifications and test-code tries go.
- Forms that come back with an error put "Error:" in the title and the focus on the first wrong field. Counters are
  read with their field and speak only near the limit. A new message is announced with its start, and a repeated
  announcement is not skipped. A failed save of the canvas is said.
- What an app lacks to connect an account is named as its form names it, with a link to the form.
- The brand link and the footer signature are 44 px tall.

### Fixed
- A bad address in an account path (`/panel/accounts/%E0/delete`) is a 404, not a 500.
- A notification queued while the notifier was busy waited for the next turn.

### Security
- The release workflow pins every action by commit, passes the announcement only its Telegram secrets, publishes only
  from `main`, moves `latest` only with the highest version, and starts the image before pushing it.

### Upgrade
- The database now carries a schema version. On the first start of 1.5.0 a copy of it, as it was, is kept next to it
  (`replybits.pre-schema-1-<time>.sqlite` in `/data`, the newest three). A database written by a newer release is
  refused with what to do. Releases before 1.5.0 cannot refuse it: go back to one only with that copy.
- `docker-compose.yml` now follows `pepebits/replybits:1.5`.
- In the Instagram app of each connected account, check **Settings and activity → Messages and story replies →
  Connected tools → Allow access to messages**.
- Nothing else to do. The new variables are optional.

## [1.4.0] - 2026-12-01

### Added
- **A new automation starts on the canvas.** "Nueva automatización" asks only for the basics on one short page
  (name, what sets it off and, for the triggers that use them, its keywords and account), with where you are in two
  steps. "Crear" stores it switched off and opens the canvas with Start → Message placed and the message selected.
  Publishing its steps with a message switches it on, said in the notice. Until then neither the list's switch nor the
  settings can switch it on. Without the page's script "Crear" opens the steps form instead, and the whole form is
  still one link away ("Editar con el formulario").
- **Joining and cutting lines on the canvas is plain to see.** Every way out has a round handle with its label, and a
  "+" while it goes nowhere. Dragging from it draws the line, the cards it may go to show their input port and a
  dashed frame (the others fade), and dropping on one joins them. Dropping on the empty canvas opens "Añadir un paso"
  there and joins the new step. One sentence above the canvas says how.
- **Lines can be picked, cut and moved.** A click or tap picks a line (thicker, teal) and shows a "×" at its middle
  that cuts it. Delete or Backspace cuts the picked line. Dragging its end to another card moves it. From the keyboard
  each line is reached with Tab after the cards, named "Enlace de «Paso 2: Mensaje» (Después) a «Paso 3: Mensaje».
  Enter picks it and its "×" comes next. In the side panel each way out says where it goes, with "Desconectar" next to
  "Conectar a…".
- **Undo and redo on the canvas** for adding, moving, joining, cutting, deleting and editing a step, with buttons in
  the toolbar and Ctrl/Cmd+Z, Shift+Ctrl/Cmd+Z (or Ctrl+Y). Cutting a line asks nothing, since it can be undone.
- **The start card's panel shows the automation's settings** (trigger, keywords, account, posts, public replies,
  waiting days, click counting, state) with "Ajustes de la automatización" and, when it can be tested, "Código de
  prueba". The canvas has links to the settings, the published version with its figures, and the form.

### Changed
- **The menu's open item is a square row**, edge to edge of the menu, no rounded shape: a lighter ink, the icon and
  words in yellow, bold, with a 3 px square yellow bar at its left edge. Under the pointer the same row in a subtler
  ink. The folded menu does the same round the icon. On a phone the bar is under the word.
- **The list opens an automation on its canvas.** Its settings and figures are one link away ("Ajustes de la
  automatización"). The archive still opens the settings.
- **The whole automation form is grouped** in sections that open and close: "Lo básico" and "Mensaje privado" open,
  "Publicaciones", "Respuestas públicas" and "Más opciones" closed unless they hold an error. "Activa" stays in sight.
- A way out is a 44 px row on a card, so its handle is a 44 px target that never overlaps the next one. Cards are a
  little taller, on the canvas and in the drawing of the published version.
- The message of an automation with a draft, or never published with a message, is edited in its steps only.

### Fixed
- **A message saved without text keeps its text box on the canvas.** Empty texts are not stored, so a message added
  and left empty came back after a reload with no box to type in. Its first, empty box is there again.
- Deleting a step on the canvas named a button that did not exist for where the focus goes next. It is "Añadir un
  paso" when no card is left.

## [1.3.0] - 2026-12-01

### Fixed
- **A reply's status follows by itself.** Queued, sent, failed and seen changed a message without
  marking it as changed, so the live updates never told the open page: it stayed "En cola" until a
  reload. Every status change, read receipt and echo now marks the message, with a mark that only
  moves forward (Meta's timestamps may be older than the last change here).
- **New messages arrive live behind a proxy that holds the stream back.** A stream that opened but
  never brought anything (a proxy that buffers or compresses it) looked healthy to the page forever.
  The stream now opens with a "ready" event and a 2 KB padding comment, sends a "ping" event every
  15 seconds and asks not to be compressed (`Cache-Control: no-transform`, `Content-Type:
  text/event-stream`). The page gives up a stream with no "ready" within 10 seconds, or silent for
  two pings, asks every 5 seconds instead, and tries the stream again later.
- **After a reply the conversation opens at its newest message, with the text box focused.** The
  "queued" notice used to send it to the oldest message (UX-1). On a phone the newest message now
  lands just above the composer, not at the top of the screen.
- The time left to reply reads "1 día", "1 día y 1 h", "23 h 59 min", "1 h" or "menos de 1 min" (in
  English too), never "1 días y 0 h": days take their plural, a part that is zero is left out, and
  the page's script counts down with the same words.
- An echo stored before the answer to the send is taken out of the open pages, not shown twice.
- **The focus comes back after a question asked from "Detalles".** On a laptop or a phone, opening
  "Borrar" from the contact's panel closes the panel, so cancelling the question left the focus on
  nothing. It now goes to "Detalles", which opens the panel again.
- **The inbox's four filters fit beside a conversation.** In the narrow list next to an open
  conversation "Cerradas" was cut at the card's edge at 1440 px. The segments are tighter and fit at
  every width from 1280 px; with a very large unread count a label takes two lines instead of being cut.

### Changed
- **Shorter copy.** Each thing is said once: no line over the figures repeating what every tile
  says, no "Activo:" or "Desactivado:" beside a badge that already says it, no help that narrates the
  layout. Some figure names are shorter ("Alcance", "Abrieron un enlace") so the numbers in a row line
  up. The chart's arrow-key help is in its description for screen readers. No semicolons in the copy.
  The English panel says "direct message" everywhere, not "private message".
- **Fewer decorative icons.** Card titles show their words alone. The warning sign stays on what
  deletes or switches off for good (a contact, a user, the second step); the fixed "Zona peligrosa"
  badge is gone. No icon on the empty conversation column, before each automation in the contact's
  panel, before the time left to reply or after "Ver ficha completa".
- **Lighter type.** Hanken Grotesk now ships in 600 and 700 as well as 800 (latin subset, SIL OFL
  1.1). Titles and figures are 700, smaller headings 600, the wordmark keeps 800. Names in the list of
  conversations are 500 and unread ones 700, so unread is still bolder. A table row under the pointer
  is a band without a bar at its edge, and a few paddings and gaps move onto the spacing scale.
- **The whole panel has the new, lighter look**, so every page matches the inbox: neutral surfaces,
  rounded cards with a soft shadow and 1 px edges instead of 2 px ink borders and hard offset
  shadows, in light and dark. Buttons (yellow main, white secondary, red for what deletes), fields,
  badges, notices, tables (head row kept in sight while a long table scrolls on a desk, a card per
  row on a phone), dialogs and the pager share it. The period of the figures, the tabs of Ajustes and
  the automations' list and order are the inbox's segmented control. The summary's figures are
  rounded tiles with the comparison at their foot, the chart draws received messages over a yellow
  wash, and the canvas has rounded cards on a dotted ground with each step's figures in a pill. The
  menu stays ink with its red handle; the open item is rounded with a yellow bar. Monospace is left
  for codes and identifiers.
- **The inbox has a new, lighter look.** Neutral surfaces, rounded cards and bubbles, soft shadows
  (1 px edges in the dark theme). The account's messages are yellow bubbles at the right, the person's grey at
  the left; an automation's carry "Automático · its name" above; the time and the status, in words
  with an icon ("Enviado", "Visto", "En cola", "Fallo"), sit small under the bubble. The unread line
  is red, the day a quiet pill.
- **The list of conversations.** Each row has the person's initials in a colour of their own, the name
  and the last message on one line each (cut with "…"), the time, and the unread count in a red
  circle. The filters are one segmented control (Todas · Sin leer · Para responder · Cerradas) with
  the search above the list. On a wide screen the inbox shows the list beside an empty space for the
  conversation; a conversation shows the list beside it.
- **The conversation's header** says when the person last wrote and, when an automation started the
  conversation, which one. Close and reopen are an icon button beside "Detalles".
- **The composer is compact**: the quick replies, the text box and "Enviar", then one line with the
  time left to reply and the keys. On a phone, at rest, it is one row; the quick replies show while
  writing.
- The number of unread conversations in the menu is a red rounded count.
- **Sending without leaving the page.** With the page's script a reply is sent in the background: it
  shows at once as "Enviando…", the box empties and keeps the focus, and its status follows live. A
  refusal puts the text back with the reason. When no answer comes, the message says it is not known
  whether it was queued, and offers no "send again". Ctrl+Enter (⌘+Enter) sends; Enter is a new
  line. Without the script the form works as before.
- **Scrolling.** The thread follows new messages while you are at the bottom; scrolled up, it stays
  put and a "N mensajes nuevos ↓" button takes you down. Older messages added above, or a message
  redrawn taller, never move what is in sight.
- A conversation opens with its newest 100 messages (it showed 200 and dropped the rest).

### Added
- **The contact beside the conversation ("Detalles").** A third column on a wide screen (hidden and
  shown again with "Detalles"), over the page on a laptop or a phone: the Instagram profile, first
  contact, messages in and out, the reply window as a bar with the exact time it ends, tags (add and
  remove in place), the automations that reached the person with their status, and a link to the
  full record.
- **Internal notes** about a person, in that panel: up to 2000 characters, for administrators and
  editors, sealed in the database with their own key, gone with the contact. The history says a note
  was edited, never what it says.
- **Quick replies.** Up to 20 saved texts with a title (Bandeja → the pencil above the text box),
  each within the 1000-byte limit. A tap puts the text where the cursor is, without sending it; the
  bar is a toolbar (one Tab stop, arrow keys between its buttons). Without the script each one opens
  the conversation with its text in the box. Administrators and editors manage them.
- A "Sin leer" filter: open conversations with something unread.
- A link before the thread takes the keyboard focus to the "Nuevos" line.
- "Ver mensajes anteriores" loads the older messages above, 50 at a time, also on reaching the top;
  without the script it opens them as a page.
- A "Nuevos" line where the unread messages start when a conversation is opened.
- "Volver a enviar" on a reply that failed for good (Meta refused it), never on one that may have
  gone out. It puts the same message back in the queue, and works without the script.
- "Reconectando…" shows only while neither the live stream nor the asking works.
- The time left to reply counts down as time passes, and the composer switches off when the window
  closes.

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

[1.8.1]: https://github.com/Pepebits/replybits/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/Pepebits/replybits/compare/v1.7.1...v1.8.0
[1.7.1]: https://github.com/Pepebits/replybits/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/Pepebits/replybits/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/Pepebits/replybits/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/Pepebits/replybits/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/Pepebits/replybits/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/Pepebits/replybits/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/Pepebits/replybits/compare/v1.1.2...v1.2.0
[1.1.2]: https://github.com/Pepebits/replybits/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/Pepebits/replybits/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/Pepebits/replybits/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/Pepebits/replybits/releases/tag/v1.0.0
