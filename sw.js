/* サロン受付 V-27.11 Service Worker: 完全オフライン動作用 */
const CACHE = "este-mobile-v27-11";
const ASSETS = [
  "./",
  "./index.html",
  "./app.js",
  "./manifest.json",
  "./icons/icon-180.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png"
];
// ★V-27: Firebase SDK(modular, CDN)も事前キャッシュし、オフラインでも接続を試みられるようにする
const FB_SDK_VER = "10.12.5";
const FB_ASSETS = [
  `https://www.gstatic.com/firebasejs/${FB_SDK_VER}/firebase-app.js`,
  `https://www.gstatic.com/firebasejs/${FB_SDK_VER}/firebase-auth.js`,
  `https://www.gstatic.com/firebasejs/${FB_SDK_VER}/firebase-firestore.js`
];
self.addEventListener("install", e => {
  // 自動skipWaitingはやめ、ユーザーの「更新」ボタンで切替える(作業中の強制リロード防止)
  // ★V-26: 新バージョンのファイルは必ずサーバーから取り直す(cache:"reload")。
  //  addAll だと端末のHTTPキャッシュ(GitHub Pagesは約10分)から古いファイルを保存してしまい、
  //  更新したのに古い画面のままになる不具合があったため。
  e.waitUntil(caches.open(CACHE).then(async c => {
    await Promise.all(ASSETS.map(async url => {
      const res = await fetch(new Request(url, { cache: "reload" }));
      if (!res || !res.ok) throw new Error("更新ファイルの取得に失敗: " + url);
      await c.put(url, res);
    }));
    // Firebase SDKの取得失敗は致命的ではない(オンライン時に都度取得される)ので握りつぶす
    await Promise.all(FB_ASSETS.map(async url => {
      try {
        const res = await fetch(new Request(url, { cache: "reload" }));
        if (res && res.ok) await c.put(url, res);
      } catch { /* オフライン等は無視 */ }
    }));
  }));
});
self.addEventListener("message", e => {
  if (e.data && e.data.type === "SKIP_WAITING") self.skipWaiting();
});
self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
// キャッシュ優先(オフライン最優先)。ネットに繋がった時は裏で更新。
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  // ★V-27: Firebase SDKファイルはキャッシュ優先で返す(版数がURLに含まれるため安全)
  if (url.origin === "https://www.gstatic.com" && url.pathname.startsWith("/firebasejs/")) {
    e.respondWith(
      caches.match(e.request).then(cached => cached || fetch(e.request).then(res => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone));
        }
        return res;
      }))
    );
    return;
  }
  // 同期API等の外部通信はキャッシュしない(常にネットワークへ)
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then(cached => {
      const fetched = fetch(e.request).then(res => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone));
        }
        return res;
      }).catch(() => cached);
      return cached || fetched;
    })
  );
});
