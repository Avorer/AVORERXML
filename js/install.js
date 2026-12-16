/* Установка AVORERXML как приложения. Отдельный файл: app.js и сервер не затрагиваются.
   ES5, всё в try/catch — на старых браузерах (iOS 9, iPad 2/3) скрипт может только ничего не делать,
   но не может сломать мессенджер. */
(function () {
  "use strict";
  try {
    var KEY = "avorerxml-install-snooze", SNOOZE_MS = 7 * 24 * 3600 * 1000;
    var ua = window.navigator.userAgent || "";
    var deferred = null, banner = null, menuItem = document.getElementById("installItem");

    function standalone() {
      return window.navigator.standalone === true ||
        !!(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
    }
    if (standalone()) return;                       // уже установлено — ничего не показываем

    // iPadOS 13+ выдаёт себя за Mac, поэтому проверяем ещё и сенсорный экран
    var isIOS = /iPad|iPhone|iPod/.test(ua) ||
      (window.navigator.platform === "MacIntel" && window.navigator.maxTouchPoints > 1);
    var isIOSSafari = isIOS && !/CriOS|FxiOS|EdgiOS|OPiOS|YaBrowser|GSA\//.test(ua);

    function snoozed() {
      try { var t = parseInt(window.localStorage.getItem(KEY), 10); return t && (new Date().getTime() - t) < SNOOZE_MS; }
      catch (e) { return false; }
    }
    function snooze() { try { window.localStorage.setItem(KEY, String(new Date().getTime())); } catch (e) {} }

    function hideBanner() { if (banner && banner.parentNode) banner.parentNode.removeChild(banner); banner = null; }

    function makeBanner(html, withInstallButton) {
      if (banner) return;
      banner = document.createElement("div");
      banner.className = "install-banner";
      banner.innerHTML = '<div class="install-text">' + html + '</div>' +
        (withInstallButton ? '<button type="button" class="install-go">Установить</button>' : '') +
        '<button type="button" class="install-close" aria-label="Закрыть">&times;</button>';
      document.body.appendChild(banner);
      banner.querySelector(".install-close").onclick = function () { snooze(); hideBanner(); };
      if (withInstallButton) banner.querySelector(".install-go").onclick = runInstall;
    }

    function iosHelp() {
      return isIOSSafari
        ? 'Чтобы открывать без рамок: нажмите значок <b>«Поделиться»</b> (квадрат со стрелкой) и выберите <b>«На экран «Домой»»</b>.'
        : 'Откройте этот сайт в <b>Safari</b>, затем «Поделиться» → <b>«На экран «Домой»»</b>.';
    }

    function runInstall() {
      if (deferred) {
        var d = deferred; deferred = null;
        try {
          d.prompt();
          if (d.userChoice && d.userChoice.then) d.userChoice.then(function () { hideBanner(); setMenu(false); });
        } catch (e) {}
        return;
      }
      if (isIOS) { hideBanner(); makeBanner(iosHelp(), false); }
    }

    function setMenu(on) {
      if (!menuItem) return;
      menuItem.className = menuItem.className.replace(/\bhidden\b/g, "").replace(/\s+$/, "") + (on ? "" : " hidden");
    }
    if (menuItem) menuItem.onclick = function () {
      var back = document.getElementById("menuBackdrop"); if (back && back.onclick) back.onclick();
      runInstall();
    };

    // Chrome, Edge, Samsung Internet, Opera: браузер сам сообщает, что установка возможна
    window.addEventListener("beforeinstallprompt", function (e) {
      e.preventDefault(); deferred = e; setMenu(true);
      if (!snoozed()) window.setTimeout(function () { if (deferred) makeBanner("Установите AVORERXML как приложение — без адресной строки.", true); }, 3000);
    });
    window.addEventListener("appinstalled", function () { deferred = null; hideBanner(); setMenu(false); });

    // iOS: системного окна установки нет, поэтому показываем подсказку сами
    if (isIOS) {
      setMenu(true);
      if (!snoozed()) window.setTimeout(function () { makeBanner(iosHelp(), false); }, 3000);
    }

    // сервис-воркер — только там, где он поддерживается (iOS 11.3+, Android, ПК)
    if ("serviceWorker" in window.navigator && (window.location.protocol === "https:" || window.location.hostname === "localhost")) {
      window.addEventListener("load", function () {
        try { window.navigator.serviceWorker.register("sw.js").catch(function () {}); } catch (e) {}
      });
    }
  } catch (err) { /* установка — необязательная функция */ }
}());
