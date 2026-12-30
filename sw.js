/* Сервис-воркер AXML. Нужен только для установки на Android/ПК и для открытия оболочки без сети.
   Сообщения идут по WebSocket — воркер их не трогает и не кэширует.
   Ещё воркер принимает Web Push: показывает «Новое сообщение от …» (без текста сообщения) и по нажатию открывает нужный чат.
   Стратегия: сначала сеть, при её отсутствии — копия из кэша. Так обновления сайта приходят сразу.
   Написан без async/await, чтобы работать в старых Chrome/Android WebView. */
var CACHE = "avorerxml-shell-v127";
var SHELL = ["./", "index.html", "css/style.css?v=120", "js/config.js", "js/push.js?v=5", "js/audiodev.js?v=1", "js/notify.js?v=16", "js/emoji.js?v=12", "js/avatars.js?v=4", "js/media.js?v=42", "js/voice.js?v=7", "js/filesend.js?v=1", "js/app.js?v=113",
             "js/stickers.js?v=13", "vendor/lottie_light_canvas.min.js?v=5.13.0",
             "img/chat-doodle.svg", "icons/icon-192.png", "icons/icon-512.png", "icons/icon-round-192.png", "icons/apple-touch-icon.png"];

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

/* ---------- Web Push ---------- */
// Сообщение от сервера: { type: "message", chatId, senderName }. Текста сообщения в нём нет и быть не должно.
function isAppleSafari() {
  var ua = (self.navigator && self.navigator.userAgent) || "";
  return /Safari/.test(ua) && !/Chrome|Chromium|CriOS|FxiOS|EdgiOS|Android/.test(ua) || /iPhone|iPad|iPod/.test(ua);
}

self.addEventListener("push", function (event) {
  var data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { return; }
  if (!data || data.type !== "message" || data.chatId === undefined || data.chatId === null || data.chatId === "") return;

  // Имя, название группы и текст приходят, только если пользователь включил их в настройках уведомлений
  var sender = typeof data.senderName === "string" ? data.senderName.slice(0, 64) : "";
  var chatName = typeof data.chatName === "string" ? data.chatName.slice(0, 80) : "";
  var preview = typeof data.text === "string" ? data.text.slice(0, 160) : "";
  if (sender.toLowerCase() === "axmlai") sender = "ИИ Асистент";   // служебный логин ассистента людям не показываем
  var title = chatName || sender || "AXML";
  var body = preview ? (chatName && sender ? sender + ": " + preview : preview) : (chatName && sender ? sender + ": новое сообщение" : "Новое сообщение");
  var icon = new URL("icons/icon-192.png", self.registration.scope).href;   // существующий значок проекта; отдельного монохромного badge в проекте нет

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
      // Вкладка открыта и в фокусе — сообщение уже пришло по WebSocket, системное окно только мешало бы.
      // Safari требует показывать уведомление на каждый push, поэтому там не пропускаем.
      var shown = false;
      function show() {
        if (shown) return; shown = true;
        return self.registration.showNotification(title, {
          body: body,
          icon: icon,
          tag: "avorerxml-chat-" + data.chatId,   // новые сообщения одного чата заменяют предыдущее уведомление
          renotify: true,
          data: { chatId: data.chatId }
        });
      }
      // Окно в фокусе и именно этот чат открыт — системное окно мешало бы. Если открыт другой чат, уведомление показывает система,
      // а в приложении второго окна нет (см. notify.js). Safari требует показывать уведомление на каждый push.
      var focused = null;
      if (!isAppleSafari()) {
        for (var i = 0; i < list.length; i++) {
          if (list[i].visibilityState === "visible" && list[i].focused) { focused = list[i]; break; }
        }
      }
      if (!focused) return show();
      return new Promise(function (resolve) {
        var channel, timer = setTimeout(function () { resolve(show()); }, 600);   // нет ответа — лучше показать
        try {
          channel = new MessageChannel();
          channel.port1.onmessage = function (reply) {
            clearTimeout(timer);
            resolve(reply && reply.data && reply.data.viewing ? undefined : show());
          };
          focused.postMessage({ type: "avorerxml-viewing", chatId: data.chatId }, [channel.port2]);
        } catch (e) { clearTimeout(timer); resolve(show()); }
      });
    })
  );
});

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var chatId = event.notification.data ? event.notification.data.chatId : null;
  var home = new URL("./", self.registration.scope).href;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
      var i, c;
      for (i = 0; i < list.length; i++) {
        c = list[i];
        if (c.url.indexOf(home) === 0) {
          // вкладка уже есть: передаём ей chatId и выводим на передний план; доступ к чату проверит сервер
          try { c.postMessage({ type: "avorerxml-open-chat", chatId: chatId }); } catch (e) {}
          return c.focus ? c.focus() : undefined;
        }
      }
      // вкладки нет: открываем сайт, chatId идёт в адресе
      return self.clients.openWindow(chatId === null || chatId === undefined ? home : home + "?chat=" + encodeURIComponent(chatId));
    })
  );
});

// Браузер сам заменил или сбросил подписку: воркер не авторизован на сервере, поэтому ничего не отправляет.
// Приложение при следующем входе увидит это и оформит подписку заново (см. js/push.js).
self.addEventListener("pushsubscriptionchange", function () {});
