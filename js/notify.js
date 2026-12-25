/* Уведомления AXML: окно «Уведомления и звуки» (вид Telegram Desktop на компьютере и Telegram на телефоне),
   исключения по чатам, звук и всплывающее уведомление внутри приложения.
   Общие настройки (выключатель, личные чаты, группы, исключения, имя и текст) хранит сервер — по ним он решает, слать ли push.
   Звук, громкость и вибрация — только на этом устройстве. ES5, всё в try/catch: без Notify мессенджер работает как раньше. */
(function () {
  "use strict";

  var api = null, state = null, loadingPromise = null;
  var LOCAL_KEY = "avorerxml-notify-local";
  var local = readLocal();
  var audio = null, toastTimer = 0, lastSoundAt = 0;

  function readLocal() {
    var out = { sound: true, volume: 100, vibrate: true, flash: true }, raw, data, key;
    try { raw = window.localStorage.getItem(LOCAL_KEY); data = raw ? JSON.parse(raw) : null; } catch (e) { data = null; }
    if (data && typeof data === "object") for (key in out) if (out.hasOwnProperty(key) && typeof data[key] === typeof out[key]) out[key] = data[key];
    out.volume = Math.max(0, Math.min(100, Math.round(Number(out.volume)) || 0));
    return out;
  }
  function saveLocal() { try { window.localStorage.setItem(LOCAL_KEY, JSON.stringify(local)); } catch (e) {} }
  function esc(s) { return api.escapeHtml(s); }
  function isPhone() {
    try { return !!(window.matchMedia && window.matchMedia("(max-width: 700px), (hover: none)").matches); } catch (e) { return false; }
  }
  function isDesktopHost() { return !!(window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function"); }
  // приложение для Android: системные уведомления показывает сама ОС
  function isNative() { return !!(window.AvorerNativePush && window.AvorerNativePush.isNative && window.AvorerNativePush.isNative()); }
  // звук уведомлений настраивается только в приложениях: в браузере и в «веб-приложении» им заведует система
  function hasSoundSetting() { return isDesktopHost(); }
  function plural(n) {
    var m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return n + " исключение";
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return n + " исключения";
    return n + " исключений";
  }

  /* ---------- состояние на сервере ---------- */
  function load(force) {
    if (state && !force) return Promise.resolve(state);
    if (loadingPromise) return loadingPromise;
    loadingPromise = api.request("notifySettings", {}).then(function (r) {
      state = { settings: r.settings, exceptions: r.exceptions || [] };
      loadingPromise = null;
      return state;
    }, function (e) { loadingPromise = null; throw e; });
    return loadingPromise;
  }
  function apply(result) { state = { settings: result.settings, exceptions: result.exceptions || [] }; return state; }
  function save(patch) {
    var prev = state;
    state = { settings: merge(state.settings, patch), exceptions: state.exceptions };   // сразу показываем результат, сервер подтвердит
    return api.request("notifySettingsSet", patch).then(apply, function (e) { state = prev; throw e; });
  }
  function merge(a, b) { var out = {}, k; for (k in a) if (a.hasOwnProperty(k)) out[k] = a[k]; for (k in b) if (b.hasOwnProperty(k)) out[k] = b[k]; return out; }
  function setException(chatId, mode) {
    return api.request("notifyException", { chatId: chatId, mode: mode }).then(apply);
  }

  // исключения категории, которые что-то меняют: выключенные чаты при включённой категории и наоборот
  function categoryOn(key) { return !!(state.settings.enabled && state.settings[key]); }
  function exceptionsOf(key) {
    var type = key === "dm" ? "dm" : "group", want = state.settings[key] ? "off" : "on", out = [], i;
    for (i = 0; i < state.exceptions.length; i++) if (state.exceptions[i].type === type && state.exceptions[i].mode === want) out.push(state.exceptions[i]);
    return out;
  }
  // off — серый, on — зелёный, mixed — жёлтый: уведомления приходят, но что-то отключено или изменено
  function categoryMode(key) {
    if (!categoryOn(key)) return "off";
    return exceptionsOf(key).length ? "mixed" : "on";
  }
  function masterMode() {
    var s = state.settings, dm = exceptionsOf("dm"), groups = exceptionsOf("groups");
    if (!s.enabled) return "off";
    if (!s.dm && !s.groups && !dm.length && !groups.length) return "off";
    return s.dm && s.groups && !dm.length && !groups.length ? "on" : "mixed";
  }
  function categorySub(key) {
    var n = exceptionsOf(key).length, on = state.settings.enabled && state.settings[key];
    return (on ? "Включены" : "Отключены") + (n ? ", " + plural(n) : "");
  }

  /* ---------- разметка ---------- */
  function toggle(id, mode, label) {
    return '<button id="' + id + '" class="ns-toggle ns-t-' + mode + '" type="button" role="switch" aria-checked="' + (mode === "off" ? "false" : "true") + '" aria-label="' + esc(label) + '"><span class="ns-knob"></span></button>';
  }
  function head(title, back) {
    return '<div class="ns-head">' + (back ? '<button id="nsBack" class="ns-back" type="button" aria-label="Назад">' + api.icon("back", 22) + '</button>' : '') + '<h3 class="ns-title">' + esc(title) + '</h3></div>';
  }
  function row(opts) {
    // opts: id, iconName, iconClass, name, sub, toggleHtml, link (строка открывает страницу), extra
    return '<div id="' + opts.id + '" class="ns-row' + (opts.link ? ' ns-link' : '') + (opts.cls ? ' ' + opts.cls : '') + '"' + (opts.link ? ' role="button" tabindex="0"' : '') + '>' +
      (opts.iconName ? '<span class="ns-ico ' + (opts.iconClass || "") + '">' + api.icon(opts.iconName, 22) + '</span>' : '') +
      '<span class="ns-text"><span class="ns-name">' + opts.name + '</span>' + (opts.sub ? '<span class="ns-sub">' + opts.sub + '</span>' : '') + '</span>' +
      (opts.toggleHtml ? '<span class="ns-sep"></span>' + opts.toggleHtml : '') + (opts.chevron ? '<span class="ns-chev">' + api.icon("chevron", 16) + '</span>' : '') + '</div>';
  }
  function section(title) { return '<div class="ns-section">' + esc(title) + '</div>'; }
  function wrap(inner) { return '<div class="ns ' + (isPhone() ? "ns-phone" : "ns-pc") + '">' + inner + '</div>'; }

  function previewHtml() {
    var s = state.settings, title = s.showName ? "Алиса" : "AXML", body = s.showText ? "Привет! Как дела? 😊" : "Новое сообщение";
    return '<div class="ns-preview"><div class="ns-pv-card"><div class="ns-pv-av' + (s.showName ? '' : ' ns-pv-brand') + '">' + (s.showName ? "А" : "") + '</div>' +
      '<div class="ns-pv-text"><b>' + esc(title) + '</b><span>' + esc(body) + '</span></div></div>' +
      '<div class="ns-chips">' + chip("nsChipName", s.showName, "Имя") + chip("nsChipText", s.showText, "Текст") + '</div></div>';
  }
  function chip(id, on, label) {
    return '<button id="' + id + '" class="ns-chip' + (on ? ' on' : '') + '" type="button" aria-pressed="' + (on ? "true" : "false") + '"><span class="ns-check">' + (on ? api.icon("check", 14) : "") + '</span>' + label + '</button>';
  }

  /* ---------- устройства звука: микрофон, динамик, громкость, проверка (браузер и компьютер; на Android нет) ---------- */
  var METER_BARS = 30;
  // в APK (Capacitor) выбор устройств ввода и вывода звука не нужен: им заведует Android
  function inCapacitor() { return !!(window.Capacitor || window.AvorerDeviceMemory); }
  function voiceAvailable() { return !isNative() && !inCapacitor() && !!(window.AvorerAudio && window.AvorerAudio.supported()); }
  function voiceHtml() {
    var c = window.AvorerAudio.config(), sink = window.AvorerAudio.sinkSupported(), bars = "", i;
    for (i = 0; i < METER_BARS; i++) bars += '<span class="vs-bar"></span>';
    return '<div class="ns-section">Голос и звук</div><div class="vs-box">' +
      '<div class="vs-row"><div class="vs-col"><label class="vs-label" for="vsIn">Микрофон</label><select id="vsIn" class="vs-select"><option value="">По умолчанию</option></select></div>' +
      '<div class="vs-col"><label class="vs-label" for="vsOut">Динамик</label><select id="vsOut" class="vs-select"' + (sink ? '' : ' disabled') + '><option value="">' + (sink ? "По умолчанию" : "Выбор не поддерживается") + '</option></select></div></div>' +
      '<div class="vs-row"><div class="vs-col"><div class="vs-label"><span>Громкость микрофона</span></div><input id="vsInVol" class="vs-range" type="range" min="0" max="100" step="1" value="' + c.inVol + '" aria-label="Громкость микрофона"></div>' +
      '<div class="vs-col"><div class="vs-label"><span>Громкость динамика</span></div><input id="vsOutVol" class="vs-range" type="range" min="0" max="100" step="1" value="' + c.outVol + '" aria-label="Громкость динамика"></div></div>' +
      '<div class="vs-row vs-test"><button id="vsTest" class="vs-test-btn" type="button">Проверка микрофона</button><span id="vsMeter" class="vs-meter" aria-hidden="true">' + bars + '</span></div>' +
      '<div id="vsNote" class="vs-note"></div></div>';
  }
  function fillSelect(node, list, current, fallback) {
    var html = '<option value="">По умолчанию</option>', i, found = false, label;
    for (i = 0; i < list.length; i++) {
      label = list[i].label || (fallback + " " + (i + 1));
      if (list[i].id === current) found = true;
      html += '<option value="' + esc(list[i].id) + '">' + esc(label) + '</option>';
    }
    node.innerHTML = html;
    node.value = found ? current : "";
  }
  function refreshDevices() {
    var A = window.AvorerAudio;
    if (!el("vsIn")) return;
    A.devices().then(function (d) {
      var c = A.config();
      if (!el("vsIn")) return;
      fillSelect(el("vsIn"), d.inputs, c.inId, "Микрофон");
      if (A.sinkSupported()) fillSelect(el("vsOut"), d.outputs, c.outId, "Динамик");
      if (!d.labels) text(el("vsNote"), "Названия устройств появятся после проверки микрофона: браузер сначала спросит доступ.");
      else text(el("vsNote"), "");
    });
  }
  function paintMeter(level) {
    var box = el("vsMeter"), nodes, i, lit;
    if (!box) return;
    nodes = box.children; lit = Math.round(level * nodes.length);
    for (i = 0; i < nodes.length; i++) nodes[i].className = i < lit ? "vs-bar on" : "vs-bar";
  }
  function bindVoice() {
    var A = window.AvorerAudio, btn;
    if (!el("vsIn")) return;
    A.stopTest();
    refreshDevices();
    el("vsIn").onchange = function () { A.set({ inId: this.value }); if (A.testing()) startMeter(); };
    el("vsOut").onchange = function () { A.set({ outId: this.value }); if (window.AvorerAudio) A.prepareContext(audio); };
    function slider(id, labelId, key) {
      var node = el(id);
      node.setAttribute("style", sliderStyle(Number(node.value)));
      node.oninput = function () { var v = Math.round(Number(this.value)) || 0; text(el(labelId), v + "%"); this.setAttribute("style", sliderStyle(v)); var p = {}; p[key] = v; A.set(p); };
    }
    slider("vsInVol", "vsInLabel", "inVol"); slider("vsOutVol", "vsOutLabel", "outVol");
    btn = el("vsTest");
    function startMeter() {
      A.startTest(paintMeter, function () { if (el("vsTest")) { text(el("vsTest"), "Проверка микрофона"); paintMeter(0); } }).then(function () {
        if (el("vsTest")) text(el("vsTest"), "Остановить");
        refreshDevices();
        // модальное окно закрыли или перерисовали: проверку останавливаем
        var guard = window.setInterval(function () { if (!A.testing()) window.clearInterval(guard); else if (!el("vsTest")) { window.clearInterval(guard); A.stopTest(); } }, 400);
      }, function (e) {
        text(el("vsNote"), e && (e.name === "NotAllowedError" || e.name === "SecurityError") ? "Нет доступа к микрофону. Разрешите его в настройках браузера или системы." : "Микрофон не найден или занят другим приложением.");
      });
    }
    btn.onclick = function () { if (A.testing()) A.stopTest(); else startMeter(); };
  }

  /* ---------- главная страница ---------- */
  function mainPage(back, deviceInfo) {
    var phone = isPhone(), html, s = state.settings, desktop = isDesktopHost();
    var deviceRow = deviceInfo && deviceInfo.status !== "unsupported" ? row({
      id: "nsDevice", iconName: "bell", iconClass: "c-blue", cls: "ns-static",
      name: phone ? "Уведомления на устройстве" : "Уведомления на рабочем столе",
      sub: deviceInfo.status === "denied" ? (deviceInfo.native ? "Разрешение запрещено в настройках устройства" : "Заблокированы в браузере") : deviceInfo.status === "conflict" ? "Привязаны к другому аккаунту" : deviceInfo.status === "server-off" ? "Недоступны на сервере" : "",
      toggleHtml: toggle("nsDeviceToggle", deviceInfo.status === "on" ? "on" : "off", "Уведомления на устройстве")
    }) : "";
    var unsupported = deviceInfo && deviceInfo.status === "unsupported" ? '<div class="ns-hint">' + esc(api.unsupportedText(deviceInfo.reason)) + '</div>' : "";
    var flashRow = desktop ? row({ id: "nsFlash", iconName: "taskbar", cls: "ns-static", name: "Анимация иконки на панели задач", toggleHtml: toggle("nsFlashToggle", local.flash ? "on" : "off", "Анимация иконки на панели задач") }) : "";
    var soundRow = hasSoundSetting() ? row({ id: "nsSound", iconName: "speaker", iconClass: "c-green", cls: "ns-static", name: "Звук", toggleHtml: toggle("nsSoundToggle", local.sound ? "on" : "off", "Звук") }) : "";
    var vibrateRow = phone && !isNative() && window.navigator && window.navigator.vibrate ? row({ id: "nsVibrate", iconName: "vibrate", iconClass: "c-purple", cls: "ns-static", name: "Вибрация", toggleHtml: toggle("nsVibrateToggle", local.vibrate ? "on" : "off", "Вибрация") }) : "";
    var volume = '<div class="ns-volume"><div class="ns-vol-head"><span>Громкость</span><span id="nsVolLabel">' + local.volume + '%</span></div><input id="nsVolume" type="range" min="0" max="100" step="1" value="' + local.volume + '" aria-label="Громкость"></div>';
    var master = row({ id: "nsMaster", cls: "ns-static ns-master", name: "Показывать уведомления", sub: "На всех устройствах", toggleHtml: toggle("nsMasterToggle", masterMode(), "Показывать уведомления") });
    var cats = row({ id: "nsDm", link: true, iconName: "user", iconClass: "c-blue", name: "Личные чаты", sub: categorySub("dm"), toggleHtml: toggle("nsDmToggle", categoryMode("dm"), "Личные чаты"), chevron: phone }) +
      row({ id: "nsGroups", link: true, iconName: "members", iconClass: "c-green", name: "Группы", sub: categorySub("groups"), toggleHtml: toggle("nsGroupsToggle", categoryMode("groups"), "Группы"), chevron: phone });
    if (phone) {
      html = head("Уведомления", back) + '<div class="ns-scroll sm-scroll">' +
        '<div class="ns-card">' + master + '</div>' +
        section("Уведомления о сообщениях") + '<div class="ns-card">' + cats + '</div>' +
        section("Это устройство") + '<div class="ns-card">' + deviceRow + '</div>' + unsupported +
        section("Настройки уведомлений") + '<div class="ns-card">' + soundRow + vibrateRow +
          row({ id: "nsText", cls: "ns-static", name: "Показывать текст", toggleHtml: toggle("nsTextToggle", s.showText ? "on" : "off", "Показывать текст") }) + '</div>' +
        '<div class="ns-card ns-card-gap">' + row({ id: "nsNames", cls: "ns-static", name: "Имена в уведомлениях", toggleHtml: toggle("nsNamesToggle", s.showName ? "on" : "off", "Имена в уведомлениях") }) + '</div>' +
        (desktop ? toastPosHtml() : '') + (voiceAvailable() ? voiceHtml() : '') + '</div>';
    } else {
      html = head("Уведомления и звуки", back) + '<div class="ns-scroll sm-scroll">' + master + '<div class="ns-band"></div>' +
        section("Общие настройки") + deviceRow + unsupported + flashRow + soundRow +
        (desktop ? '<div class="ns-section ns-section-vol">Громкость</div>' + volume.replace('<div class="ns-vol-head"><span>Громкость</span>', '<div class="ns-vol-head"><span></span>') : '') +
        '<div class="ns-band ns-band-dark">' + previewHtml() + '</div>' +
        section("Уведомления из чатов") + cats + (desktop ? toastPosHtml() : '') + (voiceAvailable() ? voiceHtml() : '') + '</div>';
    }
    return wrap(html);
  }

  function bindMain(back, deviceInfo) {
    var serial = api.serial();
    function again() { if (serial === api.serial()) showMain(back); }
    function fail(e) {
      if (serial !== api.serial()) return;
      if (e && e.code === "auth") { api.signOut("Сессия завершена. Войдите снова."); return; }
      api.flash((e && e.message) || "Не удалось сохранить настройку.", 3500);
      showMain(back);
    }
    function stop(ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); }
    function onToggle(id, handler) { var node = el(id); if (node) node.onclick = function (ev) { stop(ev); handler(); }; }
    if (el("nsBack")) el("nsBack").onclick = back;
    onToggle("nsMasterToggle", function () {
      var anyCategory = state.settings.dm || state.settings.groups;
      // включение: общий выключатель и, если обе категории были выключены, обе категории; исключения сохраняются
      save(masterMode() === "off" ? { enabled: true, dm: anyCategory ? state.settings.dm : true, groups: anyCategory ? state.settings.groups : true } : { enabled: false }).then(again, fail);
      again();
    });
    onToggle("nsDmToggle", function () { save(categoryOn("dm") ? { dm: false } : { dm: true, enabled: true }).then(again, fail); again(); });
    onToggle("nsGroupsToggle", function () { save(categoryOn("groups") ? { groups: false } : { groups: true, enabled: true }).then(again, fail); again(); });
    if (el("nsDm")) el("nsDm").onclick = function () { showCategory("dm", back); };
    if (el("nsGroups")) el("nsGroups").onclick = function () { showCategory("groups", back); };
    onToggle("nsSoundToggle", function () {
      local.sound = !local.sound; saveLocal();
      if (local.sound && isDesktopHost()) playSound(true);
      if (isNative() && window.AvorerNativePush.syncSound) { try { window.AvorerNativePush.syncSound(!local.sound); } catch (e) {} }   // сервер выбирает «тихий» канал системных уведомлений
      again();
    });
    onToggle("nsVibrateToggle", function () { local.vibrate = !local.vibrate; saveLocal(); if (local.vibrate) vibrate(); again(); });
    onToggle("nsFlashToggle", function () { local.flash = !local.flash; saveLocal(); again(); });
    onToggle("nsTextToggle", function () { save({ showText: !state.settings.showText }).then(again, fail); again(); });
    onToggle("nsNamesToggle", function () { save({ showName: !state.settings.showName }).then(again, fail); again(); });
    if (el("nsChipName")) el("nsChipName").onclick = function () { save({ showName: !state.settings.showName }).then(again, fail); again(); };
    if (el("nsChipText")) el("nsChipText").onclick = function () { save({ showText: !state.settings.showText }).then(again, fail); again(); };
    onToggle("nsDeviceToggle", function () {
      // вызов прямо в клике: так браузер разрешает показать запрос на уведомления
      var push = deviceInfo.native ? window.AvorerNativePush : window.AvorerPush;
      var action = deviceInfo.status === "on" ? push.disable : push.enable, promise;
      try { promise = action(); } catch (e) { promise = Promise.reject(e); }
      promise.then(again, fail);
    });
    if (el("nsVolume")) {
      el("nsVolume").oninput = function () {
        local.volume = Math.round(Number(this.value)) || 0;
        text(el("nsVolLabel"), local.volume + "%");
        var track = this; track.setAttribute("style", sliderStyle(local.volume));
      };
      el("nsVolume").onchange = function () { saveLocal(); playSound(true); };
      el("nsVolume").setAttribute("style", sliderStyle(local.volume));
    }
  }

  /* ---------- приложение для компьютера: расположение и число окон уведомлений ---------- */
  var toastPrefs = { corner: "br", count: 3 }, toastListening = false;
  var CORNERS = ["tl", "tr", "bl", "br"];
  function hostSend(data) { try { window.chrome.webview.postMessage(data); } catch (e) {} }
  function cardHtml() { return '<span class="ns-mon-card"><i class="ns-mon-ava"></i><i class="ns-mon-l1"></i><i class="ns-mon-l2"></i><i class="ns-mon-dot"></i></span>'; }
  function toastPosInner() {
    var html = '<div class="ns-tp-title">Расположение на экране</div><div class="ns-mon"><div class="ns-mon-bezel"><div class="ns-mon-screen">', i, k, c, n, count = '';
    for (i = 0; i < CORNERS.length; i++) {
      c = CORNERS[i];
      html += '<button type="button" class="ns-mon-c ns-mon-' + c + (c === toastPrefs.corner ? ' sel' : '') + '" data-corner="' + c + '" aria-label="Угол экрана">';
      n = c === toastPrefs.corner ? toastPrefs.count : 1;
      for (k = 0; k < n; k++) html += cardHtml();
      html += '</button>';
    }
    html += '</div></div><div class="ns-mon-neck"></div><div class="ns-mon-foot"></div></div><div class="ns-tp-title">Количество уведомлений</div><div class="ns-cnt">';
    for (i = 1; i <= 5; i++) count += '<button type="button" class="ns-cnt-b' + (i === toastPrefs.count ? ' on' : '') + '" data-count="' + i + '"><i></i><span>' + i + '</span></button>';
    return html + count + '</div>';
  }
  function toastPosHtml() { return '<div id="nsToastPos" class="ns-tp">' + toastPosInner() + '</div>'; }
  function bindToastPos() {
    var box = el("nsToastPos"), nodes, i;
    if (!box) return;
    box.innerHTML = toastPosInner();
    nodes = box.getElementsByTagName("button");
    for (i = 0; i < nodes.length; i++) nodes[i].onclick = function () {
      var corner = this.getAttribute("data-corner"), count = this.getAttribute("data-count");
      if (corner) toastPrefs.corner = corner;
      if (count) toastPrefs.count = Number(count);
      hostSend({ type: "avorerxml-toast-settings-set", corner: toastPrefs.corner, count: toastPrefs.count });
      bindToastPos();
    };
  }
  function listenToastPrefs() {
    if (toastListening || !isDesktopHost() || !window.chrome.webview.addEventListener) return;
    toastListening = true;
    window.chrome.webview.addEventListener("message", function (ev) {
      var d = ev && ev.data;
      if (!d || d.type !== "avorerxml-toast-settings") return;
      if (CORNERS.indexOf(d.corner) >= 0) toastPrefs.corner = d.corner;
      if (d.count >= 1 && d.count <= 5) toastPrefs.count = Math.round(d.count);
      bindToastPos();
    });
  }
  function sliderStyle(v) { return "background-size: " + v + "% 100%;"; }
  function el(id) { return document.getElementById(id); }
  function text(node, value) { if (node) node.textContent = value; }

  // перерисовка той же страницы (после тумблера) не должна сбрасывать прокрутку вверх
  function openKeep(html, page) {
    var prev = document.querySelector(".ns-scroll"), top = prev && prev.getAttribute("data-page") === page ? prev.scrollTop : 0, next;
    api.openModal(html);
    next = document.querySelector(".ns-scroll");
    if (next) next.setAttribute("data-page", page);
    return top;
  }
  function restoreTop(top) {
    var next = document.querySelector(".ns-scroll");
    if (next && top) next.scrollTop = top;
  }
  function showMain(back) {
    function paint(info) {
      var top = openKeep(mainPage(back, info), "main");
      api.fitModal(true, "ns-host");
      restoreTop(top);
      bindMain(back, info);
      if (voiceAvailable()) bindVoice();
      if (isDesktopHost()) { listenToastPrefs(); bindToastPos(); hostSend({ type: "avorerxml-toast-settings-get" }); }
    }
    var pushApi = isNative() ? window.AvorerNativePush : window.AvorerPush;
    var deviceInfoPromise = pushApi ? pushApi.state() : Promise.resolve({ status: "unsupported", reason: "no-push" });
    Promise.all([load(false), deviceInfoPromise]).then(function (r) { paint(r[1]); }, function (e) {
      if (e && e.code === "auth") { api.signOut("Сессия завершена. Войдите снова."); return; }
      api.openModal(wrap(head("Уведомления", back) + '<div class="ns-scroll"><div class="ns-hint">Не удалось загрузить настройки. Проверьте соединение и откройте окно ещё раз.</div></div>'));
      if (el("nsBack")) el("nsBack").onclick = back;
    });
  }

  /* ---------- страница категории и добавление исключения ---------- */
  function chatsOf(key) {
    var all = api.chats(), out = [], i, c;
    for (i = 0; i < all.length; i++) {
      c = all[i];
      if (key === "dm" ? c.type === "user" : c.type === "group") out.push(c);
    }
    return out;
  }
  function avatarOf(item) {
    var initial = esc(String(item.name || "?").charAt(0).toUpperCase());
    if (item.isAi || String(item.name) === "ИИ Асистент" || String(item.login || "").toLowerCase() === "axmlai") return '<div class="avatar system ai ns-av">' + api.icon("robot", 22) + '</div>';
    if (item.type === "group") return '<div class="avatar group ns-av">' + (api.groupAvatar(item.chatId, item.avatarUrl) || initial) + '</div>';
    return '<div class="avatar ns-av"' + api.avatarAttr(item.name) + '>' + initial + '</div>';
  }
  function showCategory(key, back) {
    var title = key === "dm" ? "Личные чаты" : "Группы", serialAtOpen;
    load(false).then(function () {
      var on = !!state.settings[key] && state.settings.enabled, list = exceptionsOf(key), html, i, chat, byId = {}, all = chatsOf(key);
      for (i = 0; i < all.length; i++) byId[all[i].chatId] = all[i];
      html = head(title, true) + '<div class="ns-scroll sm-scroll">' + section(key === "dm" ? "Уведомления из личных чатов" : "Уведомления из групп") +
        row({ id: "nsCatToggleRow", cls: "ns-static", iconName: "bell", iconClass: "c-blue", name: "Включить уведомления", toggleHtml: toggle("nsCatToggle", on ? "on" : "off", "Включить уведомления") }) +
        '<div class="ns-band"></div>' +
        '<button id="nsAdd" class="ns-add" type="button"><span class="ns-ico">' + api.icon(key === "dm" ? "invite" : "plus", 22) + '</span><span>Добавить исключение</span></button>';
      for (i = 0; i < list.length; i++) {
        chat = byId[list[i].chatId] || { type: list[i].type === "dm" ? "user" : "group", name: list[i].name, chatId: list[i].chatId, avatarUrl: list[i].avatarUrl };
        html += '<div class="ns-row ns-ex">' + avatarOf(chat) + '<span class="ns-text"><span class="ns-name">' + esc(list[i].name) + '</span><span class="ns-sub">' + (list[i].mode === "on" ? "Уведомления" : "Без уведомлений") + '</span></span>' +
          '<button class="ns-remove" type="button" data-chat="' + list[i].chatId + '">Убрать</button></div>';
      }
      html += '</div>';
      var topCat = openKeep(wrap(html), "cat-" + key);
      api.fitModal(true, "ns-host");
      restoreTop(topCat);
      api.refreshAvatars();
      serialAtOpen = api.serial();
      el("nsBack").onclick = function () { showMain(back); };
      el("nsCatToggle").onclick = function () {
        var patch = {}; patch[key] = !on; if (!on) patch.enabled = true;
        save(patch).then(function () { if (serialAtOpen === api.serial()) showCategory(key, back); }, function (e) { api.flash((e && e.message) || "Не удалось сохранить настройку.", 3500); });
        showCategory(key, back);
      };
      el("nsAdd").onclick = function () { showAdd(key, back); };
      var buttons = document.getElementsByClassName("ns-remove"), n;
      for (n = 0; n < buttons.length; n++) buttons[n].onclick = function () {
        var id = Number(this.getAttribute("data-chat"));
        this.disabled = true;
        setException(id, null).then(function () { if (serialAtOpen === api.serial()) showCategory(key, back); }, function (e) { api.flash((e && e.message) || "Не удалось убрать исключение.", 3500); });
      };
    }, function () { showMain(back); });
  }
  function showAdd(key, back) {
    var defaultOn = !!state.settings[key] && state.settings.enabled, taken = {}, i, list = [], all = chatsOf(key), html, serialAtOpen;
    for (i = 0; i < exceptionsOf(key).length; i++) taken[exceptionsOf(key)[i].chatId] = true;
    for (i = 0; i < all.length; i++) if (!taken[all[i].chatId]) list.push(all[i]);
    html = '<div class="ns-head"><button id="nsBack" class="ns-back" type="button" aria-label="Назад">' + api.icon("back", 22) + '</button><h3 class="ns-title">Добавить исключение</h3></div><div class="ns-scroll sm-scroll">' +
      '<div class="ns-hint">' + (defaultOn ? "Выберите чат, из которого уведомления приходить не будут." : "Выберите чат, из которого уведомления будут приходить.") + '</div>';
    if (!list.length) html += '<div class="ns-hint">Подходящих чатов нет.</div>';
    for (i = 0; i < list.length; i++) html += '<button class="ns-row ns-pick" type="button" data-chat="' + list[i].chatId + '">' + avatarOf(list[i]) + '<span class="ns-text"><span class="ns-name">' + esc(list[i].name) + '</span></span></button>';
    html += '</div>';
    api.openModal(wrap(html));
    api.fitModal(true, "ns-host");
    api.refreshAvatars();
    serialAtOpen = api.serial();
    el("nsBack").onclick = function () { showCategory(key, back); };
    var picks = document.getElementsByClassName("ns-pick"), n;
    for (n = 0; n < picks.length; n++) picks[n].onclick = function () {
      var id = Number(this.getAttribute("data-chat"));
      setException(id, defaultOn ? "off" : "on").then(function () { if (serialAtOpen === api.serial()) showCategory(key, back); }, function (e) { api.flash((e && e.message) || "Не удалось добавить исключение.", 3500); });
    };
  }

  /* ---------- звук и вибрация ---------- */
  function audioContext() {
    var Ctor = window.AudioContext || window.webkitAudioContext;
    if (!audio) { if (!Ctor) return null; try { audio = new Ctor(); } catch (e) { return null; } }
    try { if (audio.state === "suspended" && audio.resume) audio.resume(); } catch (e2) {}
    return audio;
  }
  // Короткий «дзынь», как у системных уведомлений телефона: чистый тон с быстрым затуханием и тихим верхним обертоном
  function playSound(force) {
    var now = new Date().getTime(), ctx, volume = local.volume / 100, t;
    if (!isDesktopHost()) return;   // в браузере и на телефоне звук у системных уведомлений
    if (!force && (!local.sound || now - lastSoundAt < 1600)) return;
    if (!volume) return;
    lastSoundAt = now;
    ctx = audioContext();
    if (!ctx) return;
    if (window.AvorerAudio) window.AvorerAudio.prepareContext(ctx);
    try {
      t = ctx.currentTime + 0.02;
      bell(ctx, t, 1567.98, 0.34 * volume, 0.9);
      bell(ctx, t, 3135.96, 0.09 * volume, 0.35);
      bell(ctx, t, 4186.0, 0.035 * volume, 0.18);
    } catch (e) {}
  }
  function bell(ctx, at, freq, level, length) {
    var osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.type = "sine"; osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, level), at + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start(at); osc.stop(at + length + 0.05);
  }
  function vibrate() { try { if (window.navigator.vibrate) window.navigator.vibrate(40); } catch (e) {} }
  // iOS и Safari разрешают звук только после касания: готовим AudioContext при первом нажатии
  function unlock() {
    audioContext();
    document.removeEventListener("click", unlock, true);
    document.removeEventListener("touchend", unlock, true);
  }

  /* ---------- входящее сообщение ---------- */
  function categoryKeyOf(chat) { return chat && chat.type === "group" ? "groups" : "dm"; }
  // нужно ли показывать уведомление по этому чату (решение по настройкам аккаунта)
  function allowed(chat, chatId) {
    var key, i, mode = null;
    if (!state) return true;                       // настройки ещё не загрузились: ведём себя как раньше
    if (!state.settings.enabled) return false;
    key = categoryKeyOf(chat);
    for (i = 0; i < state.exceptions.length; i++) if (String(state.exceptions[i].chatId) === String(chatId)) mode = state.exceptions[i].mode;
    if (mode === "on") return true;
    if (mode === "off") return false;
    return !!state.settings[key];
  }
  function systemAllowed() { try { return !!(window.Notification && window.Notification.permission === "granted"); } catch (e) { return false; } }
  function previewText(message) {
    var t = message && typeof message.text === "string" ? message.text.replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "") : "";
    if (t) return t.length > 120 ? t.slice(0, 120) + "…" : t;
    if (message && message.sticker) return "Стикер";
    if (message && message.attachments && message.attachments.length) return message.attachments[0].mediaType === "video" ? "Видео" : "Фото";
    return "";
  }
  function senderLabel(login) { return String(login).toLowerCase() === "axmlai" ? "ИИ Асистент" : String(login); }

  // data — событие WebSocket {type:"message", message, chat}; ctx: { chatItem, viewing }
  // viewing — этот чат сейчас открыт на виду. Возвращает true, если уведомление показано или передано системе.
  function incoming(data, ctx) {
    var message = data && data.message, chat = ctx && ctx.chatItem, name, text, s;
    if (!state || !message || !message.from) return false;
    if (ctx.viewing || !allowed(chat || data.chat, message.chatId)) return false;
    s = state.settings;
    name = senderLabel(message.from);
    text = s.showText ? previewText(message) : "";
    var chatName = chat && chat.type === "group" ? chat.name : (data.chat && data.chat.type === "group" && data.chat.name ? data.chat.name : "");
    playSound(false);
    if (local.vibrate && isPhone() && !isNative()) vibrate();
    // приложение для компьютера всегда показывает своё окно уведомления (в выбранном углу, с аватаркой), открыто приложение или свёрнуто в трей
    if (isDesktopHost()) return "desktop";
    // Android: системное уведомление уже показано ОС, второе внутри приложения не нужно
    if (isNative()) return true;
    // в браузере при разрешённых системных уведомлениях второе окно внутри страницы не нужно: сообщение покажет система
    if (ctx.windowActive && !systemAllowed()) toast({ chatId: message.chatId, name: s.showName ? (chatName || name) : "AXML", sub: s.showName && chatName ? name : "", text: text || "Новое сообщение", login: s.showName && !chatName ? message.from : "", group: !!chatName, chat: chat || data.chat, ai: !chatName && String(message.from).toLowerCase() === "axmlai" });
    return true;
  }
  // данные для системного уведомления приложения для Windows: имя/название и текст по настройкам
  function desktopPayload(data, chatItem) {
    var s = state.settings, message = data.message, name = senderLabel(message.from);
    var chatName = chatItem && chatItem.type === "group" ? chatItem.name : "";
    return {
      messageId: message.id, chatId: message.chatId,
      sender: s.showName ? name : "", chatName: s.showName ? chatName : "",
      text: s.showText ? previewText(message) : "", flash: local.flash,
      ai: !chatName && String(message.from).toLowerCase() === "axmlai"
    };
  }

  /* ---------- уведомление внутри приложения ---------- */
  function toast(info) {
    var node = el("nsToast"), initial = esc(String(info.name || "A").charAt(0).toUpperCase());
    if (!node) { node = document.createElement("div"); node.id = "nsToast"; node.className = "ns-toast hidden"; document.body.appendChild(node); }
    node.innerHTML = '<button class="ns-toast-body" type="button"><span class="avatar ns-toast-av' + (info.ai ? " system ai" : info.group ? " group" : (!info.login ? " ns-toast-brand" : "")) + '"' + (info.login && !info.group && !info.ai ? api.avatarAttr(info.login) : "") + '>' + (info.ai ? api.icon("robot", 22) : info.group && info.chat ? (api.groupAvatar(info.chatId, info.chat.avatarUrl) || initial) : initial) + '</span>' +
      '<span class="ns-toast-text"><b>' + esc(info.name) + '</b>' + (info.sub ? '<i>' + esc(info.sub) + '</i>' : '') + '<span>' + esc(info.text) + '</span></span></button>' +
      '<button class="ns-toast-x" type="button" aria-label="Закрыть">×</button>';
    api.refreshAvatars(node);
    node.className = "ns-toast";
    node.getElementsByClassName("ns-toast-body")[0].onclick = function () { hideToast(); api.openChat(info.chatId); };
    node.getElementsByClassName("ns-toast-x")[0].onclick = hideToast;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(hideToast, 6000);
  }
  function hideToast() {
    var node = el("nsToast");
    window.clearTimeout(toastTimer);
    if (node && node.className.indexOf("hidden") < 0) node.className = "ns-toast hidden";
  }

  /* ---------- публичный интерфейс ---------- */
  window.AvorerNotify = {
    // разметка окон в этом же стиле для других страниц настроек (js/app.js, js/devicecache.js)
    ui: {
      isPhone: isPhone, head: head, row: row, section: section, wrap: wrap, toggle: toggle,
      api: function () { return api; }
    },
    // api: request, escapeHtml, icon, avatarAttr, refreshAvatars(node?), groupAvatar(id, url), chats(), openChat(id), openModal, fitModal, serial, flash, signOut, unsupportedText
    init: function (options) {
      api = options;
      document.addEventListener("click", unlock, true);
      document.addEventListener("touchend", unlock, true);
    },
    onLogin: function () { state = null; load(true).catch(function () {}); },
    reset: function () { state = null; loadingPromise = null; hideToast(); },
    refresh: function () { if (state) load(true).catch(function () {}); else load(false).catch(function () {}); },
    // свежие настройки с сервера (с другого устройства их могли поменять); при ошибке показываем сохранённые
    open: function (back) { load(true).then(function () { showMain(back); }, function () { showMain(back); }); },
    incoming: incoming,
    desktopPayload: desktopPayload,
    ready: function () { return !!state; },
    sound: playSound
  };
}());
