// The panel's service worker, served at /panel/sw.js with the scope /panel/. It does one thing: show the browser
// notification a push message brings (see src/push.js) and open its conversation on a click. It caches nothing and
// answers no request: the panel is never served from here.
"use strict";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

// A panel address, never anything else.
const inPanel = (value) => {
  try {
    const u = new URL(String(value), self.location.origin);
    return u.origin === self.location.origin && u.pathname.startsWith("/panel/") ? u.href : null;
  } catch {
    return null;
  }
};

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
  const title = text(data.title, 120) || "ReplyBits";
  const tag = text(data.tag, 40);
  event.waitUntil(
    self.registration.showNotification(title, {
      body: text(data.body, 200),
      tag: tag || undefined,
      renotify: Boolean(tag),
      icon: "/panel/assets/icon.svg",
      data: { url: inPanel(data.url) ?? inPanel("/panel/inbox") },
    }),
  );
});

// A click opens the conversation: in a tab of the panel already open when there is one, else in a new one.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = inPanel(event.notification.data?.url) ?? inPanel("/panel/inbox");
  event.waitUntil(
    (async () => {
      const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const same = tabs.find((c) => c.url === url);
      if (same) return same.focus();
      const panel = tabs.find((c) => inPanel(c.url));
      if (panel && "navigate" in panel) {
        try {
          const moved = await panel.navigate(url);
          if (moved) return moved.focus();
        } catch {
          // a tab this worker does not control: a new one instead
        }
      }
      return self.clients.openWindow(url);
    })(),
  );
});
