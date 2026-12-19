/* Web Push для AVORERXML. Только клиентская часть: приватного VAPID-ключа здесь нет, публичный приходит от сервера.
   Файл ничего не знает об интерфейсе: app.js передаёт свой request() через init() и сам рисует окно «Уведомления».
   ES5 + Promise, всё в try/catch: если браузер не умеет Push, мессенджер работает как раньше.
   В консоль ничего не пишем: endpoint и ключи подписки — это секрет. */
(function () {
  "use strict";

  var FLAG = "avorerxml-push-on";            // «на этом устройстве уведомления включены пользователем»
  var SW_URL = "sw.js";                      // тот же файл, что регистрирует install.js (на xm.avorerxml.ru это /sw.js)
  var request = null;
  var cfg = null;                            // { enabled, publicKey } — ответ pushConfig
  var started = false, syncing = false, busy = false;
  var desktopNotified = {};
  var syncedFor = "";                        // endpoint, уже отправленный серверу в этом сеансе страницы
  var conflict = false;                      // подписка этого браузера принадлежит другому аккаунту

  var ua = (window.navigator && window.navigator.userAgent) || "";
  var isIOS = /iPad|iPhone|iPod/.test(ua) || (window.navigator.platform === "MacIntel" && window.navigator.maxTouchPoints > 1);

  function fail(message, kind) { var e = new Error(message); e.kind = kind || "error"; return e; }
  function flagGet() { try { return window.localStorage.getItem(FLAG) === "1"; } catch (e) { return false; } }
  // В приложении для компьютера уведомления включены по умолчанию (иначе их никто не находит): храним только «выключил сам»
  var FLAG_OFF = "avorerxml-desktop-notify-off";
  function desktopOff() { try { return window.localStorage.getItem(FLAG_OFF) === "1"; } catch (e) { return false; } }
  function desktopSet(on) { try { if (on) window.localStorage.removeItem(FLAG_OFF); else window.localStorage.setItem(FLAG_OFF, "1"); } catch (e) {} }
  function flagSet(on) { try { if (on) window.localStorage.setItem(FLAG, "1"); else window.localStorage.removeItem(FLAG); } catch (e) {} }
  function standalone() {
    return window.navigator.standalone === true ||
      !!(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
  }

  // Преобразование VAPID public key (base64url) в байты для applicationServerKey
  function urlBase64ToUint8Array(base64String) {
    var padding = "=".repeat((4 - base64String.length % 4) % 4);
    var base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    var raw = window.atob(base64), out = new Uint8Array(raw.length), i;
    for (i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  function isDesktopHost() {
    return !!(window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function");
  }

  // { ok: true } или { ok: false, reason: insecure | ios-install | ios-old | no-sw | no-push }
  function support() {
    try {
      if (isDesktopHost()) return { ok: true, desktop: true };
      if (!window.isSecureContext) return { ok: false, reason: "insecure" };
      var hasSw = "serviceWorker" in window.navigator, hasPush = "PushManager" in window, hasNote = "Notification" in window;
      // на iPhone/iPad Web Push есть только у сайта, добавленного на экран «Домой» (iOS/iPadOS 16.4+)
      if (isIOS && !standalone()) return { ok: false, reason: "ios-install" };
      if (isIOS && (!hasPush || !hasNote)) return { ok: false, reason: "ios-old" };
      if (!hasSw) return { ok: false, reason: "no-sw" };
      if (!hasPush || !hasNote) return { ok: false, reason: "no-push" };
      return { ok: true };
    } catch (e) { return { ok: false, reason: "no-push" }; }
  }

  function loadConfig(force) {
    if (cfg && !force) return Promise.resolve(cfg);
    return request("pushConfig", {}).then(function (r) {
      cfg = { enabled: r.enabled === true && typeof r.publicKey === "string" && r.publicKey.length > 0, publicKey: r.publicKey || null };
      return cfg;
    });
  }

  function getRegistration() { return window.navigator.serviceWorker.getRegistration(); }
  // регистрирует (или находит уже зарегистрированный) воркер и ждёт, пока он станет активным
  function ensureRegistration() {
    return window.navigator.serviceWorker.register(SW_URL).then(function (reg) {
      return window.navigator.serviceWorker.ready.then(function () { return reg; });
    });
  }
  function getSubscription() {
    return getRegistration().then(function (reg) { return reg ? reg.pushManager.getSubscription().then(function (s) { return { reg: reg, sub: s }; }) : { reg: null, sub: null }; });
  }

  // подписка создана под другой публичный ключ (его сменили на сервере) — такая уже не принимается
  function sameKey(sub, publicKey) {
    try {
      var have = sub.options && sub.options.applicationServerKey;
      if (!have) return true;
      var a = new Uint8Array(have), b = urlBase64ToUint8Array(publicKey), i;
      if (a.length !== b.length) return false;
      for (i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    } catch (e) { return true; }
  }

  function askPermission() {
    return new Promise(function (resolve) {
      var done = false;
      function finish(p) { if (!done) { done = true; resolve(p); } }
      try {
        var r = window.Notification.requestPermission(finish);   // старые Safari: колбэк
        if (r && r.then) r.then(finish, function () { finish("default"); });
      } catch (e) { finish("default"); }
    });
  }

  function subscribeNow(reg, publicKey) {
    return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) });
  }

  // конфликт аккаунтов сервер сообщает только текстом (кода у ошибки нет)
  function isConflict(e) { return !!e && /другому аккаунту/.test(e.message || ""); }

  function sendSubscription(sub) {
    return request("pushSubscribe", { subscription: sub.toJSON() }).then(function () {
      conflict = false; syncedFor = sub.endpoint;
    });
  }

  function friendly(e) {
    if (!e) return fail("Не удалось выполнить действие.");
    if (e.kind) return e;
    if (isConflict(e)) return fail("Уведомления на этом устройстве уже привязаны к другому аккаунту. Войдите в тот аккаунт и отключите их там, затем включите здесь.", "conflict");
    if (e.name === "NotAllowedError") return fail("Браузер не разрешил уведомления. Проверьте настройки сайта.", "denied");
    if (e.name === "AbortError" || e.name === "InvalidStateError" || e.name === "NotSupportedError" || e.name === "TypeError") {
      var detail = e && e.message ? String(e.message) : "";
      return fail("Не удалось создать Push-подписку (" + e.name + ")" + (detail ? ": " + detail : ". Проверьте поддержку Push API в приложении."), "error");
    }
    return fail((e.name ? e.name + ": " : "") + (e.message || "Не удалось выполнить действие."));
  }

  /* ---------- публичный интерфейс ---------- */
  var Push = {
    init: function (options) { request = options.request; },
    support: support,
    isSupported: function () { return support().ok; },

    // Состояние для окна настроек: on | off | denied | conflict | server-off | unsupported (+ reason)
    state: function () {
      var s = support();
      if (!s.ok) return Promise.resolve({ status: "unsupported", reason: s.reason });
      if (s.desktop) return Promise.resolve({ status: desktopOff() ? "off" : "on", desktop: true });
      if (window.Notification.permission === "denied") return Promise.resolve({ status: "denied" });
      return getSubscription().then(function (r) {
        var on = !!r.sub && window.Notification.permission === "granted";
        if (on && conflict) return { status: "conflict" };
        if (on) return { status: "on" };
        if (cfg && !cfg.enabled) return { status: "server-off" };
        return { status: "off" };
      }).catch(function () { return { status: "off" }; });
    },

    // После успешного входа: берём конфигурацию и синхронизируем уже существующую подписку. Новую без действия пользователя не создаём.
    onLogin: function () {
      if (isDesktopHost()) return Promise.resolve();
      if (started || !request || !support().ok) return Promise.resolve();
      started = true;
      return loadConfig(true).then(function () { return Push.sync(); }).catch(function () { started = false; });
    },

    sync: function () {
      if (syncing || !cfg || !cfg.enabled || !support().ok) return Promise.resolve();
      if (window.Notification.permission !== "granted") return Promise.resolve();
      syncing = true;
      return getSubscription().then(function (r) {
        if (!r.reg) return null;
        if (r.sub && !sameKey(r.sub, cfg.publicKey)) {
          // ключ сервера сменился: старая подписка бесполезна, разрешение уже есть — оформляем заново без вопросов
          return r.sub.unsubscribe().then(function () { return subscribeNow(r.reg, cfg.publicKey); });
        }
        if (!r.sub && flagGet()) return subscribeNow(r.reg, cfg.publicKey);   // браузер сам сбросил подписку, а пользователь её включал
        return r.sub;
      }).then(function (sub) {
        if (!sub || sub.endpoint === syncedFor) return;
        return sendSubscription(sub);
      }).catch(function (e) {
        if (isConflict(e)) conflict = true;
        // остальное (нет связи, лимит устройств) молча: повтор будет при следующем входе, а не по таймеру
      }).then(function () { syncing = false; });
    },

    // Включение из окна настроек; вызывать прямо из обработчика клика (иначе Safari не покажет запрос разрешения)
    enable: function () {
      var s = support();
      if (!s.ok) return Promise.reject(fail("Этот браузер не поддерживает уведомления.", "unsupported"));
      if (s.desktop) { desktopSet(true); return Promise.resolve(); }
      if (busy) return Promise.reject(fail("Подождите, предыдущее действие ещё выполняется.", "busy"));
      busy = true;
      var regPromise = null, publicKey = null;
      function release() { busy = false; }
      // конфигурация обычно уже получена после входа — тогда до запроса разрешения не ждём сеть
      var ready = cfg ? Promise.resolve(cfg) : loadConfig(true);
      function afterConfig(c) {
        if (!c.enabled) throw fail("Уведомления на сервере пока не настроены.", "server-off");
        publicKey = c.publicKey;
        if (window.Notification.permission === "denied") throw fail("Уведомления заблокированы в настройках браузера для этого сайта. Разрешите их и повторите.", "denied");
        regPromise = ensureRegistration();
        regPromise.catch(function () {});
        if (window.Notification.permission === "granted") return "granted";
        return askPermission();
      }
      var first = cfg ? (function () { try { return Promise.resolve(afterConfig(cfg)); } catch (e) { return Promise.reject(e); } }())
                      : ready.then(afterConfig);
      return first.then(function (permission) {
        if (permission !== "granted") throw fail("Вы не разрешили уведомления. Их можно включить позже.", permission === "denied" ? "denied" : "declined");
        return regPromise.catch(function () { throw fail("Не удалось запустить службу уведомлений (service worker).", "sw"); });
      }).then(function (reg) {
        return reg.pushManager.getSubscription().then(function (sub) {
          if (sub && !sameKey(sub, publicKey)) return sub.unsubscribe().then(function () { return { sub: null, created: false }; });
          return { sub: sub, created: false };
        }).then(function (r) {
          if (r.sub) return r;
          return subscribeNow(reg, publicKey).then(function (sub) { return { sub: sub, created: true }; });
        });
      }).then(function (r) {
        return sendSubscription(r.sub).catch(function (e) {
          // новую подписку, которую сервер не принял, не оставляем висеть в браузере
          if (r.created) { try { r.sub.unsubscribe(); } catch (x) {} }
          if (isConflict(e)) conflict = true;
          throw e;
        });
      }).then(function () { flagSet(true); release(); }, function (e) { release(); throw friendly(e); });
    },

    // Отключение: сначала сервер (пока сеанс авторизован), затем браузер
    disable: function () {
      var s = support();
      if (!s.ok) return Promise.reject(fail("Этот браузер не поддерживает уведомления.", "unsupported"));
      if (s.desktop) { desktopSet(false); desktopNotified = {}; return Promise.resolve(); }
      if (busy) return Promise.reject(fail("Подождите, предыдущее действие ещё выполняется.", "busy"));
      busy = true;
      return getSubscription().then(function (r) {
        if (!r.sub) return null;
        return request("pushUnsubscribe", { endpoint: r.sub.endpoint }).then(function () { return r.sub.unsubscribe(); });
      }).then(function () {
        flagSet(false); conflict = false; syncedFor = ""; busy = false;
      }, function (e) {
        busy = false;
        throw fail("Не удалось отключить уведомления на сервере: " + ((e && e.message) || "нет связи") + ". Повторите позже.");
      });
    },

    // Выход из аккаунта: подписка снимается и на сервере, и в браузере, чтобы после выхода уведомления не приходили.
    // Никогда не отклоняется и не ждёт дольше timeout мс — выход не должен зависеть от Push.
    release: function (timeout) {
      if (!request || !support().ok) return Promise.resolve();
      var work = getSubscription().then(function (r) {
        if (!r.sub) return;
        var sub = r.sub;
        return request("pushUnsubscribe", { endpoint: sub.endpoint }).catch(function () {}).then(function () { return sub.unsubscribe(); });
      }).catch(function () {}).then(function () { flagSet(false); conflict = false; syncedFor = ""; });
      return Promise.race([work, new Promise(function (resolve) { window.setTimeout(resolve, timeout || 3000); })]);
    },

    // Системное уведомление приложения для компьютера. Имя и текст приходят уже отфильтрованными по настройкам аккаунта
    // (пустые, если пользователь их отключил); сайт сам решает, показывать ли уведомление.
    notifyDesktop: function (data) {
      if (!isDesktopHost() || desktopOff() || !data || data.chatId === undefined || data.chatId === null) return;
      var sender = typeof data.sender === "string" ? data.sender.replace(/[\r\n]/g, " ").slice(0, 64) : "";
      var chatName = typeof data.chatName === "string" ? data.chatName.replace(/[\r\n]/g, " ").slice(0, 80) : "";
      var body = typeof data.text === "string" ? data.text.replace(/[\r\n]+/g, " ").slice(0, 160) : "";
      var key = String(data.messageId || "");
      if (key && desktopNotified[key]) return;
      if (key) {
        desktopNotified[key] = true;
        var keys = Object.keys(desktopNotified);
        if (keys.length > 200) delete desktopNotified[keys[0]];
      }
      try { window.chrome.webview.postMessage({ type: "avorerxml-notification", sender: sender, chatName: chatName, text: body, flash: data.flash !== false, chatId: String(data.chatId), ai: data.ai === true, avatar: typeof data.avatar === "string" && /^data:image\/(jpeg|png);base64,/.test(data.avatar) && data.avatar.length < 60000 ? data.avatar : "" }); } catch (e) {}
    },

    // Сеанс закончился (в том числе принудительно): подписку в браузере не трогаем, чтобы после повторного входа она синхронизировалась
    reset: function () { started = false; syncing = false; cfg = null; syncedFor = ""; conflict = false; }
  };

  // вернулись на вкладку: подписку, которую браузер мог сбросить или заменить, оформляем заново и отправляем серверу
  try {
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && started && cfg) Push.sync();
    });
  } catch (e) {}

  window.AvorerPush = Push;
}());
