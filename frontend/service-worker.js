const prefix = 'only-us-shell-';
const version = prefix + '__ONLY_US_WORKER_VERSION__';
const shell = new Set(["__ONLY_US_ASSETS__"]);
const destinations = new Set(['/', '/history', '/chat', '/together', '/plans', '/profile', '/setup', '/login', '/register', '/invite']);
const notificationBodies = new Map([
  ['hug', 'Лови объятие от своего человека.'],
  ['miss', 'Твой человек скучает по тебе.'],
  ['touch_wait', 'Твой человек протягивает руку. Ответишь?'],
  ['touch_match', 'Ваши руки встретились.'],
  ['letter', 'Для тебя оставили письмо.'],
  ['memory', 'В вашем фотодневнике новый момент.'],
  ['chat', 'Партнёр написал тебе в чате.'],
  ['question', 'Вы оба ответили. Теперь можно прочитать ответы друг друга.'],
  ['ritual', 'Выборы сделаны. Посмотри, совпали ли они.'],
]);
const meetingLeads = new Map([[15, '15 минут'], [30, '30 минут'], [60, 'час'], [120, 'два часа']]);
const offline = new Response('<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Only Us</title><body><main><h1>Only Us</h1><p>Нет связи. Подключись к интернету и попробуй снова.</p><a href="/">Обновить</a></main></body></html>', {
  headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
});

self.addEventListener('install', event => {
  event.waitUntil(caches.open(version).then(cache => cache.addAll([...shell, '/'])));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(prefix) && key !== version) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  if (event.data === 'ACTIVATE_UPDATE') event.waitUntil(self.skipWaiting());
});

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin ||
      url.pathname.startsWith('/api/') || url.pathname === '/healthz') return;
  if (request.mode === 'navigate' && destinations.has(url.pathname)) {
    // Keep only the generic boot document from installation. Never persist URLs with fragments or query parameters.
    event.respondWith(fetch(request).catch(async () => (await caches.match('/', { cacheName: version })) ?? offline.clone()));
  } else if (shell.has(url.pathname) && !url.search) {
    event.respondWith(caches.match(request, { cacheName: version }).then(cached => cached ?? fetch(request)));
  }
});

self.addEventListener('push', event => {
  let route = '/';
  let tag = 'only-us';
  let body = 'Новое событие в вашем пространстве';
  try {
    const data = event.data?.json();
    const url = new URL(data?.route ?? '/', self.location.origin);
    if (url.origin === self.location.origin && ['/together', '/plans', '/history', '/chat'].includes(url.pathname)) route = url.pathname + url.search + url.hash;
    if (typeof data?.id === 'string') tag += '-' + data.id;
    if (data?.kind === 'meeting') {
      const lead = meetingLeads.get(data.lead_minutes);
      body = data.lead_minutes === 1440 ? 'Уже завтра ваша встреча.'
        : lead ? 'Скоро увидитесь. До встречи ' + lead + '.' : 'Скоро увидитесь.';
    } else {
      body = notificationBodies.get(data?.kind) ?? body;
    }
  } catch { /* A generic notification is safe for malformed payloads. */ }
  event.waitUntil(self.registration.showNotification('Only Us', {
    body, icon: '/assets/only-us-192.png', tag, data: { route },
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const target = new URL(event.notification.data?.route ?? '/', self.location.origin);
    if (target.origin !== self.location.origin || !destinations.has(target.pathname)) return;
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = clients.find(client => new URL(client.url).origin === self.location.origin);
    if (existing) {
      if (target.pathname === '/chat') {
        if (new URL(existing.url).pathname === '/chat') { await existing.focus(); return; }
        const chat = await existing.navigate(target.href);
        if (chat) { await chat.focus(); return; }
      }
      // Focusing a running client preserves unfinished forms.
      await existing.focus();
      existing.postMessage({ type: 'notification-link', target: target.pathname + target.search + target.hash });
    } else await self.clients.openWindow(target.href);
  })());
});
