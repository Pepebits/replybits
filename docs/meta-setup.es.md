# Preparar la app de Meta

[In English](meta-setup.md)

ReplyBits habla con Instagram a través de una app que creas tú en tu cuenta de desarrollador de Meta. Nadie más ve tus datos y no hace falta App Review para tus propias cuentas. La primera vez lleva una media hora.

Meta cambia nombres y mueve las cosas de sitio. Si un nombre de esta guía no está en tu pantalla, busca el más parecido en la misma página.

## Antes de empezar

- Una cuenta profesional de Instagram (Business o Creator).
- Un perfil de Facebook y un **portfolio empresarial** que sea dueño de esa cuenta de Instagram.
- ReplyBits ya funcionando en `https://TU-DOMINIO` con HTTPS y con `PANEL_PASSWORD` puesto. Meta llama al webhook para comprobarlo, así que el servicio tiene que estar accesible antes. Vale con `DRY_RUN=true`.

## 1. Pon tu perfil de Facebook y la cuenta de Instagram en el mismo portfolio

Abre [business.facebook.com/settings](https://business.facebook.com/settings) y elige el portfolio que es dueño de la cuenta de Instagram.

1. **Usuarios → Personas:** tu perfil de Facebook tiene que estar en la lista, con control total. Añádelo si no está.
2. **Cuentas → Cuentas de Instagram:** la cuenta de Instagram tiene que estar en la lista. Añádela si no está.

> **Tropiezo: el portfolio equivocado.** Si tienes más de un portfolio, todo lo que sigue tiene que hacerse en el que es dueño de la cuenta de Instagram. A una app creada en otro portfolio no se le ofrece esa cuenta, y nada en pantalla te dice por qué.

## 2. Crea la app

1. Entra en [developers.facebook.com/apps](https://developers.facebook.com/apps) con ese perfil de Facebook. Regístrate como desarrollador si te lo pide.
2. **Create app** → caso de uso **Manage messaging & content on Instagram**.
3. Cuando pida un portfolio empresarial, elige **el que es dueño de la cuenta de Instagram**. Después no se cambia fácilmente.
4. Termina de crear la app.

## 3. Ajustes básicos

**App settings → Basic:**

- Dominio de la app: `TU-DOMINIO`.
- URL de política de privacidad, de condiciones del servicio y de borrado de datos: páginas de tu propia web.
- Una categoría.

Copia el **App ID** y el **App secret**. Van en tu `.env` (`META_APP_ID`, `META_APP_SECRET`) o en el panel, en **Ajustes → Apps de Meta → Añadir app**.

> **Tropiezo: Enter guarda el formulario.** En este formulario la tecla Enter guarda y recarga la página, aunque estés a mitad de un campo. Rellénalo con el ratón o con Tab, y repasa todos los campos después de cada guardado.

## 4. La configuración de login

En el panel de la app: **Use cases → Customize** (en el caso de uso de Instagram) **→ API setup with Unified login**.

1. **Create new configuration → Create from template.**
2. Activos: deja **Instagram accounts**. Quita **Pages** y **Ad accounts**.
3. Permisos: `business_management`, `instagram_basic`, `instagram_manage_comments`, `instagram_manage_messages`. `instagram_basic` sirve también para que el formulario de una automatización liste las últimas publicaciones de la cuenta (`GET /<cuenta>/media`); si Meta rechaza esa lista, el formulario pide los ids de las publicaciones.
4. Guarda y copia el **Configuration ID** a `META_LOGIN_CONFIG_ID`, o al campo **Id de la configuración de inicio de sesión** de la app en el panel.
5. En **Register a new redirect URL** añade `https://TU-DOMINIO/auth/callback` y guarda.

> **Tropiezo: Páginas en la configuración.** Si la configuración pide Páginas, el diálogo de login solo ofrece crear una Página de Facebook y nunca muestra tu cuenta de Instagram. Quita Pages de la configuración: la cuenta de Instagram se conecta sin ninguna.

Reinicia ReplyBits para que lea los valores nuevos:

```bash
docker compose up -d --force-recreate
```

## 5. Publica la app

**Publish** en el menú izquierdo y **Publish** otra vez. Es el modo Live. Hasta entonces Instagram solo entrega eventos de cuentas con un rol en la app. Tus propias cuentas no necesitan App Review.

## 6. El webhook

Inventa el token de verificación si aún no lo tienes (`openssl rand -hex 16`). Es `META_VERIFY_TOKEN` en el `.env` (reinicia al cambiarlo) o el campo **Token de verificación** de la app en el panel. Después elige una:

- Desde el panel: **Ajustes → Apps de Meta**, la tarjeta **Webhook** de la app, **Configurar** (pregunta antes). La tarjeta también enseña la dirección de retorno y el token de verificación con botones para copiarlos, los campos que hay que marcar, cuándo comprobó Meta la dirección por última vez y el último aviso, y **Comprobar** lee lo que tiene Meta (`GET /<app id>/subscriptions`) y dice qué campos están activos y cuáles faltan.
- Desde el servidor:
  ```bash
  docker compose exec replybits node src/cli.js set-webhook
  ```
- A mano: **API setup with Unified login → Configure webhooks**. Callback URL `https://TU-DOMINIO/webhook`, tu verify token, **Verify and save** y activa estos campos:

  | Campo | Para qué |
  | --- | --- |
  | `comments` | Las automatizaciones: comentarios con palabra clave |
  | `live_comments` | Las automatizaciones de comentarios en tus directos |
  | `mentions` | Las automatizaciones de menciones de la cuenta en una publicación o un comentario de otra |
  | `messages` | **Bandeja**: los mensajes privados que escriben a la cuenta, las respuestas a historias y las menciones en historias. También las automatizaciones que activa un mensaje privado, una respuesta a una historia o una mención |
  | `message_echoes` | **Bandeja**: los que envía la cuenta, también los escritos en la app de Instagram |
  | `messaging_seen` | Confirmaciones de lectura: la cifra «vistos, al menos» |
  | `messaging_postbacks` | Botones que pulsan (icebreakers), que salen en la conversación |
  | `message_reactions` | Reacciones a un mensaje (un corazón en tu respuesta), que salen junto a él en la conversación |
  | `message_edit` | Un mensaje que la persona editó: la conversación muestra el texto nuevo, marcado como editado |

  `set-webhook` (y **Configurar**) pide los nueve. Cuando Meta rechaza un campo y lo nombra, el siguiente intento deja fuera solo ese. `live_comments` y `mentions` se piden con cada grupo, así que si Meta rechaza uno el otro sigue. La tabla de Meta no tiene un campo `mentions` aparte para el login de Instagram (ahí las menciones llegan dentro de `comments`), así que esa app puede rechazarlo. Meta no deja tener `message_echoes` a todos los tipos de app (una app de la API de Instagram con inicio de sesión de Instagram lo rechaza), así que entonces pide los otros ocho, y después sin reacciones ni ediciones, y dice cuáles ha puesto. Sin `message_echoes` lo que escribes en la app de Instagram llega a la bandeja por la sincronización, unos minutos después (mira **Replies from the Instagram app** en el README). Después cada cuenta se suscribe a los mismos campos salvo `message_echoes`, que Meta no acepta para una cuenta (`subscribed_apps`), y **Cuentas** dice cuándo una tiene los mensajes sin reacciones ni ediciones. Meta incluye `message_reactions` entre los campos de webhook de Instagram y muestra un ejemplo de `message_edit`, pero no lo pone en la lista de campos que se marcan: si el panel no lo ofrece, déjalo fuera. Sin `messages` y los tres que van después las automatizaciones de comentarios funcionan, la bandeja se queda vacía y los demás disparadores no saltan nunca; **Cuentas** dice qué cuentas solo reciben comentarios. Sin `live_comments` o `mentions` solo dejan de saltar las automatizaciones de esos disparadores: **Comprobar** los pone aparte, **Cuentas** dice «Sin live_comments» (o `mentions`) y sale un aviso mientras haya encendida una automatización que lo necesita.

  **Respuestas hasta 7 días (agente humano).** La bandeja puede responder entre 24 horas y 7 días después del último mensaje de una persona, marcando la respuesta como de agente humano, solo para lo que escribe una persona a mano. Meta exige que la app tenga aprobada la función **Human Agent** (revisión de la app, con verificación del negocio). **Ajustes → General → Respuestas hasta 7 días** viene activado; si tu app no tiene la función, Meta rechaza la primera respuesta así y el ajuste se desactiva solo, con la respuesta de Meta en esa página.

  Las menciones en historias solo llegan de cuentas públicas, o de privadas que siguen a la tuya (regla de Meta). Una mención en un post o un comentario es otro disparador, **Mención**, que llega por el campo `mentions`: si está en un comentario de tu publicación se responde por privado a ese comentario, si está en un comentario de la publicación de otra cuenta se publica la respuesta pública de la automatización debajo del comentario (Instagram no deja responder por privado ahí, `POST /<cuenta>/mentions`), y si está en el texto de una publicación no hay nada que responder y solo queda en el registro. Su webhook no trae quién la escribió, así que ReplyBits lee antes el comentario en Instagram (`mentioned_comment`). A un comentario en un directo solo se le puede responder por privado mientras dura el directo. Los dos, y la respuesta pública a una mención, necesitan los permisos de comentarios (`instagram_manage_comments`, o `instagram_business_manage_comments` con el login de Instagram), que la configuración ya pide: no hay nada nuevo que aprobar. Responder a un mensaje, a una respuesta a una historia o a una mención necesita el permiso `instagram_manage_messages` (`instagram_business_manage_messages` con el login de Instagram), igual que la bandeja.

## 7. Conecta la cuenta de Instagram

1. Abre `https://TU-DOMINIO/panel`, entra y ve a **Cuentas → Conectar una cuenta**.
2. Pulsa **Abrir el login de Meta**. El enlace vale 15 minutos.
3. En el diálogo de Meta mira primero el portfolio, luego elige la cuenta de Instagram y acepta.
4. Meta te devuelve a `https://TU-DOMINIO/auth/callback` y la página dice qué cuentas se han conectado. Cada una queda suscrita a esos campos sola; una cuenta cuya app aún no tiene activados los campos de mensajes queda suscrita solo a `comments`, y **Cuentas** lo dice. El servicio lo vuelve a pedir en cada arranque hasta conseguirlos todos.

> **Tropiezo: el diálogo trae otro portfolio elegido.** El diálogo de Meta suele abrirse con otro portfolio seleccionado. Cámbialo al que es dueño de la cuenta de Instagram antes de nada, o la cuenta no saldrá en la lista.

> **Tropiezo: la página de vuelta no carga.** La vuelta desde Meta pasa por tu navegador. Si tu red no llega al servicio (una red de empresa o de un centro que lo bloquea, un dominio que solo resuelve desde fuera), el navegador muestra un error. El código sigue valiendo: copia la dirección completa de la barra, que empieza por `https://TU-DOMINIO/auth/callback?code=`, y pégala en **Cuentas → Dirección de vuelta** desde una red que sí llegue al panel. Vale una vez y durante 15 minutos.

Para añadir otra cuenta de Instagram más adelante, repite este paso. Un mismo login puede compartir varias cuentas a la vez.

### Una segunda app de Meta

Cuando una cuenta de Instagram no puede ir por tu primera app, por ejemplo porque pertenece a otro portfolio empresarial, dale una app propia. Repite los pasos 1 a 6 para ella y añádela en **Ajustes → Apps de Meta → Añadir app** con su App ID, su secreto, su token de verificación y su Configuration ID. Usa la misma dirección de webhook y la misma dirección de vuelta que la primera. En **Cuentas** aparece entonces un botón de login por app: usa el de la app dueña de la cuenta.

## 8. Pruébalo

1. Crea una automatización en **Automatizaciones**, o prueba tu palabra clave en **Simulador**.
2. Desde **otra** cuenta de Instagram, comenta la palabra clave en una de tus publicaciones. A tus propios comentarios nunca se responde.
3. **Registro** muestra el comentario en segundos, con la decisión. Con `DRY_RUN=true` pone *Simulado*.
4. Pon `DRY_RUN=false`, recrea el contenedor y comenta otra vez desde la otra cuenta.

## Si algo falla

| Qué ves | Qué mirar |
| --- | --- |
| **Bandeja** sigue vacía y **Cuentas** dice «Solo comentarios» | Los campos de mensajes no están activados en el webhook de la app: actívalos y reinicia el servicio |
| No llega nada a **Registro** | La app no está publicada, el webhook no apunta a tu dominio o el campo `comments` está apagado |
| El log dice `bad_signature` | Ninguna app de **Ajustes → Apps de Meta** tiene el secreto de la app que envía el webhook |
| El diálogo de Meta no lista la cuenta de Instagram | Portfolio equivocado, la cuenta no está en el portfolio de la app o la configuración todavía pide Páginas |
| El diálogo de Meta solo ofrece crear una Página | Quita Pages de la configuración de login |
| «Esa cuenta de Instagram es personal» | La cuenta es personal. La página enseña los cuatro pasos en la app de Instagram para cambiarla a profesional (empresa o creador). Luego conéctala otra vez |
| Las automatizaciones de directos o menciones no saltan nunca | `live_comments` o `mentions` no están activados: **Ajustes → Apps de Meta → Comprobar** los pone en «Faltan para directos y menciones». Márcalos y pulsa **Volver a suscribir** en **Cuentas** |
| «El enlace caducó o ya se usó» | Abre otra vez el enlace de login: cada uno vale una vez y 15 minutos |
| Estado del token **No válido** | El token se revocó o caducó. Conecta la cuenta otra vez |
| Meta rechaza el webhook | El servicio no es accesible por HTTPS, o el token de verificación de la app (en el panel o en el `.env`) no es el que escribiste |

`curl -s 127.0.0.1:8787/healthz` en el servidor muestra el estado de cada cuenta, la cola y la hora del último webhook.

### Apps antiguas con login de Instagram

Una app que todavía ofrece **API setup with Instagram login** te da un token directamente. Ponlo en `IG_ACCESS_TOKEN` y el id de la cuenta en `IG_ACCOUNT_ID` antes del primer arranque. Ese token dura 60 días y ReplyBits lo renueva solo.
