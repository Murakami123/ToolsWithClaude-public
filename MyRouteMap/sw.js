// MyRouteMap の service worker（ホーム画面に追加できるようにするための最小限のもの）
// - このサイトの画面のファイル（HTML・JS・CSS・アイコン）だけを扱う。いつもネットから新しいものを取り、
//   取れたときだけ控えを置く。ネットにつながらないときだけ控えを出す（古い画面が出続けないように）
// - Google・RapidAPI（NAVITIME）など、ほかのサイトへの通信は一切さわらない（ルートの結果はキャッシュしない）
const CACHE = 'myroutemap-shell-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k.startsWith('myroutemap-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return; // ほかのサイトはブラウザにそのまま任せる
  e.respondWith((async () => {
    try {
      const res = await fetch(req, { cache: 'no-cache' });
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req.mode === 'navigate' ? './' : req, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      // ?url=… や #r=… 付きで開いたときも、画面の控え（index.html）を出す。ルートの中身は画面が URL から読み直す
      const hit = await caches.match(req.mode === 'navigate' ? './' : req, { ignoreSearch: req.mode === 'navigate' });
      if (hit) return hit;
      throw err;
    }
  })());
});
