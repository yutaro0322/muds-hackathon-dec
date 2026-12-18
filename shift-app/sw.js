// service worker：アプリを閉じていても、裏でプッシュ通知を受け取るためのスクリプト
// 通知の合図には本文が入っていないので、受け取ったらサーバーに最新のお知らせを取りに行く

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let title = 'シフト調整';
    let body = '新しいお知らせがあります';
    try {
      const sub = await self.registration.pushManager.getSubscription();
      if (sub) {
        const res = await fetch('api.php?action=push_latest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        });
        const data = await res.json();
        if (data.items && data.items.length) {
          title = data.items[0].title;
          body = data.items[0].body + (data.items.length > 1 ? `\nほか${data.items.length - 1}件` : '');
        }
      }
    } catch (e) {
      // 取得に失敗しても、通知そのものは必ず表示する
    }
    await self.registration.showNotification(title, { body, icon: 'icon-192.png', badge: 'icon-192.png', tag: 'shift-notice' });
  })());
});

// 通知を押したら、お知らせの画面を開く
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of list) {
      if ('focus' in client) {
        await client.navigate(self.registration.scope + '#notices').catch(() => {});
        return client.focus();
      }
    }
    return self.clients.openWindow(self.registration.scope + '#notices');
  })());
});
