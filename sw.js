// Service worker de Pronos Foot : sert uniquement aux notifications (aucune mise en cache des pages ou des données).
// Les alertes sont envoyées par la mise à jour automatique (scripts/notify.mjs) via le service de notifications du navigateur.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let msg = {};
  try { msg = e.data ? e.data.json() : {}; } catch { msg = { body: e.data?.text() }; }
  e.waitUntil(self.registration.showNotification(msg.title || "Pronos Foot", {
    body: msg.body || "",
    icon: "icon-192.png",
    badge: "badge-96.png",       // petite icône de la barre d'état Android : silhouette blanche du ballon
    tag: msg.tag,               // une alerte du même type remplace la précédente au lieu de s'empiler
    renotify: Boolean(msg.tag),
    data: { url: msg.url || "./" },
  }));
});

// Toucher la notification : ramène l'app au premier plan (ou l'ouvre)
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "./", self.registration.scope).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const win = wins.find((w) => w.url.startsWith(self.registration.scope));
    if (win) { await win.focus(); return; }
    await self.clients.openWindow(url);
  })());
});
