'use strict';

// Codex requires the computer and its backend to be online. Do not persist
// pairing URLs, responses, chats, attachments or API requests in CacheStorage.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<meta name="theme-color" content="#1f1f1f"><title>Codex LAN 暂时无法连接</title>'
      + '<style>html{color-scheme:dark;background:#1f1f1f;color:#eee;font:16px system-ui}'
      + 'body{max-width:28rem;margin:15vh auto;padding:24px;line-height:1.7}'
      + 'h1{font-size:22px}p{color:#ccc}a{color:#8ab4f8}</style></head>'
      + '<body><h1>暂时无法连接电脑</h1><p>请确认电脑上的 Codex LAN 服务已启动，'
      + '并且手机与电脑连接同一网络。桌面入口需要电脑在线。</p>'
      + '<a href="/">重新连接</a></body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } },
  )));
});
