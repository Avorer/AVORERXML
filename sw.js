/* Сервис-воркер AVORERXML. Нужен только для установки на Android/ПК и для открытия оболочки без сети.
   Сообщения идут по WebSocket — воркер их не трогает и не кэширует.
   Стратегия: сначала сеть, при её отсутствии — копия из кэша. Так обновления сайта приходят сразу.
   Написан без async/await, чтобы работать в старых Chrome/Android WebView. */
var CACHE = "avorerxml-shell-v1";
var SHELL = ["./", "index.html", "css/style.css?v=23", "js/config.js", "js/app.js?v=22",
             "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png"];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      // по одному: недоступный файл не должен ломать установку всего воркера
      return Promise.all(SHELL.map(function (url) { return cache.add(url).catch(function () {}); }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;       // API и чужие домены — мимо кэша
  event.respondWith(
    fetch(req).then(function (res) {
      if (res && res.status === 200 && res.type === "basic") {
        var copy = res.clone();
        caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
      }
      return res;
    }).catch(function () {
      return caches.match(req).then(function (hit) {
        if (hit) return hit;
        if (req.mode === "navigate") return caches.match("index.html");
        return Response.error();
      });
    })
  );
});
