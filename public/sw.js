/* 橘域网 PWA Service Worker
 * 策略: API/socket 永不缓存; 导航与静态资源 网络优先,断网回退缓存。
 */
const CACHE = 'orange-static-v7'; // [2026-12-30] 圣诞下线 + 元旦装饰上线，失效旧 HTML 副本
const API_HINTS = ['/api/', '/socket.io', '/uploads/'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll([
    '/index.html',
    '/manifest.webmanifest',
    '/icons/orange-192.png',
    '/icons/orange-512.png',
  ])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (API_HINTS.some((h) => url.pathname.startsWith(h))) return;

  // 页面导航: 网络优先, 失败回退缓存的 index(离线可开)
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request)
        .then((r) => {
          const cp = r.clone();
          caches.open(CACHE).then((c) => c.put('/index.html', cp)).catch(() => {});
          return r;
        })
        .catch(() => caches.match('/index.html').then((x) => x || Response.error()))
    );
    return;
  }

  // 静态资源: stale-while-revalidate
  if (/\.(js|css|png|jpg|jpeg|gif|webp|svg|woff2?|ico|html)$/.test(url.pathname) && url.origin === self.location.origin) {
    e.respondWith(
      caches.match(e.request).then((cached) => {
        const net = fetch(e.request)
          .then((r) => {
            if (r && r.status === 200) {
              const cp = r.clone();
              caches.open(CACHE).then((c) => c.put(e.request, cp)).catch(() => {});
            }
            return r;
          })
          .catch(() => cached || Response.error());
        return cached || net;
      })
    );
  }
});

// 服务器推送的"新消息"事件(SW 收到 push 时可用; 目前由页面内 Notification 兜底)
self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch (err) { data = { text: e.data && e.data.text() }; }
  const title = data.title || '橘域网';
  e.waitUntil(self.registration.showNotification(title, {
    body: data.body || '',
    icon: '/icons/orange-192.png',
    badge: '/icons/orange-192.png',
    tag: data.tag || 'orange-msg',
    data: { url: data.url || '/index.html' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) { if ('focus' in c) return c.focus(); }
    return self.clients.openWindow((e.notification.data && e.notification.data.url) || '/index.html');
  }));
});
