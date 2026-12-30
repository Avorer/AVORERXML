(function () {
  "use strict";

  var API = (window.AVORERXML_CONFIG && window.AVORERXML_CONFIG.websocket) || "wss://xm-api.avorerxml.ru/ws";
  var socket = null, retryTimer = null, retryDelay = 1000, requestId = 0;
  var pending = {}, token = "", myLogin = "", chats = [], currentChat = null;
  var oldestMessageId = null, canLoadMore = false, activeTab = "all", currentFilter = "";
  var history = [], knownIds = {}, deletedIds = {};   // сообщения открытого чата; deletedIds защищает от возврата удалённых сообщений
  var chatVersion = 0;               // растёт при смене чата: опоздавшие ответы отбрасываются
  var syncAfter = null, syncRun = 0, syncTimer = null; // с какого id дочитывать пропущенное
  // приглашения: токен из ?invite= живёт в адресе, пока приглашение не обработано
  var pendingInvite = readInviteParam(), joining = false;
  var pendingProfile = readProfileParam(), profileChecked = false, profileLogin = "", profileUrl = "";
  var modalSerial = 0, modalView = "", invitesChatId = null; // что сейчас открыто в окне
  var linkMemory = null;
  var pendingChat = readChatParam(); // чат из уведомления: ?chat= в адресе или сообщение от service worker, ждёт входа в аккаунт
  var pendingTelegram = readTelegramLink(), stickersAvailable = false;
  // прочтение: myRead — докуда прочитано мной, readSent — докуда уже отправлено серверу
  var myRead = 0, readSent = 0, readTimer = null, receiptRun = 0;
  var presence = {}, presenceAsked = {}, presenceBusy = false; // только свежие данные сервера
  var pinging = 0, membersList = [], membersChatId = null, groupAvatars = {}, groupAvatarQueue = [], groupAvatarActive = 0, groupAvatarEpoch = 0, groupSettingsPainter = null;
  var readersOpen = false, menuMessageId = null, selected = {}, drag = null, dragEnd = 0, press = null, lastLongPress = 0, lastTouch = 0, menuGuard = 0;
  var hasActivity = false; // системные чаты стоят первыми, пока нет ни одной переписки (считается по данным сервера, переживает перезагрузку) в любом чате
  var el = function (id) { return document.getElementById(id); };
  window.AvorerStickers.init({ token: function () { return token; }, mediaPath: apiMediaPath });
  if (window.AvorerPush) window.AvorerPush.init({ request: request }); // Web Push: свой код в js/push.js, использует тот же request()
  if (window.AvorerNativePush) window.AvorerNativePush.init({ request: request, openChat: function (id) { onPushChat(id); } }); // нативные уведомления Android (в веб-версии модуля нет)
  if (window.AvorerNotify) window.AvorerNotify.init({   // окно «Уведомления и звуки», звук и всплывающие уведомления: js/notify.js
    request: request, escapeHtml: escapeHtml, icon: icon, avatarAttr: avatarAttr,
    refreshAvatars: function (node) { try { avatars.refresh(node || el("modalContent")); } catch (e) {} },
    groupAvatar: function (id, url) { return groupAvatarMarkup(id, url); },
    chats: function () { return chats; }, openChat: function (id) { onPushChat(id); },
    openModal: function (html) { openModal(html); }, fitModal: fitModal, serial: function () { return modalSerial; },
    flash: flash, signOut: signOut, unsupportedText: function (reason) { return PUSH_UNSUPPORTED[reason] || PUSH_UNSUPPORTED["no-push"]; }
  });
  var avatars = window.AvorerAvatars; // js/avatars.js: HTTP-запросы с тем же токеном сеанса
  avatars.init({ api: API, token: function () { return token; } });
  // js/media.js: фото и видео в сообщениях; загрузка идёт по HTTP с тем же токеном сеанса, не через WebSocket
  if (window.AvorerMedia) window.AvorerMedia.init({
    api: API, token: function () { return token; },
    notify: function (message) { showError(new Error(message)); },
    info: function (message, ms) { flash(message, ms); },
    layout: function () { fitInput(); },
    submit: function () { sendMessage(); },
    onPlayed: function (messageId) { if (currentChat) sendVoicePlayed(currentChat.id, messageId, 0); },
    onAuth: function () { signOut("Сессия завершена. Войдите снова."); }
  });
  // js/voice.js: кнопка отправки превращается в микрофон (удержание — запись голосового сообщения)
  if (window.AvorerVoice) window.AvorerVoice.init({
    button: el("sendButton"), form: el("sendForm"), input: el("messageInput"),
    canRecord: function () { return !!currentChat && canSendToChat(currentChat); },
    submit: function () { sendMessage(); },
    onRecording: function (kind) { reportRecording(kind); }
  });

  // Технические роли сервера → русские названия для интерфейса
  function roleLabel(role) {
    if (role === "owner") return "Владелец";
    if (role === "admin") return "Администратор";
    if (role === "moderator") return "Модератор";
    return "";
  }
  function text(node, value) { node.textContent = value == null ? "" : String(value); }
  function show(node) { node.className = node.className.replace(/\bhidden\b/g, "").replace(/^\s+|\s+$/g, ""); }
  function hide(node) { if (node.className.indexOf("hidden") < 0) node.className += " hidden"; }
  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function setStatus(online, label) {
    el("connectionStatus").className = online ? "status-dot online" : "status-dot offline";
    text(el("statusText"), label);
  }
  function request(type, data) {
    return new Promise(function (resolve, reject) {
      if (!socket || socket.readyState !== 1) { reject(new Error("Нет соединения с сервером")); return; }
      requestId += 1;
      var rid = "xml-" + requestId;
      pending[rid] = { resolve: resolve, reject: reject, timer: window.setTimeout(function () {
        delete pending[rid]; reject(new Error("Сервер не ответил вовремя"));
      }, 15000) };
      var payload = data || {};
      payload.type = type; payload.rid = rid;
      try { socket.send(JSON.stringify(payload)); }
      catch (e) { window.clearTimeout(pending[rid].timer); delete pending[rid]; reject(e); }
    });
  }
  function failPending(message) {
    var key, item;
    for (key in pending) {
      if (pending.hasOwnProperty(key)) {
        item = pending[key]; window.clearTimeout(item.timer); item.reject(new Error(message)); delete pending[key];
      }
    }
  }
  function connect() {
    if (socket && (socket.readyState === 0 || socket.readyState === 1)) return;
    var ws;
    try { ws = new WebSocket(API); }
    catch (e) { scheduleReconnect(); return; }
    socket = ws;
    ws.onopen = function () {
      setStatus(true, "Подключено");
      if (token) resume(ws); else { retryDelay = 1000; if (pendingProfile !== null) checkProfileLink(); }
    };
    ws.onmessage = function (event) {
      var data;
      try { data = JSON.parse(event.data); } catch (e) { return; }
      if (data.type === "reply") {
        var item = pending[data.rid];
        if (item) {
          window.clearTimeout(item.timer); delete pending[data.rid];
          if (data.ok) item.resolve(data);
          else { var failure = new Error(data.error || "Ошибка запроса"); failure.code = data.code; item.reject(failure); }
        }
      } else handleEvent(data);
    };
    ws.onclose = function () { if (socket === ws) dropSocket(); };
    ws.onerror = function () { if (socket === ws) setStatus(false, "Ошибка соединения"); };
  }
  // закрывает соединение (в том числе «молчащее») и планирует новое
  function dropSocket() {
    var old = socket;
    if (!old) return;
    socket = null;
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    try { old.close(); } catch (e) {}
    rememberSyncPoint();
    resetPresence(); showPing(null);
    failPending("Соединение потеряно");
    setStatus(false, "Переподключение…");
    scheduleReconnect();
  }
  function resume(ws) {
    var used = token;
    request("resume", { token: used }).then(function (result) {
      if (socket !== ws || token !== used) return;
      retryDelay = 1000;
      text(el("loginError"), "");
      myLogin = result.login || myLogin; afterLogin();
      syncOpenChat();
    }).catch(function (e) {
      if (token !== used) return;
      // выходим, только если сервер подтвердил, что сеанс недействителен
      if (e.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
      if (socket !== ws && socket) return;
      if (el("messenger").className.indexOf("hidden") >= 0) text(el("loginError"), "Не удалось восстановить вход, пробуем снова…");
      else setStatus(false, "Переподключение…");
      dropSocket();
    });
  }
  function signOut(message) {
    // Снимаем FCM-токен с текущего аккаунта до очистки токена сеанса.
    if (window.AvorerNativePush) { try { window.AvorerNativePush.onLogout(); } catch (e) {} }
    // в другой вкладке мог войти кто-то ещё: чужой токен не стираем
    try { if (window.localStorage.getItem("avorerxml-token") === token) window.localStorage.removeItem("avorerxml-token"); } catch (e) {}
    token = "";
    stickersAvailable = false;
    if (window.AvorerEmoji) { try { window.AvorerEmoji.setStickers(null); } catch (e) {} }
    window.AvorerStickers.reset();
    clearGroupAvatars();
    document.documentElement.className = document.documentElement.className.replace(/\s*\bhas-token\b/g, "");
    avatars.reset();
    if (window.AvorerPush) { try { window.AvorerPush.reset(); } catch (e) {} }
    if (window.AvorerNotify) { try { window.AvorerNotify.reset(); } catch (e) {} }
    authChallenge = null; stopResend(); showAuthForm("loginForm"); accountInfo = null;
    forgetLinks(); joining = false;
    resetPresence(); showPing(null); membersList = [];
    closeMenu(); closeModal(); closeChat(); el("messageInput").value = ""; fitInput(); el("messages").innerHTML = "";
    chats = []; hasActivity = false; el("chatList").innerHTML = "";
    show(el("loginScreen")); hide(el("messenger")); text(el("loginError"), message || "");
    // ссылка профиля из адреса ещё не обработана: заново проверяем её для экрана входа
    if (pendingProfile !== null) { profileChecked = false; checkProfileLink(); }
  }
  function scheduleReconnect() {
    if (retryTimer) return;
    retryTimer = window.setTimeout(function () { retryTimer = null; connect(); }, retryDelay);
    retryDelay = Math.min(15000, retryDelay * 2);
  }
  // Серверу сообщаем, какой чат сейчас виден и в фокусе: по нему он не шлёт системный пуш (сообщение и так приходит по сокету).
  // Старый сервер ответит ошибкой на неизвестное действие — это не мешает работе.
  var viewSent = "x";
  function syncViewing(force) {
    var id = currentChat && token && socket && socket.readyState === 1 && !document.hidden && (!document.hasFocus || document.hasFocus()) ? currentChat.id : null;
    if (!force && id === viewSent) return;
    viewSent = id;
    request("viewChat", { chatId: id }).catch(function () { viewSent = "x"; });
  }
  window.setInterval(function () { if (viewSent !== null && viewSent !== "x") syncViewing(true); }, 60000);
  window.addEventListener("focus", function () { syncViewing(); });
  window.addEventListener("blur", function () { syncViewing(); });
  function afterLogin() {
    viewSent = "x"; syncViewing();
    hide(el("loginScreen")); show(el("messenger"));
    pinging = 0; measurePing();
    loadPresence();
    refreshLists();
    // Web Push: конфигурация и синхронизация уже имеющейся подписки; ошибки Push на мессенджер не влияют
    if (window.AvorerPush) { try { window.AvorerPush.onLogin(); } catch (e) {} }
    if (window.AvorerNativePush) { try { window.AvorerNativePush.onLogin(); } catch (e) {} }
    if (window.AvorerNotify) { try { window.AvorerNotify.onLogin(); } catch (e) {} }
    loadStickerCapability();
    // после входа и после переподключения
    if (pendingTelegram && !el("telegramAuthorize")) telegramAuthorizeModal();
    else if (pendingChat !== null) openPendingChat();
    else if (pendingProfile !== null) processProfileLink();
    else if (pendingInvite !== null) processInvite();
    else if (modalView === "invites") loadInvites(invitesChatId);
    else if (modalView === "members" || modalView === "groupSettings") {
      if (modalView === "members") loadMembers();
      else groupSettingsModal();
    }
  }
  var listRun = 0; // номер последнего запроса списка: запоздавший старый ответ не должен затереть свежий
  var listTimer = null;
  // сообщения могут приходить пачкой (части длинного текста): списки запрашиваем один раз на пачку,
  // иначе сервер рвёт соединение из-за очереди запросов
  function refreshListsSoon() {
    if (listTimer) return;
    listTimer = window.setTimeout(function () { listTimer = null; if (token) refreshLists(); }, 300);
  }
  // ИИ Асистент приходит обычным личным диалогом (isAiChat: true); старый сервер отдаёт его как «axmlai» без флага
  var AI_LOGIN = "axmlai", AI_NAME = "ИИ Асистент";
  function isAiDialog(d) {
    return !!d && (d.isAiChat === true || String(d.login || d.name || "").toLowerCase() === AI_LOGIN);
  }
  function refreshLists() {
    var run = ++listRun;
    var jobs = [request("dialogs", {}), request("groups", {})];
    Promise.all(jobs).then(function (results) {
      if (run !== listRun) return;
      var dialogs = results[0].dialogs || [], groups = results[1].groups || [];
      var next = [], i;
      for (i = 0; i < dialogs.length; i++) {
        // Системные чаты определяем только по type из ответа сервера, а не по имени или номеру
        if (dialogs[i].type === "info" || dialogs[i].type === "favorites") {
          next.push({
            id: "sys:" + dialogs[i].type, chatId: dialogs[i].id,
            type: dialogs[i].type, name: dialogs[i].type === "info" ? "Информационный канал" : (dialogs[i].name || "Избранные"),
            canForwardTo: dialogs[i].type === "favorites" && dialogs[i].canForwardTo !== false,
            unread: Number(dialogs[i].unread) || 0,
            lastMessageId: Number(dialogs[i].lastMessageId) || 0,
            lastMessageAt: Number(dialogs[i].lastMessageAt) || 0,
            lastMessage: dialogs[i].lastMessage || ""
          });
          continue;
        }
        if (isAiDialog(dialogs[i])) {
          if (typeof dialogs[i].aiOnline === "boolean") setAiOnline(dialogs[i].aiOnline);
          // обычный чат без закрепления: порядок задаёт chatOrder по активности, как у всех
          next.push({
            id: "user:" + AI_LOGIN, chatId: dialogs[i].id,
            type: "user", name: AI_NAME, login: AI_LOGIN, isAi: true,
            unread: Number(dialogs[i].unread) || 0,
            lastMessageId: Number(dialogs[i].lastMessageId) || 0,
            lastMessageAt: Number(dialogs[i].lastMessageAt) || 0,
            lastMessage: dialogs[i].lastMessage || ""
          });
          continue;
        }
        next.push({
          id: "user:" + dialogs[i].name, chatId: dialogs[i].id,
          type: "user", name: dialogs[i].name,
          unread: Number(dialogs[i].unread) || 0,
          lastMessageId: Number(dialogs[i].lastMessageId) || 0,
          lastMessageAt: Number(dialogs[i].lastMessageAt) || 0,
          lastMessage: dialogs[i].lastMessage || ""
        });
      }
      for (i = 0; i < groups.length; i++) {
        next.push({
          id: groups[i].id, chatId: groups[i].id,
          type: "group", name: groups[i].name, count: groups[i].count,
          role: groups[i].role, adminsOnly: groups[i].adminsOnly, membersCanInvite: groups[i].membersCanInvite, avatarUrl: groups[i].avatarUrl,
          unread: Number(groups[i].unread) || 0,
          lastMessageId: Number(groups[i].lastMessageId) || 0,
          lastMessageAt: Number(groups[i].lastMessageAt) || 0,
          lastMessage: groups[i].lastMessage || ""
        });
      }
      // новости Инфо канала перепиской не считаются: у нового пользователя они не должны менять начальный порядок
      hasActivity = false;
      for (i = 0; i < next.length; i++) if (next[i].type !== "info" && next[i].lastMessageId > 0) hasActivity = true;
      next.sort(chatOrder);
      chats = next; renderChatList(); syncTitle(); askPresence();
    }).catch(function (e) { if (run === listRun) setStatus(false, e.message); });
  }
  function isSystemChat(chat) { return !!chat && (chat.type === "info" || chat.type === "favorites"); }
  function canSendToChat(chat) {
    if (!chat || chat.type === "info" || chat.canSend === false) return false;
    if (chat.type === "group" && chat.adminsOnly) {
      var role = chat.role || "member";
      return role === "owner" || role === "admin" || role === "moderator";
    }
    return true;
  }
  function updateComposerAccess() {
    var allowed = canSendToChat(currentChat), notice = el("readOnlyNotice");
    if (allowed) { show(el("sendForm")); hide(notice); }
    else {
      hide(el("sendForm"));
      if (currentChat && currentChat.type === "group" && currentChat.adminsOnly) show(notice);
      else hide(notice);
      if (window.AvorerEmoji) { try { window.AvorerEmoji.close(); } catch (e) {} }
    }
    if (el("messageArea")) fitInput();
  }
  function loadGroupAvatar(chatId, path) {
    var key = String(chatId), cached = groupAvatars[key];
    // после неудачи (404, обрыв связи) не долбим сервер при каждой перерисовке списка: повтор не раньше чем через минуту
    if (!path || cached && cached.path === path && (cached.url || cached.busy || cached.failedAt && new Date().getTime() - cached.failedAt < 60000)) return;
    if (cached && cached.url) {
      var URLAPI = window.URL || window.webkitURL;
      if (URLAPI && URLAPI.revokeObjectURL) URLAPI.revokeObjectURL(cached.url);
    }
    groupAvatars[key] = { path: path, url: "", busy: true };
    groupAvatarQueue.push({ key: key, path: path, epoch: groupAvatarEpoch });
    nextGroupAvatar();
  }
  function nextGroupAvatar() {
    var item;
    while (groupAvatarActive < 3 && groupAvatarQueue.length) {
      item = groupAvatarQueue.shift();
      if (item.epoch === groupAvatarEpoch && groupAvatars[item.key] && groupAvatars[item.key].path === item.path) fetchGroupAvatar(item);
    }
  }
  function fetchGroupAvatar(item) {
    var xhr = new XMLHttpRequest(), URLAPI = window.URL || window.webkitURL, run = item.epoch;
    if (!URLAPI || !URLAPI.createObjectURL) {
      groupAvatars[item.key].busy = false;
      groupAvatars[item.key].failedAt = new Date().getTime();
      return;
    }
    groupAvatarActive += 1;
    xhr.open("GET", apiMediaPath(item.path) + (item.path.indexOf("?") < 0 ? "?" : "&") + "_=" + new Date().getTime());
    xhr.timeout = 30000;
    xhr.setRequestHeader("Authorization", "Bearer " + token);
    xhr.responseType = "blob";
    function finished() {
      if (run === groupAvatarEpoch) groupAvatarActive = Math.max(0, groupAvatarActive - 1);
      nextGroupAvatar();
    }
    xhr.onload = function () {
      var entry = groupAvatars[item.key], url;
      finished();
      if (run !== groupAvatarEpoch || !entry || entry.path !== item.path) return;
      entry.busy = false;
      if (xhr.status === 401) { signOut("Сессия завершена. Войдите снова."); return; }
      if (xhr.status !== 200 || !xhr.response) entry.failedAt = new Date().getTime();
      if (xhr.status === 200 && xhr.response) {
        url = URLAPI.createObjectURL(xhr.response);
        entry.url = url;
        renderChatList();
        if (forwardPaint && el("forwardList")) forwardPaint();
        if (currentChat && String(currentChat.id) === item.key) {
          paintChatAvatar();
          paintChatInfoAvatar();
        }
        if (modalView === "groupSettings") paintGroupSettingsAvatar();
        if (modalView === "join") paintJoinAvatar(item.key);
      }
    };
    xhr.onerror = function () {
      finished();
      if (run === groupAvatarEpoch && groupAvatars[item.key] && groupAvatars[item.key].path === item.path) {
        groupAvatars[item.key].busy = false;
        groupAvatars[item.key].failedAt = new Date().getTime();
      }
    };
    xhr.ontimeout = xhr.onerror;
    xhr.send();
  }
  // окно приглашения открылось раньше, чем пришла картинка: подставляем её, когда загрузилась
  function paintJoinAvatar(key) {
    var node = el("joinAvatar"), entry = groupAvatars[key];
    if (!node || node.getAttribute("data-chat") !== key || !entry || !entry.url) return;
    node.innerHTML = '<div class="group-avatar-img" style="background-image:url(' + entry.url + ')"></div>';
  }
  function clearGroupAvatars() {
    var key, URLAPI = window.URL || window.webkitURL;
    for (key in groupAvatars) if (groupAvatars.hasOwnProperty(key) && groupAvatars[key].url && URLAPI && URLAPI.revokeObjectURL) {
      URLAPI.revokeObjectURL(groupAvatars[key].url);
    }
    groupAvatars = {};
    groupAvatarEpoch += 1;
    groupAvatarQueue = [];
    groupAvatarActive = 0;
  }
  function clearGroupAvatar(chatId) {
    var key = String(chatId), entry = groupAvatars[key], URLAPI = window.URL || window.webkitURL;
    if (entry && entry.url && URLAPI && URLAPI.revokeObjectURL) URLAPI.revokeObjectURL(entry.url);
    delete groupAvatars[key];
  }
  function groupAvatarObjectUrl(chatId, path) {
    var entry = groupAvatars[String(chatId)];
    if (path) loadGroupAvatar(chatId, path);
    return entry && entry.path === path ? entry.url : "";
  }
  function groupAvatarMarkup(chatId, path) {
    var url = groupAvatarObjectUrl(chatId, path);
    return url ? '<div class="group-avatar-img" style="background-image:url(' + url + ')"></div>' : "";
  }
  function paintChatInfoAvatar() {
    var node = el("chatInfoAvatar"), avatar;
    if (!node || !currentChat || currentChat.type !== "group") return;
    avatar = groupAvatarMarkup(currentChat.id, currentChat.avatarUrl);
    node.innerHTML = avatar || escapeHtml(String(currentChat.name || "X").charAt(0).toUpperCase());
  }
  // Начальный порядок: Инфо канал, затем Избранные. Как только появилась переписка
  // в личном чате, группе или Избранных, системные чаты участвуют в общей сортировке наравне с остальными.
  function pinRank(item) {
    if (!hasActivity && isSystemChat(item)) return item.type === "info" ? 0 : 1;
    return 2;
  }
  function chatOrder(a, b) {
    var pa = pinRank(a), pb = pinRank(b);
    if (pa !== pb) return pa - pb;
    if (a.unread !== b.unread) return b.unread - a.unread;
    if (a.lastMessageId !== b.lastMessageId) return b.lastMessageId - a.lastMessageId;
    return b.lastMessageAt - a.lastMessageAt;
  }
  // отправленное сообщение сразу попадает в список чатов: ответа сервера на своё сообщение событием не будет,
  // а настоящий список подтянется следом (refreshLists) и заменит этот черновик серверными данными
  function previewSent(chatId, message) {
    var i, top = 0, item = null, preview;
    for (i = 0; i < chats.length; i++) {
      if (chats[i].lastMessageId > top) top = chats[i].lastMessageId;
      if (chats[i].chatId === chatId) item = chats[i];
    }
    if (!item || !message) return;
    preview = String(message.text || "").replace(/\s+/g, " ");
    if (!preview && message.sticker) preview = "Стикер";
    if (!preview && message.attachments && message.attachments.length) preview = /^voice_\d+\.[a-z0-9]+$/i.test(String(message.attachments[0].name || "")) ? "Голосовое сообщение" : "Вложение";
    if (preview.length > 120) preview = preview.slice(0, 120);
    item.lastMessage = preview; item.unread = 0;
    item.lastMessageId = Number(message.id) || top + 1;
    hasActivity = true;
    item.lastMessageAt = Number(message.time) || item.lastMessageAt;
    chats.sort(chatOrder);
    renderChatList();
  }
  function chatRowHtml(item) {
    var system = isSystemChat(item), current = false;
    if (currentChat) {
      if (system) current = currentChat.id === item.chatId;
      else if (item.type === "group") current = currentChat.id === item.id;
      else if (item.isAi) current = currentChat.type === "dm" && currentChat.isAi === true;
      else current = currentChat.type === "dm" && !currentChat.isAi && currentChat.name === item.name;
    }
    var avatarHtml = "", avatarClass = "";
    if (item.isAi) { avatarHtml = '>' + icon("robot", 30); avatarClass = " system ai"; }
    else if (item.type === "user") avatarHtml = avatarAttr(item.name) + '>' + escapeHtml(item.name.charAt(0).toUpperCase()) + avatars.html(item.name);
    else if (item.type === "group" && item.avatarUrl) {
      avatarClass = ' group-avatar-img-wrap';
      avatarHtml = '>' + (groupAvatarMarkup(item.id, item.avatarUrl) || escapeHtml(item.name.charAt(0).toUpperCase()));
    } else if (system) avatarHtml = '>' + icon(item.type === "info" ? "megaphone" : "bookmark", 30);
    else avatarHtml = '>' + escapeHtml(item.name.charAt(0).toUpperCase());
    var adminRole = item.type === "group" && (item.role === "owner" || item.role === "admin" || item.role === "moderator") ? roleLabel(item.role) : "";
    var adminBadge = adminRole ? '<span class="chat-admin-badge ' + item.role + '" title="Ваша роль: ' + adminRole + '" aria-label="Ваша роль: ' + adminRole + '" role="img">' + roleIcon(item.role, 12) + '</span>' : "";
    return '<div class="chat-item' + (current ? ' selected' : '') + '" data-id="' + escapeHtml(item.id) + '" data-type="' + item.type + '" data-name="' + escapeHtml(item.name) + '"' + (system ? ' data-chat="' + Number(item.chatId) + '"' : '') + (item.isAi ? ' data-login="' + AI_LOGIN + '"' : '') + '>' +
      '<div class="avatar' + avatarClass + '"' + avatarHtml + (item.type === "user" && !item.isAi ? '<span class="' + dotClass(presenceOf(item.name)) + '"></span>' : '') + '</div>' + adminBadge + '<div class="chat-item-text"><div class="chat-item-name">' + escapeHtml(item.name) + '</div><div class="chat-item-preview' + (typingNow(item.chatId).length ? ' is-typing' : '') + '">' +
      (typingNow(item.chatId).length ? typingHtml(typingNow(item.chatId), item.type === "group", true) : escapeHtml(item.lastMessage || (item.lastMessageId > 0 ? "Вложение" : item.type === "group" ? "Группа · " + (item.count || 0) + " участников" : item.type === "info" ? "Новости AXML" : item.type === "favorites" ? "Сохранённые сообщения" : "личный чат"))) +
      '</div></div>' + (item.unread ? '<span class="unread-badge">' + (item.unread > 99 ? '99+' : item.unread) + '</span>' : '') + '</div>';
  }
  function renderChatList() {
    var list = el("chatList"), html = "", first = "", i, item, q, typeOk;
    q = currentFilter.toLowerCase();
    for (i = 0; i < chats.length; i++) {
      item = chats[i];
      // «Все» — всё; «Личные» — диалоги и Избранные; «Группы» — только настоящие группы (ни Инфо канала, ни Избранных)
      typeOk = activeTab === "all" || (activeTab === "groups" && item.type === "group") || (activeTab === "private" && (item.type === "user" || item.type === "favorites"));
      if (!typeOk || (q && item.name.toLowerCase().indexOf(q) < 0)) continue;
      if (activeTab === "private" && item.type === "favorites") first += chatRowHtml(item); // во вкладке «Личные» Избранные всегда первые
      else html += chatRowHtml(item);
    }
    html = first + html;
    if (!html) html = '<div class="chat-item"><div class="chat-item-preview">Ничего не найдено</div></div>';
    list.innerHTML = html;
    avatars.refresh(list);
    var nodes = list.getElementsByClassName("chat-item");
    for (i = 0; i < nodes.length; i++) nodes[i].onclick = onChatClick;
  }
  function onChatClick() {
    var type = this.getAttribute("data-type"), name = this.getAttribute("data-name"), id = this.getAttribute("data-id");
    if (type === "info" || type === "favorites") openSystemChat(Number(this.getAttribute("data-chat")));
    else if (type === "group") openGroup(id, name);
    else openDm(this.getAttribute("data-login") || name);
  }
  function openDm(login) {
    request("openDm", { login: login }).then(function (result) { openChatResult(result); }).catch(showError);
  }
  // системные чаты открываются по chatId из списка (не через openDm: диалога с самим собой на сервере нет)
  function openSystemChat(chatId) {
    request("open", { chatId: chatId }).then(function (result) { openChatResult(result); }).catch(showError);
  }
  function openGroup(id, name) {
    request("open", { chatId: id }).then(function (result) { openChatResult(result); }).catch(function () {
      request("openGroup", { name: name }).then(openChatResult).catch(showError);
    });
  }
  function openChatResult(result) {
    closeMenu();
    resetHistory();
    currentChat = result.chat; canLoadMore = !!result.more;
    // Убираем уже показанное уведомление Windows, когда пользователь открыл этот чат.
    if (window.chrome && window.chrome.webview && window.chrome.webview.postMessage) {
      try { window.chrome.webview.postMessage({ type: "avorerxml-dismiss-chat-notifications", chatId: String(currentChat.id) }); } catch (e) {}
    }
    if (currentChat.type === "info") currentChat.name = "Информационный канал";
    if (currentChat.type === "dm" && isAiDialog(currentChat) && typeof currentChat.aiOnline === "boolean") setAiOnline(currentChat.aiOnline);
    if (currentChat.type === "dm" && isAiDialog(currentChat)) { currentChat.isAi = true; currentChat.login = AI_LOGIN; currentChat.name = AI_NAME; }
    text(el("chatTitle"), currentChat.name || "Чат");
    updateSubtitle();
    paintChatAvatar();
    // подсказка о режиме отправки только для администраторов и модераторов
    hide(el("emptyState")); show(el("messageArea")); el("chatPanel").className = "chat-panel has-chat";
    updateComposerAccess();
    fitInput();
    addMessages(result.messages || []);
    // открывая чат, сервер уже отметил всё прочитанным
    myRead = readSent = history.length ? history[history.length - 1].id : 0;
    if (canLoadMore) show(el("loadOlderButton")); else hide(el("loadOlderButton"));
    el("messenger").className = "messenger chat-open";
    syncViewing();
    renderChatList();
    scrollBottom();
    refreshLists();
  }
  function avatarAttr(login) { return ' data-avatar="' + escapeHtml(login) + '"'; }
  function paintChatAvatar() {
    var node = el("chatAvatar");
    if (currentChat.isAi) node.innerHTML = icon("robot", 28);
    else if (isSystemChat(currentChat)) node.innerHTML = icon(currentChat.type === "info" ? "megaphone" : "bookmark", 28);
    else if (currentChat.type === "group" && currentChat.avatarUrl) {
      node.innerHTML = groupAvatarMarkup(currentChat.id, currentChat.avatarUrl) || escapeHtml((currentChat.name || "X").charAt(0).toUpperCase());
    } else text(node, (currentChat.name || "X").charAt(0).toUpperCase());
    node.className = "avatar" + (currentChat.isAi ? " system ai" : isSystemChat(currentChat) ? " system " + currentChat.type : (currentChat.type === "group" ? " group-avatar-img-wrap chat-avatar-clickable" : ""));
    if (currentChat.type === "dm" && !currentChat.isAi) {
      node.setAttribute("data-avatar", currentChat.name);
      node.insertAdjacentHTML("afterbegin", avatars.html(currentChat.name));
      avatars.load(currentChat.name, 60000); // открыли чат: проверяем, не сменил ли собеседник фото
    } else node.removeAttribute("data-avatar");
    if (currentChat.type === "group") {
      node.onclick = function () { groupSettingsModal(); };
      el("chatTitle").onclick = function () { groupSettingsModal(); };
      el("chatTitle").className = "chat-title chat-title-clickable";
    } else {
      node.onclick = null;
      el("chatTitle").onclick = null;
      el("chatTitle").className = "chat-title";
    }
  }
  function resetHistory() {
    chatVersion += 1; receiptRun += 1;
    closeMessageMenu(); cancelPress();
    if (window.AvorerMedia) window.AvorerMedia.reset();
    myRead = readSent = 0;
    replyTo = null; hide(el("replyBar"));
    history = []; knownIds = {}; deletedIds = {}; oldestMessageId = null;
    syncAfter = null; syncRun += 1; window.clearTimeout(syncTimer);
    el("messages").innerHTML = "";
    el("loadOlderButton").disabled = false;
  }
  // единственное место, где сообщения попадают на экран: каждое id выводится один раз
  function addMessages(list) {
    var fresh = [], i, m, first, last;
    for (i = 0; i < list.length; i++) {
      m = list[i];
      // Событие удаления могло прийти, пока запрос истории ещё выполнялся.
      // Не позволяем запоздавшему ответу сервера вернуть удалённое сообщение.
      if (deletedIds.hasOwnProperty(String(m.id))) continue;
      if (!knownIds.hasOwnProperty(m.id)) { knownIds[m.id] = m; fresh.push(m); }
      else {
        knownIds[m.id].from = m.from;
        if (m.readBy) { knownIds[m.id].readBy = m.readBy; updateReceipt(m.id); }
        if (m.reactions || knownIds[m.id].reactions) setReactions(m.id, m.reactions);
      }
    }
    if (!fresh.length) return 0;
    fresh.sort(byId);
    first = history.length ? history[0].id : null;
    last = history.length ? history[history.length - 1].id : null;
    history = history.concat(fresh).sort(byId);
    oldestMessageId = history[0].id;
    // обычно новое идёт в конец или в начало; в середину — только пропущенное во время обрыва
    if (last === null || fresh[0].id > last) el("messages").insertAdjacentHTML("beforeend", htmlFor(fresh));
    else if (fresh[fresh.length - 1].id < first) el("messages").insertAdjacentHTML("afterbegin", htmlFor(fresh));
    else el("messages").innerHTML = htmlFor(history);
    syncDays();
    avatars.refresh(el("messages"));   // аватарки на реакциях: из кэша сразу, остальные подгружаются, а не ждут минутного обновления
    scheduleRead();
    if (window.AvorerMedia) window.AvorerMedia.scanSoon();
    return fresh.length;
  }
  // Единственное место, где сообщения исчезают с экрана: убирает их из history, knownIds и разметки без заглушек.
  // Повторный вызов с тем же id безопасен (ответ на запрос и событие message_deleted приходят оба).
  function removeMessages(ids) {
    var gone = {}, count = 0, i, id, node, area = el("messageArea"), stick, anchor = null, before = 0, next = [];
    for (i = 0; i < ids.length; i++) {
      id = String(ids[i]);
      // Запоминаем удаление даже если сообщение ещё не попало в history/DOM:
      // его может содержать незавершённый запрос history или syncOpenChat.
      deletedIds[id] = true;
      if (knownIds.hasOwnProperty(id) && !gone.hasOwnProperty(id)) { gone[id] = true; count += 1; }
    }
    if (!count) return 0;
    stick = nearBottom();
    // читающего старую переписку не сдвигаем: запоминаем первое оставшееся сообщение в окне и потом возвращаем его на то же место
    if (!stick) {
      var nodes = el("messages").getElementsByClassName("message"), top = area.getBoundingClientRect().top;
      for (i = 0; i < nodes.length; i++) {
        if (gone.hasOwnProperty(nodes[i].getAttribute("data-id"))) continue;
        if (nodes[i].getBoundingClientRect().bottom > top) { anchor = nodes[i]; break; }
      }
      if (anchor) before = anchor.getBoundingClientRect().top;
    }
    for (id in gone) {
      if (!gone.hasOwnProperty(id)) continue;
      delete knownIds[id]; delete selected[id];
      node = el("msg-" + id);
      if (node && node.parentNode) node.parentNode.removeChild(node);
    }
    for (i = 0; i < history.length; i++) if (knownIds.hasOwnProperty(history[i].id)) next.push(history[i]);
    history = next;
    oldestMessageId = history.length ? history[0].id : null;
    syncDays();
    if (stick) scrollBottom();
    else if (anchor) area.scrollTop += anchor.getBoundingClientRect().top - before;
    refreshMenu();
    if (!history.length && canLoadMore) refillHistory();
    return count;
  }
  // удалили всё, что было загружено, а более старые сообщения ещё есть — подгружаем свежую страницу
  function refillHistory() {
    if (!currentChat) return;
    var version = chatVersion;
    request("history", { chatId: currentChat.id }).then(function (result) {
      if (version !== chatVersion) return;
      canLoadMore = !!result.more;
      if (canLoadMore) show(el("loadOlderButton")); else hide(el("loadOlderButton"));
      if (addMessages(result.messages || [])) scrollBottom();
    }).catch(function () {});
  }
  // удаление, пропущенное во время обрыва связи: известное нам сообщение, которого нет в свежей истории, удалено
  function dropMissing(fetched, lowest, eligible) {
    var have = {}, ids = [], i, id;
    for (i = 0; i < fetched.length; i++) have[fetched[i].id] = true;
    for (id in eligible) {
      if (eligible.hasOwnProperty(id) && Number(id) >= lowest && !have.hasOwnProperty(id)) ids.push(Number(id));
    }
    if (ids.length) removeMessages(ids);
  }
  function byId(a, b) { return a.id - b.id; }
  var MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
  // «6 декабря», для прошлых лет — с годом; день считается по часам устройства
  function dayLabel(time) {
    var d = new Date(time);
    if (isNaN(d.getTime())) return "";
    return d.getDate() + " " + MONTHS[d.getMonth()] + (d.getFullYear() === new Date().getFullYear() ? "" : " " + d.getFullYear());
  }
  // расставляет плашки с датой перед первым сообщением каждого дня; вызывается после любого изменения списка
  function syncDays() {
    var box = el("messages"), old = box.getElementsByClassName("day-separator"), i, node, before, label, shown = "";
    while (old.length) box.removeChild(old[0]);
    for (i = 0; i < history.length; i++) {
      label = dayLabel(history[i].time);
      node = el("msg-" + history[i].id);
      if (!node || !label || label === shown) continue;
      shown = label;
      before = document.createElement("div"); before.className = "day-separator";
      before.appendChild(document.createElement("span"));
      text(before.firstChild, label);
      box.insertBefore(before, node);
    }
  }
  function htmlFor(list) {
    var html = "", i;
    for (i = 0; i < list.length; i++) html += messageHtml(list[i]);
    return html;
  }
  function nearBottom() {
    var area = el("messageArea");
    return area.scrollHeight - area.scrollTop - area.clientHeight < 80;
  }
  // запоминаем, где история была целой, пока новые события не успели прийти после переподключения
  function rememberSyncPoint() {
    syncRun += 1; window.clearTimeout(syncTimer);
    if (currentChat && syncAfter === null) syncAfter = history.length ? history[history.length - 1].id : 0;
  }
  // дочитывает пропущенное и обновляет отметки: идём от свежей страницы назад.
  // Берём history, а не open: open отметил бы прочитанным то, чего пользователь ещё не видел.
  function syncOpenChat() {
    if (!currentChat || syncAfter === null) return;
    var run = ++syncRun, version = chatVersion, chatId = currentChat.id, collected = [];
    var oldest = history.length ? history[0].id : 0, target = syncTarget(syncAfter), eligible = null;
    window.clearTimeout(syncTimer);
    function outdated() { return run !== syncRun || version !== chatVersion; }
    function take(result) {
      if (outdated()) return null;
      var page = result.messages || [], k;
      // что мы знали к моменту первого ответа: только такие сообщения можно считать удалёнными (новые придут событиями)
      if (eligible === null) { eligible = {}; for (k = 0; k < history.length; k++) eligible[history[k].id] = true; }
      collected = page.concat(collected);
      if (result.more && page.length && page[0].id > target) {
        return request("history", { chatId: chatId, before: page[0].id }).then(take);
      }
      dropMissing(collected, result.more && collected.length ? collected[0].id : 0, eligible);
      // события «прослушал» за время обрыва связи не приходили: гасим точки по свежему списку
      collected.forEach(function (m) { var by = m && m.voiceListenedBy, q; if (by && window.AvorerMedia && window.AvorerMedia.setListened) for (q = 0; q < by.length; q++) window.AvorerMedia.setListened(m.id, String(by[q]).toLowerCase() === String(myLogin || "").toLowerCase()); });
      // добавляем всё разом, чтобы при новой ошибке не осталось дыры в середине
      var stick = nearBottom(), area = el("messageArea"), fromBottom = area.scrollHeight - area.scrollTop, top = area.scrollTop;
      // в пустом чате пагинация ещё не начиналась
      if (!history.length) {
        canLoadMore = !!result.more;
        if (canLoadMore) show(el("loadOlderButton")); else hide(el("loadOlderButton"));
      }
      syncAfter = null;
      if (addMessages(notOlder(collected, oldest))) { if (stick) scrollBottom(); else area.scrollTop = top; }
      else area.scrollTop = area.scrollHeight - fromBottom;
      refreshMenu(); scheduleRead();
      refreshLists();
      return null;
    }
    request("history", { chatId: chatId }).then(take).catch(function (e) {
      if (outdated()) return;
      if (e.code === "no_chat") { closeChat(); refreshLists(); return; } // чат удалён, пока не было связи
      syncTimer = window.setTimeout(syncOpenChat, 3000);
    });
  }
  // докуда листать назад: в группе мог измениться состав — обновляем всё загруженное,
  // в личном чате достаточно дойти до первого своего непрочитанного
  function syncTarget(after) {
    var i, m;
    if (!history.length) return after;
    if (currentChat.type === "group") return history[0].id;
    for (i = 0; i < history.length; i++) {
      m = history[i];
      if (isMine(m) && m.readBy && m.readBy.count < m.readBy.total) return Math.min(after, m.id);
    }
    return after;
  }
  function notOlder(list, oldest) {
    var out = [], i;
    for (i = 0; i < list.length; i++) if (list[i].id >= oldest) out.push(list[i]);
    return out;
  }
  // после изменения состава группы сервер считает «X из Y» заново — перечитываем
  function refreshReceipts() {
    if (!currentChat || !history.length || syncAfter !== null) return;
    var run = ++receiptRun, version = chatVersion, chatId = currentChat.id, oldest = history[0].id;
    function take(result) {
      if (run !== receiptRun || version !== chatVersion) return null;
      var page = result.messages || [], stick = nearBottom();
      if (addMessages(notOlder(page, oldest)) && stick) scrollBottom();
      refreshMenu();
      if (result.more && page.length && page[0].id > oldest) return request("history", { chatId: chatId, before: page[0].id }).then(take);
      return null;
    }
    request("history", { chatId: chatId }).then(take).catch(function () {});
  }

  // Ссылки: сначала весь текст экранируется по кускам, а <a> собирается только для адресов http(s) и www.
  function linkify(value) {
    var source = String(value == null ? "" : value), pattern = /(https?:\/\/[^\s<>"]+|www\.[^\s<>"]+)/gi;
    var out = "", last = 0, found, url, href;
    function count(text, ch) { return text.split(ch).length - 1; }
    while ((found = pattern.exec(source))) {
      url = found[0];
      // знаки препинания после адреса к нему не относятся; закрывающая скобка — только если нет парной открывающей
      while (/[.,;:!?)\]}]$/.test(url)) {
        if (url.slice(-1) === ")" && count(url, "(") >= count(url, ")")) break;
        url = url.slice(0, -1);
      }
      if (!/^(https?:\/\/|www\.)[^\s\/.]/i.test(url)) continue;
      href = /^www\./i.test(url) ? "https://" + url : url;
      out += escapeHtml(source.slice(last, found.index)) + '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(url) + '</a>';
      last = found.index + url.length;
      pattern.lastIndex = last;
    }
    return (out + escapeHtml(source.slice(last))).replace(/\n/g, "<br>");
  }
  // Стабильный цвет автора только для ников в сообщениях группового чата.
  // senderId приходит с backend; список участников и остальные элементы не затрагиваются.
  function groupAuthorColor(message) {
    var light = ["#2463A6", "#A45B00", "#187653", "#8750A5", "#B13C58", "#657A13", "#A04420", "#3D59A8", "#8B3F78", "#126D78", "#79552A", "#53677D"];
    var dark = ["#78B9F2", "#F0B35F", "#63C99E", "#C39AE8", "#F08BA2", "#B7CA65", "#E99A78", "#91A9F2", "#D99BC7", "#68C8D0", "#D4B17D", "#A9BED2"];
    var key = message && message.senderId != null ? String(message.senderId) : String(message && message.from || "");
    var hash = 0, i, index, palette;
    if (message && message.senderId != null && isFinite(Number(message.senderId))) {
      index = Math.abs(Number(message.senderId)) % light.length;
    } else {
      for (i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
      index = hash % light.length;
    }
    palette = document.body.className.indexOf("dark") >= 0 ? dark : light;
    return palette[index];
  }
  // «Переслано от …» и «Из: …»: поля сервера только через escapeHtml, никогда не как разметка
  function forwardedHtml(m) {
    var f = m.forwardedFrom;
    if (!f || !f.login) return '';
    return '<div class="fwd"><div class="fwd-from">Переслано от <b>' + escapeHtml(f.login) + '</b></div>' +
      (f.chatName ? '<div class="fwd-chat">Из: ' + escapeHtml(f.chatName) + '</div>' : '') + '</div>';
  }
  // цитата сообщения, на которое ответили (поля сервера только через escapeHtml)
  // гс — файл с именем voice_<секунды>.<расширение>; в ответах и превью он подписан «Голосовое сообщение»
  function attachmentKind(a) { return a && a.mediaType === "file" && /^voice_\d+\.[a-z0-9]+$/i.test(String(a.name || "")) ? "voice" : (a ? a.mediaType : ""); }
  function quoteSnippet(r) {
    if (r.text) return r.text;
    return r.mediaType === "video" ? "Видео" : r.mediaType === "image" ? "Фото" : r.mediaType === "voice" ? "Голосовое сообщение" : r.mediaType === "file" ? "Файл" : r.mediaType === "sticker" ? "Стикер" : "";
  }
  function replyHtml(m) {
    var r = m.replyTo;
    if (!r || !r.id) return '';
    if (r.deleted) return '<div class="reply-quote deleted" data-reply="' + Number(r.id) + '"><div class="reply-quote-snippet">Сообщение удалено</div></div>';
    return '<div class="reply-quote" data-reply="' + Number(r.id) + '" role="button" tabindex="0"><div class="reply-quote-name">' +
      escapeHtml(String(r.from || "").toLowerCase() === myLogin.toLowerCase() ? "Вы" : (r.from || "AXML")) + '</div><div class="reply-quote-snippet">' + escapeHtml(quoteSnippet(r)) + '</div></div>';
  }
  function messageHtml(m) {
    var mine = isMine(m), receipt = mine && !(currentChat && currentChat.type === "favorites");
    var d = new Date(m.time), time = "", media = !!(window.AvorerMedia && window.AvorerMedia.has(m));
    var files = !!(window.AvorerMedia && window.AvorerMedia.hasFiles && window.AvorerMedia.hasFiles(m));
    var role = currentChat && currentChat.type === "group" ? roleLabel(m.senderRole) : "";
    if (!isNaN(d.getTime())) time = pad(d.getHours()) + ":" + pad(d.getMinutes());
    var stickerOnly = !!m.sticker && !m.text && !media && !m.forwardedFrom;   // стикер без пузыря, как в Telegram (ответ на него — плашка с цитатой над стикером)
    return '<div id="msg-' + Number(m.id) + '" class="message' + (mine ? ' mine' : '') + (stickerOnly ? ' sticker-only' : '') + (stickerOnly && m.replyTo && m.replyTo.id ? ' sticker-reply' : '') + (media ? ' has-media' : '') + (media && !m.text ? ' media-only' : '') + (media && !(!mine && currentChat && currentChat.type === "group" || mine && role) && !m.forwardedFrom ? ' media-flush' : '') + '" data-id="' + Number(m.id) + '">' +
      (!mine && currentChat && currentChat.type === "group" || mine && role ? '<div class="message-author" style="color:' + groupAuthorColor(m) + '">' + escapeHtml(m.from) + (role ? roleBadgeHtml(m.senderRole) : '') + '</div>': '') +
      forwardedHtml(m) + replyHtml(m) + (media ? window.AvorerMedia.html(m) : '') + (files ? window.AvorerMedia.filesHtml(m, mine, myLogin) : '') +
      (m.sticker ? '<div class="message-sticker">' + window.AvorerStickers.html(m.sticker, escapeHtml) + '</div>' : '') +
      (m.text || !media && !files && !m.sticker ? '<div>' + linkify(m.text) + '</div>' : '') + reactionsHtml(m) + '<div class="message-time">' + time +
      (receipt ? '<span id="receipt-' + Number(m.id) + '">' + receiptHtml(m) + '</span>' : '') + '</div></div>';
  }
  /* ---------- реакции ---------- */
  // тот же набор, что REACTION_EMOJI на сервере (только смайлы Unicode 8 и старше: работают на iOS 9)
  var REACTION_LIST = ["❤️", "👍", "👎", "🔥", "😁", "😢", "🎉", "😱", "😍", "🤔", "👏", "🙏", "👌", "😘", "😎", "😡",
    "🤗", "💯", "💔", "🤝", "👀", "😭", "😇", "😴", "🙈", "🙉", "🙊", "🤓", "🍓", "🍌", "🏆", "⚡", "🐳", "🦄", "💩", "👻",
    "🎃", "🎄", "☃", "💋", "😈", "🌚", "🌭", "🍾", "🕊", "😂", "🙄", "😐"];
  var REACTION_QUICK = ["👍", "❤️", "🔥", "😁", "😢", "😱"];
  var reactPickerOpen = false, reactListOpen = false, reactFilter = "";
  function reactionUsers(r) { var out = [], i; for (i = 0; i < r.users.length; i++) out.push(r.users[i].login); return out; }
  function myReactionOf(m) {
    var list = m && m.reactions || [], i, k;
    for (i = 0; i < list.length; i++) for (k = 0; k < list[i].users.length; k++) if (String(list[i].users[k].login).toLowerCase() === myLogin.toLowerCase()) return list[i].emoji;
    return "";
  }
  // у смайла до трёх человек — их аватарки, больше — число (как в Telegram)
  // в информационном канале реакции показываются только смайлом и числом, без людей (как в каналах Telegram)
  function countOnlyReactions() { return !!currentChat && currentChat.type === "info"; }
  function chipHtml(r, mine) {
    var n = r.users.length, inner = "", i, anon = countOnlyReactions();
    if (anon) { inner = '<span class="rc-count">' + n + '</span>'; n = 4; }
    else if (n <= 3) for (i = 0; i < n; i++) inner += '<span class="avatar"' + avatarAttr(r.users[i].login) + '>' + avatars.html(r.users[i].login) + escapeHtml(String(r.users[i].login).charAt(0).toUpperCase()) + '</span>';
    else inner = '<span class="rc-count">' + n + '</span>';
    return '<button type="button" class="react-chip' + (mine ? ' mine' : '') + '" data-emoji="' + escapeHtml(r.emoji) + '"' + (anon ? '' : ' title="' + escapeHtml(reactionUsers(r).join(", ")) + '"') + '><span class="rc-emoji">' + escapeHtml(r.emoji) + '</span>' +
      '<span class="rc-who' + (n <= 3 ? ' avs' : '') + '">' + inner + '</span></button>';
  }
  function reactionsHtml(m) {
    var list = m && m.reactions, mine = myReactionOf(m), html = "", i;
    if (!list || !list.length) return "";
    for (i = 0; i < list.length; i++) html += chipHtml(list[i], list[i].emoji === mine);
    return '<div class="reactions" id="reactions-' + Number(m.id) + '" data-id="' + Number(m.id) + '">' + html + '</div>';
  }
  // обновляет реакции сообщения на экране (ответ на react и событие reactions приходят оба — повторное применение безопасно)
  function setReactions(id, reactions) {
    var m = knownIds[id], node = el("reactions-" + id), bubble = el("msg-" + id), html, stick, time, holder;
    if (!m) return;
    if (reactions && reactions.length) m.reactions = reactions; else delete m.reactions;
    if (!bubble) return;
    html = reactionsHtml(m); stick = nearBottom();
    if (node) {
      if (html) node.outerHTML = html; else node.parentNode.removeChild(node);
    } else if (html) {
      time = bubble.getElementsByClassName("message-time")[0];
      if (time) time.insertAdjacentHTML("beforebegin", html); else bubble.insertAdjacentHTML("beforeend", html);
    }
    avatars.refresh(bubble);
    if (stick) scrollBottom();
    if (menuMessageId === id) refreshMenu();
  }
  function sendReaction(m, emoji) {
    if (!m || !currentChat) return;
    var chatId = currentChat.id;
    request("react", { chatId: chatId, messageId: m.id, emoji: emoji }).then(function (r) {
      if (currentChat && currentChat.id === chatId) setReactions(m.id, r.reactions);
    }).catch(showError);
  }
  function reactionStripHtml(m) {
    var mine = myReactionOf(m), html = '<div class="mm-reactions">', i, list = reactPickerOpen ? REACTION_LIST : REACTION_QUICK;
    for (i = 0; i < REACTION_QUICK.length; i++) html += '<button type="button" class="mm-react' + (REACTION_QUICK[i] === mine ? ' mine' : '') + '" data-emoji="' + escapeHtml(REACTION_QUICK[i]) + '">' + REACTION_QUICK[i] + '</button>';
    html += '<button type="button" class="mm-react-more' + (reactPickerOpen ? ' open' : '') + '" aria-label="Все реакции" aria-expanded="' + (reactPickerOpen ? 'true' : 'false') + '"></button>';
    if (reactPickerOpen) {
      html += '<div class="mm-react-grid">';
      for (i = 0; i < REACTION_LIST.length; i++) html += '<button type="button" class="mm-react' + (REACTION_LIST[i] === mine ? ' mine' : '') + '" data-emoji="' + escapeHtml(REACTION_LIST[i]) + '">' + REACTION_LIST[i] + '</button>';
      html += '</div>';
    }
    return html + '</div>';
  }
  // «N реакций» → список, кто и что поставил, с вкладками по смайлам
  function reactionListHtml(m) {
    var list = m.reactions || [], total = 0, i, k, rows = [], html, tabs = "", row;
    if (!list.length || countOnlyReactions()) return "";
    for (i = 0; i < list.length; i++) total += list[i].users.length;
    html = '<button class="mm-views mm-react-views' + (reactListOpen ? ' open' : '') + '" type="button" aria-expanded="' + (reactListOpen ? 'true' : 'false') + '"><span>' +
      total + ' ' + plural(total, "реакция", "реакции", "реакций") + '</span><i class="mm-arrow"></i></button>';
    if (!reactListOpen) return html;
    tabs = '<div class="mm-react-tabs"><button type="button" class="mm-react-tab' + (reactFilter ? '' : ' on') + '" data-filter="">Все ' + total + '</button>';
    for (i = 0; i < list.length; i++) tabs += '<button type="button" class="mm-react-tab' + (reactFilter === list[i].emoji ? ' on' : '') + '" data-filter="' + escapeHtml(list[i].emoji) + '">' + list[i].emoji + ' ' + list[i].users.length + '</button>';
    tabs += '</div>';
    for (i = 0; i < list.length; i++) {
      if (reactFilter && list[i].emoji !== reactFilter) continue;
      for (k = 0; k < list[i].users.length; k++) rows.push({ login: list[i].users[k].login, at: list[i].users[k].at, emoji: list[i].emoji });
    }
    rows.sort(function (a, b) { return b.at - a.at; });
    html += tabs + '<div class="mm-readers mm-reactors">';
    for (i = 0; i < rows.length; i++) {
      row = rows[i];
      html += '<div class="mm-reader"><div class="avatar"' + avatarAttr(row.login) + '>' + avatars.html(row.login) + escapeHtml(String(row.login).charAt(0).toUpperCase()) + '</div><div class="mm-name">' +
        escapeHtml(row.login) + '<span class="mm-when">' + formatDate(row.at) + '</span></div><span class="mm-emoji">' + row.emoji + '</span></div>';
    }
    return html + '</div>';
  }
  /* ---------- ответ на сообщение ---------- */
  var replyTo = null, REPLY_H = 46;   // REPLY_H — высота плашки над полем ввода
  function replyHeight() { return replyTo ? REPLY_H : 0; }
  function setReply(m) {
    if (!m || !currentChat || !canSendToChat(currentChat)) return;
    replyTo = { chatId: currentChat.id, id: m.id, from: m.from || "AXML", text: m.text || "", mediaType: m.sticker ? "sticker" : m.attachments && m.attachments.length ? attachmentKind(m.attachments[0]) : "" };
    text(el("replyBarName"), "Ответ · " + (isMine(m) ? "Вы" : replyTo.from));
    text(el("replyBarSnippet"), quoteSnippet(replyTo));
    show(el("replyBar")); fitInput();
    try { el("messageInput").focus(); } catch (e) {}
  }
  function clearReply() {
    if (!replyTo) return;
    replyTo = null; hide(el("replyBar")); fitInput();
  }
  // переход к исходному сообщению; если оно в более старой, ещё не загруженной части, подсказываем
  // исходное сообщение в ещё не загруженной части истории: подгружаем страницы, пока оно не найдётся
  var seeking = 0;
  function seekMessage(id) {
    var version = chatVersion, tries = 0;
    if (seeking) return;
    if (!canLoadMore || !oldestMessageId || id >= oldestMessageId) { flash("Исходное сообщение не найдено"); return; }
    seeking = version;
    flash("Ищу сообщение…");
    function finish(found) {
      seeking = 0;
      if (version !== chatVersion) return;
      if (found) jumpToMessage(id); else flash("Исходное сообщение не найдено");
    }
    (function step() {
      loadOlder(function (ok) {
        if (version !== chatVersion) { seeking = 0; return; }
        if (el("msg-" + id)) { finish(true); return; }
        if (ok && canLoadMore && oldestMessageId && id < oldestMessageId && ++tries < 100) { step(); return; }
        finish(false);
      });
    }());
  }
  function jumpToMessage(id) {
    var node = el("msg-" + id), area = el("messageArea");
    if (!node) { seekMessage(id); return; }
    area.scrollTop = Math.max(0, node.offsetTop - Math.round((area.clientHeight - node.offsetHeight) / 2));
    node.className += " flash-hit";
    window.setTimeout(function () { node.className = node.className.replace(/\s*flash-hit/g, ""); }, 1400);
    updateScrollDown();
  }
  function pad(n) { return n < 10 ? "0" + n : String(n); }
  function scrollBottom() { el("messageArea").scrollTop = el("messageArea").scrollHeight; }
  // кнопка «вниз»: появляется, когда до конца чата больше полутора экранов-пальцев (300 px)
  function updateScrollDown() {
    var area = el("messageArea"), button = el("scrollDownButton"), far;
    if (!area || !button) return;
    far = area.className.indexOf("hidden") < 0 && area.scrollHeight - area.scrollTop - area.clientHeight > 300;
    if (far) show(button); else hide(button);
  }
  function sendMessage(event) {
    if (event && event.preventDefault) event.preventDefault();
    var input = el("messageInput"), value = input.value.replace(/^\s+|\s+$/g, ""), media = window.AvorerMedia, files = media ? media.count() : 0;
    if ((!value && !files) || !currentChat || !canSendToChat(currentChat)) return false;
    if (media && media.busy()) return false; // файлы ещё загружаются
    var chatId = currentChat.id, quoted = replyTo && replyTo.chatId === chatId ? replyTo : null;
    function withReply(payload) { if (quoted) payload.replyTo = quoted.id; return payload; }
    function restoreReply() { if (quoted && !replyTo && currentChat && currentChat.id === chatId) { replyTo = quoted; text(el("replyBarName"), "Ответ · " + (String(quoted.from).toLowerCase() === myLogin.toLowerCase() ? "Вы" : quoted.from)); text(el("replyBarSnippet"), quoteSnippet(quoted)); show(el("replyBar")); fitInput(); } }
    input.value = "";
    if (quoted) { replyTo = null; hide(el("replyBar")); }
    if (window.AvorerEmoji) {
      try {
        window.AvorerEmoji.close();                                              // панель смайлов после отправки закрывается
        if (/[\uD800-\uDFFF\u2190-\u2BFF\uFE0F]/.test(value)) window.AvorerEmoji.repaint();
      } catch (e) {}
    }
    fitInput();
    function sent(result) {
      if (currentChat && currentChat.id === chatId && result.message) { addMessages([result.message]); scrollBottom(); scheduleRead(); }
      previewSent(chatId, result.message || { text: value });
      refreshLists();
    }
    if (!files) {
      request("send", withReply({ chatId: chatId, text: value })).then(sent).catch(function (e) { showError(e); input.value = value; restoreReply(); fitInput(); });
      return false;
    }
    // с вложениями: сначала файлы по HTTP, потом обычное «send» со списком attachmentIds
    function failed(e) {
      if (e && e.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
      // текст возвращаем в поле, только если пользователь всё ещё в том же чате и ничего не успел написать
      if (currentChat && currentChat.id === chatId && !input.value) { input.value = value; fitInput(); }
      restoreReply();
      showError(e);
    }
    media.upload(function (err, ids, release) {
      if (err) { failed(err); return; }
      request("send", withReply({ chatId: chatId, text: value, attachmentIds: ids })).then(function (result) {
        release(true); sent(result);
      }).catch(function (e) { release(false); failed(e); });
    });
    return false;
  }
  // done(true) — страница старой истории загружена, done(false) — не удалось или история кончилась
  function loadOlder(done) {
    if (typeof done !== "function") done = null;   // при нажатии на кнопку сюда приходит событие
    if (!currentChat || !oldestMessageId || el("loadOlderButton").disabled) { if (done) done(false); return; }
    var version = chatVersion;
    el("loadOlderButton").disabled = true;
    request("history", { chatId: currentChat.id, before: oldestMessageId }).then(function (result) {
      if (version !== chatVersion) return; // пока ждали, открыли другой чат
      var area = el("messageArea"), fromBottom = area.scrollHeight - area.scrollTop;
      canLoadMore = !!result.more;
      if (!canLoadMore) hide(el("loadOlderButton"));
      addMessages(result.messages || []);
      area.scrollTop = area.scrollHeight - fromBottom;
      el("loadOlderButton").disabled = false; scheduleRead();
      if (done) done(true);
    }).catch(function (e) {
      if (version !== chatVersion) return;
      el("loadOlderButton").disabled = false; showError(e);
      if (done) done(false);
    });
  }
  // Аватарка для системного уведомления: уже загруженная картинка (группы или собеседника) сжимается до 96×96 и уходит как data-URL
  function notifyAvatarUrl(item, from) {
    try {
      if (item && item.type === "group") { var entry = groupAvatars[String(item.chatId)]; return entry && entry.path === item.avatarUrl ? entry.url : ""; }
      if (window.AvorerAvatars && window.AvorerAvatars.url) return window.AvorerAvatars.url(from);
    } catch (e) {}
    return "";
  }
  function notifyAvatar(item, from, done) {
    var url = notifyAvatarUrl(item, from), finished = false, timer, poll = 0, image;
    function finish(value) { if (finished) return; finished = true; window.clearTimeout(timer); window.clearInterval(poll); done(value || ""); }
    function render(src) {
      image = new Image();
      image.onload = function () {
        try {
          var canvas = document.createElement("canvas"), side = Math.min(image.width, image.height), ctx = canvas.getContext("2d");
          canvas.width = canvas.height = 96;
          ctx.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 96, 96);
          finish(canvas.toDataURL("image/jpeg", 0.82));
        } catch (e) { finish(""); }
      };
      image.onerror = function () { finish(""); };
      image.src = src;
    }
    timer = window.setTimeout(function () { finish(""); }, 2500);
    if (url) { render(url); return; }
    // аватарка в списке ещё не показывалась (окно свёрнуто в трей): запрашиваем сами и ждём недолго
    try {
      if (item && item.type === "group") { if (item.avatarUrl) loadGroupAvatar(item.chatId, item.avatarUrl); else { finish(""); return; } }
      else if (window.AvorerAvatars && window.AvorerAvatars.ensure) window.AvorerAvatars.ensure(from);
      else { finish(""); return; }
    } catch (e) { finish(""); return; }
    poll = window.setInterval(function () {
      var found = notifyAvatarUrl(item, from);
      if (found) { window.clearInterval(poll); render(found); }
    }, 120);
  }
  // Новое сообщение: звук, уведомление внутри приложения или (в приложении для компьютера) системное — по настройкам уведомлений аккаунта
  function notifyDesktopMessage(data) {
    var message = data && data.message, item, i, active, viewing, result;
    if (!message || !message.from || message.from === myLogin || !window.AvorerNotify) return;
    for (i = 0; i < chats.length; i++) if (String(chats[i].chatId) === String(message.chatId)) { item = chats[i]; break; }
    // «окно активно» — вкладка видна и в фокусе (на телефоне фокус не отслеживаем, достаточно видимости)
    active = !document.hidden && (!document.hasFocus || document.hasFocus() || "ontouchstart" in window);
    viewing = !!(currentChat && String(currentChat.id) === String(message.chatId) && active);
    try { result = window.AvorerNotify.incoming(data, { chatItem: item, viewing: viewing, windowActive: active }); } catch (e) { result = false; }
    if (result === "desktop" && window.AvorerPush) {
      // чат уже открыт, но окно скрыто или не в фокусе — системное уведомление всё равно нужно, поэтому здесь чат не исключаем
      var payload = window.AvorerNotify.desktopPayload(data, item);
      if (payload.ai) window.AvorerPush.notifyDesktop(payload);
      else if (payload.sender || payload.chatName) {
        notifyAvatar(item, message.from, function (avatar) { if (avatar) payload.avatar = avatar; window.AvorerPush.notifyDesktop(payload); });
      } else window.AvorerPush.notifyDesktop(payload);
    }
  }

  // «прослушал» уходит автору с повтором: связь на телефоне часто рвётся, и одно неудачное сообщение теряло бы точку навсегда
  function sendVoicePlayed(chatId, messageId, attempt) {
    var fail = function () { if (attempt < 3) window.setTimeout(function () { sendVoicePlayed(chatId, messageId, attempt + 1); }, 3000 * (attempt + 1)); };
    try { var r = request("voicePlayed", { chatId: chatId, messageId: messageId }); if (r && r.catch) r.catch(fail); } catch (e) { fail(); }
  }
  function handleEvent(data) {
    if (data.type === "message") notifyDesktopMessage(data);
    if (data.type === "typing") { onTyping(data); return; }
    if (data.type === "reactions") { if (currentChat && data.chatId === currentChat.id && knownIds[data.messageId]) setReactions(data.messageId, data.reactions); return; }
    if (data.type === "voicePlayed") {
      // автор видит, что гс прослушали (точка гаснет); свои прослушивания на других устройствах гасят точку у входящих
      if (window.AvorerMedia && window.AvorerMedia.setListened) window.AvorerMedia.setListened(data.messageId, String(data.login || "").toLowerCase() === String(myLogin || "").toLowerCase());
      return;
    }
    if (data.type === "ai_status") { setAiOnline(!!data.online); return; }
    if (data.type === "message") {
      if (data.message && data.message.from) { stopTyping(data.message.chatId, data.message.from); updateSubtitle(); renderChatList(); }
      if (currentChat && data.message && data.message.chatId === currentChat.id) {
        // читающего старую переписку не перебрасываем вниз; прочтение отметит checkRead
        var stick = nearBottom();
        if (addMessages([data.message]) && stick) scrollBottom();
      }
      refreshListsSoon();
    } else if (data.type === "read") {
      onRead(data);
    } else if (data.type === "presence") {
      onPresence(data);
    } else if (data.type === "invited" || data.type === "group_event" || data.type === "left") {
      refreshLists();
      if (data.type === "group_event" && currentChat && currentChat.id === data.chatId) refreshReceipts();
      if (data.type === "group_event" && (modalView === "members" || modalView === "groupSettings") && membersChatId === data.chatId) loadMembers();
      if (data.type === "group_event" && modalView === "invites" && invitesChatId === data.chatId) loadInvites(data.chatId);
      if (data.type === "left") closeInvitesFor(data.chatId);
      if (data.type === "left" && currentChat && currentChat.id === data.chatId) closeChat();
    } else if (data.type === "group_updated") {
      // сервер извещает об изменении ролей, аватара, названия или настроек группы
      if (data.chat) {
        if (currentChat && currentChat.id === data.chat.id) {
          if (data.chat.avatarUrl !== undefined && data.chat.avatarUrl !== currentChat.avatarUrl) clearGroupAvatar(data.chat.id);
          currentChat.name = data.chat.name || currentChat.name;
          currentChat.adminsOnly = data.chat.adminsOnly !== undefined ? data.chat.adminsOnly : currentChat.adminsOnly;
          currentChat.membersCanInvite = data.chat.membersCanInvite !== undefined ? data.chat.membersCanInvite : currentChat.membersCanInvite;
          currentChat.avatarUrl = data.chat.avatarUrl !== undefined ? data.chat.avatarUrl : currentChat.avatarUrl;
          currentChat.role = data.chat.role !== undefined ? data.chat.role : currentChat.role;
          text(el("chatTitle"), currentChat.name);
          paintChatAvatar();
          updateSubtitle();
          refreshLists();
          if (modalView === "members" && membersChatId === data.chat.id) loadMembers();
          if (modalView === "groupSettings") groupSettingsModal();
          else if (modalView === "chatInfo") chatInfoModal(); // права могли измениться: кнопки окна пересчитываем
          updateComposerAccess();
        } else {
          if (data.chat.avatarUrl !== undefined) clearGroupAvatar(data.chat.id); // аватар другой группы мог смениться: старый blob из кэша убираем
          refreshLists();
          syncTitle();
        }
      }
    } else if (data.type === "kicked") {
      signOut("Сессия завершена. Войдите снова.");
    } else if (data.type === "renamed") {
      if (data.from === myLogin) { renameLinkOwner(data.to); myLogin = data.to; }
      for (var i = 0; i < history.length; i++) renameInMessage(history[i], data.from, data.to);
      renamePresence(data.from, data.to);
      avatars.forget(data.from); avatars.forget(data.to);
      refreshMenu();
      refreshLists();
    } else if (data.type === "chat_deleted") {
      if (currentChat && currentChat.id === data.chatId) closeChat();
      refreshLists();
    } else if (data.type === "message_deleted") {
      // сообщение удалил автор (в том числе с другого моего устройства): убираем без следа, список чатов обновляем
      if (currentChat && data.chatId === currentChat.id) removeMessages([Number(data.messageId)]);
      refreshLists();
    }
  }
  function closeChat() {
    if (window.AvorerEmoji) { try { window.AvorerEmoji.close(); } catch (e) {} }
    resetHistory(); currentChat = null; syncViewing();
    el("messenger").className = el("messenger").className.indexOf("hidden") >= 0 ? "messenger hidden" : "messenger";
    el("chatPanel").className = "chat-panel"; hide(el("messageArea")); hide(el("sendForm")); hide(el("readOnlyNotice")); show(el("emptyState")); renderChatList();
  }
  function showError(error) {
    var msg = error && error.message ? error.message : "Не удалось выполнить действие";
    openModal('<h3>Сообщение</h3><p>' + escapeHtml(msg) + '</p><button class="primary-button full" id="modalOk" type="button">Закрыть</button>');
    el("modalOk").onclick = closeModal;
  }
  var modalCleanup = null; // освобождает то, что принадлежало прежнему окну
  function cleanupModal() { if (modalCleanup) { modalCleanup(); modalCleanup = null; } }
  function fitModal(on, extra) { var card = el("modalContent").parentNode; card.className = card.className.replace(/\s*\b(fit|ns-host)\b/g, "") + (on ? " fit" + (extra ? " " + extra : "") : ""); }
  function openModal(html) { cleanupModal(); fitModal(false); groupSettingsPainter = null; stopResend(); closeMessageMenu(); modalSerial += 1; modalView = ""; el("modalContent").innerHTML = html; show(el("modalLayer")); }
  function closeModal() { cleanupModal(); groupSettingsPainter = null; stopResend(); modalSerial += 1; modalView = ""; hide(el("modalLayer")); scheduleRead(); }
  // крестик: на окне вступления это отказ от приглашения
  // Окно подтверждения в стиле AXML вместо системного confirm(): поверх открытого окна, Esc — отмена, Enter — подтвердить
  function askConfirm(message, okLabel, onOk, danger) {
    var layer = document.createElement("div"), card, okButton, cancelButton, closed = false;
    function close(result) {
      if (closed) return;
      closed = true;
      document.removeEventListener("keydown", onKey, true);
      if (layer.parentNode) layer.parentNode.removeChild(layer);
      if (result) onOk();
    }
    function onKey(event) {
      var key = event.key || event.keyIdentifier;
      if (key === "Escape" || key === "Esc") { event.preventDefault(); event.stopPropagation(); close(false); }
      else if (key === "Enter" && document.activeElement !== cancelButton) { event.preventDefault(); event.stopPropagation(); close(true); }
    }
    layer.className = "modal-layer cf-layer";
    layer.innerHTML = '<div class="modal-card cf-card" role="alertdialog" aria-modal="true"><div class="cf-text"></div><div class="cf-buttons"><button class="outline-button cf-cancel" type="button">Отмена</button><button class="primary-button cf-ok' + (danger === false ? '' : ' cf-danger') + '" type="button"></button></div></div>';
    card = layer.firstChild;
    text(card.getElementsByClassName("cf-text")[0], message);
    okButton = card.getElementsByClassName("cf-ok")[0];
    cancelButton = card.getElementsByClassName("cf-cancel")[0];
    text(okButton, okLabel || "Да");
    okButton.onclick = function () { close(true); };
    cancelButton.onclick = function () { close(false); };
    layer.onclick = function (event) { if (event.target === layer) close(false); };
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(layer);
    try { cancelButton.focus(); } catch (e) {}
  }
  function userCloseModal() { if (modalView === "join") forgetInvite(); closeModal(); }
  function newChatModal() {
    openModal('<h3>Новый диалог</h3><label>Логин пользователя</label><input id="newUserLogin" type="text" autocapitalize="none" spellcheck="false"><button id="startDm" class="primary-button full" type="button">Открыть личный чат</button><button id="createGroupOpen" class="modal-action" type="button">＋ Создать группу</button>');
    el("startDm").onclick = function () { var login = el("newUserLogin").value.replace(/^\s+|\s+$/g, ""); if (login) { closeModal(); openDm(login); } };
    el("createGroupOpen").onclick = createGroupModal;
  }
  function createGroupModal() {
    openModal('<h3>Создать группу</h3><label>Название группы</label><input id="groupName" type="text" maxlength="32"><button id="createGroupSubmit" class="primary-button full" type="button">Создать</button>');
    el("createGroupSubmit").onclick = function () {
      var name = el("groupName").value.replace(/^\s+|\s+$/g, "");
      if (!name) return;
      request("createGroup", { name: name }).then(function (result) { closeModal(); refreshLists(); openChatResult(result); }).catch(showError);
    };
  }
  // значки и разметка окон «⋮»; имена людей и групп всегда проходят через escapeHtml
  var ICONS = {
    refresh: "M21 12a9 9 0 11-3-6.7M21 4v5h-5",
    sliders: "M4 7h9M17 7h3M4 17h3M11 17h9M13 5v4M7 15v4",
    invite: "M15 19v-1a4 4 0 00-4-4H7a4 4 0 00-4 4v1M9 10a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM19 8v6M16 11h6",
    members: "M16 19v-1a4 4 0 00-4-4H6a4 4 0 00-4 4v1M9 10a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM22 19v-1a4 4 0 00-3-3.87M16 3.13a3.5 3.5 0 010 6.75",
    leave: "M10 20H5a1 1 0 01-1-1V5a1 1 0 011-1h5M16 16l4-4-4-4M20 12H9",
    trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5",
    photo: "M4 7h3l2-3h6l2 3h3v13H4zM12 17a3.5 3.5 0 100-7 3.5 3.5 0 000 7z",
    user: "M20 21v-1a4 4 0 00-4-4H8a4 4 0 00-4 4v1M12 12a4 4 0 100-8 4 4 0 000 8z",
    mail: "M3 6h18v12H3zM3 7l9 6.5L21 7",
    lock: "M6 11h12v9H6zM8 11V8a4 4 0 018 0v3",
    gear: "M12 9a3 3 0 100 6 3 3 0 000-6zM19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-2 2 2 2 0 01-2-2v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83 0 2 2 0 010-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 01-2-2 2 2 0 012-2h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 010-2.83 2 2 0 012.83 0l.06.06a1.65 1.65 0 001.82.33H9a1.65 1.65 0 001-1.51V3a2 2 0 012-2 2 2 0 012 2v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 0 2 2 0 010 2.83l-.06.06a1.65 1.65 0 00-.33 1.82V9a1.65 1.65 0 001.51 1H21a2 2 0 012 2 2 2 0 01-2 2h-.09a1.65 1.65 0 00-1.51 1z",
    palette: "M12 3a9 9 0 100 18c1.2 0 1.7-.9 1.3-1.8-.4-1 .2-2.2 1.5-2.2H17a4 4 0 004-4c0-5-4-10-9-10zM7.5 11h.01M10 7.5h.01M14 7.5h.01",
    chat: "M21 12a8 8 0 01-8 8H4l2-3a8 8 0 1115-5z",
    link: "M10 13a5 5 0 007.07 0l3-3a5 5 0 00-7.07-7.07l-1.5 1.5M14 11a5 5 0 00-7.07 0l-3 3A5 5 0 0011 21.07l1.5-1.5",
    bellOff: "M13.73 21a2 2 0 01-3.46 0M18.63 13A17.89 17.89 0 0118 8M6.26 6.26A5.86 5.86 0 006 8c0 7-3 9-3 9h14M18 8a6 6 0 00-9.33-5M1 1l22 22",
    bell: "M18 16v-5a6 6 0 10-12 0v5l-2 2h16zM10 21h4",
    info: "M12 22a10 10 0 100-20 10 10 0 000 20zM12 16v-5M12 8h.01",
    bookmark: "M6 4h12v17l-6-4-6 4z",
    robot: "M5 9h14a1 1 0 011 1v8a1 1 0 01-1 1H5a1 1 0 01-1-1v-8a1 1 0 011-1zM12 9V5M12 3.5h.01M9 13.5h.01M15 13.5h.01M9 16.5h6M2 13v3M22 13v3",
    megaphone: "M3 11v2a2 2 0 002 2h2l2 5h3l-2-5M7 11l11-5v12L7 13zM18 8a3 3 0 010 6",
    crown: "M3 8l4.6 4.2L12 5l4.4 7.2L21 8l-1.8 10.2H4.8z M5.5 21h13",
    shield: "M12 3l7.5 3v5.4c0 4.4-3.1 8-7.5 9.6-4.4-1.6-7.5-5.2-7.5-9.6V6z",
    shieldCheck: "M12 3l7.5 3v5.4c0 4.4-3.1 8-7.5 9.6-4.4-1.6-7.5-5.2-7.5-9.6V6z M8.8 12l2.4 2.4 4-4.6",
    star: "M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z",
    forward: "M15 14l5-5-5-5M20 9H9a5 5 0 00-5 5v6",
    plus: "M12 5v14M5 12h14",
    sticker: "M21 12a9 9 0 11-9-9h3a6 6 0 016 6zM8.5 13.5c.9 1.1 2 1.7 3.5 1.7s2.6-.6 3.5-1.7M9 9.5h.01M14 9.5h.01",
    back: "M19 12H5M11 6l-6 6 6 6",
    chevron: "M9 6l6 6-6 6",
    check: "M5 12.5l4.5 4.5L19 7.5",
    speaker: "M11 5L6 9H3v6h3l5 4zM15.5 8.5a5 5 0 010 7M18.5 5.5a9 9 0 010 13",
    vibrate: "M8 4h8a1 1 0 011 1v14a1 1 0 01-1 1H8a1 1 0 01-1-1V5a1 1 0 011-1zM3 8v8M21 8v8",
    taskbar: "M3 5h18v11H3zM8 20h8M12 16v4",
    save: "M5 3h11l4 4v13a1 1 0 01-1 1H5a1 1 0 01-1-1V4a1 1 0 011-1zM8 3v5h7V3M7 21v-7h10v7",
    copy: "M9 9h10v11H9zM5 15V4h10",
    memory: "M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6",
    mic: "M12 3a3 3 0 00-3 3v5a3 3 0 006 0V6a3 3 0 00-3-3zM6 11a6 6 0 0012 0M12 17v4"
  };
  function icon(name, size) {
    size = size || 22;
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="' + ICONS[name] + '"/></svg>';
  }
  // значок роли: у владельца корона, у администратора щит, у модератора щит с галочкой
  function roleIcon(role, size) {
    return icon(role === "owner" ? "crown" : role === "admin" ? "shield" : "shieldCheck", size);
  }
  // круг и иконка в одном SVG (20×20): иконка 12 px по центру, без отдельных границ и фона у обёртки
  function roleBadgeSvg(role) {
    var name = role === "owner" ? "crown" : role === "admin" ? "shield" : "shieldCheck";
    return '<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle class="rb-circle" cx="12" cy="12" r="11.4"/>' +
      '<g transform="translate(12 12) scale(.6) translate(-12 -12)" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="' + ICONS[name] + '"/></g></svg>';
  }
  function roleBadgeHtml(role) {
    var label = roleLabel(role);
    // только значок роли (название — в подсказке и для скринридеров): так он помещается и на узком экране телефона
    return label ? '<span class="role-badge ' + escapeHtml(role) + '" title="' + label + '" aria-label="' + label + '" role="img">' + roleBadgeSvg(role) + '</span>' : "";
  }
  // владелец, администратор и модератор управляют приглашениями всегда; обычный участник — только если это включено в настройках группы
  function isGroupManager(chat) { var role = chat && chat.role; return role === "owner" || role === "admin" || role === "moderator"; }
  function canInviteToGroup(chat) { return isGroupManager(chat) || !!(chat && chat.membersCanInvite); }
  function canListInvites(chat) { var role = chat && chat.role; return role === "owner" || role === "admin"; } // список и отзыв ссылок сервер даёт только им
  function actionButton(id, className, iconName, label) {
    return '<button id="' + id + '" class="' + className + '" type="button">' + icon(iconName) + '<span>' + label + '</span></button>';
  }
  function chatInfoModal() {
    if (!currentChat) return;
    if (isSystemChat(currentChat) || currentChat.isAi) { systemInfoModal(); return; }
    var group = currentChat.type === "group";
    var initial = escapeHtml((currentChat.name || "X").charAt(0).toUpperCase());
    var avatarClass = 'avatar profile-avatar' + (group ? ' group profile-group-avatar' : '');
    var avatarAttrs = group ? ' id="chatInfoAvatar"' : avatarAttr(currentChat.name);
    var avatarContent = group ? groupAvatarMarkup(currentChat.id, currentChat.avatarUrl) || initial : initial;
    var html = '<div class="profile"><div class="' + avatarClass + '"' + avatarAttrs + '>' +
      avatarContent + '</div><h3>' + escapeHtml(currentChat.name) + '</h3>' +
      '<div class="profile-type">' + (group ? 'Групповой чат' : 'Личный диалог') + '</div></div>';
    if (group) {
      html += '<div class="action-list">' + (canInviteToGroup(currentChat) ? actionButton("inviteMember", "modal-action", "invite", "Пригласить участника") : '') +
        actionButton("showMembers", "modal-action", "members", "Список участников") +
        (isGroupManager(currentChat) ? actionButton("groupSettings", "modal-action", "gear", "Управление группой") : '') +
        (canInviteToGroup(currentChat) ? actionButton("showInvites", "modal-action", "link", "Ссылки-приглашения") : '') + '</div>' +
        actionButton("leaveGroup", "danger-button", "leave", "Покинуть группу");
    } else {
      html += actionButton("deleteDialog", "danger-button", "trash", "Удалить переписку у обоих") +
        '<div class="danger-note">Сообщения исчезнут у вас и у собеседника. Восстановить их нельзя.</div>';
    }
    openModal(html);
    if (group) modalView = "chatInfo";
    avatars.refresh(el("modalContent"));
    if (group) {
      if (el("inviteMember")) el("inviteMember").onclick = inviteModal;
      el("showMembers").onclick = function () { membersModal(currentChat.id); };
      if (el("groupSettings")) el("groupSettings").onclick = function () { closeModal(); groupSettingsModal(); };
      if (el("showInvites")) el("showInvites").onclick = function () { invitesModal(currentChat.id); };
      el("leaveGroup").onclick = function leaveGroupAsk(e, ok) {
        if (!ok) { askConfirm("Покинуть эту группу?", "Покинуть", function () { leaveGroupAsk(null, true); }); return; }
        request("leave", { chatId: currentChat.id }).then(function () { closeModal(); closeChat(); refreshLists(); }).catch(showError);
      };
    } else {
      el("deleteDialog").onclick = function deleteDialogAsk(e, ok) {
        var id = currentChat.id;
        if (!ok) { askConfirm("Удалить переписку у вас и собеседника? Все сообщения будут удалены без возможности восстановления.", "Удалить", function () { deleteDialogAsk(null, true); }); return; }
        request("deleteDm", { chatId: id }).then(function () {
          closeModal();
          closeChat();
          refreshLists();
        }).catch(showError);
      };
    }
  }
  // у системных чатов нет ни участников, ни удаления переписки — только пояснение
  function systemInfoModal() {
    var info = currentChat.type === "info", ai = !!currentChat.isAi;
    if (ai) {
      openModal('<div class="profile"><div class="avatar profile-avatar system ai">' + icon("robot", 38) + '</div><h3>' + escapeHtml(currentChat.name) + '</h3>' +
        '<div class="profile-type">ИИ-ассистент · личный чат</div></div>' +
        '<div class="account-hint">Задавайте вопросы обычными сообщениями: ассистент отвечает прямо в этом чате. Он помогает с текстами и переводами, объясняет сложное простыми словами, подсказывает идеи и помогает с расчётами. Это личный чат, другие пользователи его не видят. Ответы формируются автоматически и могут содержать неточности, поэтому важное лучше перепроверять. Не отправляйте ассистенту пароли и другие личные данные.</div>' +
        '<button id="systemInfoOk" class="notify-btn notify-on system-info-close" type="button">Закрыть</button>');
      el("systemInfoOk").onclick = closeModal;
      return;
    }
    openModal('<div class="profile"><div class="avatar profile-avatar system ' + currentChat.type + '">' + icon(info ? "megaphone" : "bookmark", 38) + '</div><h3>' + escapeHtml(currentChat.name) + '</h3>' +
      '<div class="profile-type">' + (info ? 'Общий канал · только чтение' : 'Личный чат · виден только вам') + '</div></div>' +
      '<div class="account-hint">' + (info ? 'Здесь публикуются новости и обновления AXML. Писать и удалять сообщения в канале нельзя, уведомления о нём не приходят.' :
        'Пересылайте сюда сообщения из личных чатов и групп, чтобы сохранить их. Копия остаётся здесь, даже если оригинал удалят.') + '</div>' +
      '<button id="systemInfoOk" class="notify-btn notify-on system-info-close" type="button">Закрыть</button>');
    el("systemInfoOk").onclick = closeModal;
  }
  function inviteModal() {
    var id = currentChat.id;
    openModal('<h3>Пригласить участника</h3><label>Логин</label><input id="inviteLogin" type="text" autocapitalize="none"><button id="inviteSubmit" class="primary-button full" type="button">Пригласить</button>');
    el("inviteSubmit").onclick = function () {
      var login = el("inviteLogin").value.replace(/^\s+|\s+$/g, "");
      if (!login) return;
      request("invite", { chatId: id, login: login }).then(function () { closeModal(); showToast("Участник приглашён"); refreshReceipts(); refreshLists(); }).catch(showError);
    };
  }
  function membersModal(chatId) {
    openModal('<h3 id="membersTitle">Участники</h3><div id="memberList" class="member-list"><div class="invite-empty">Загрузка…</div></div>');
    modalView = "members"; membersChatId = chatId; membersList = [];
    loadMembers();
  }
  function loadMembers() {
    var serial = modalSerial;
    var chatId = membersChatId;
    request("members", { chatId: chatId }).then(function (result) {
      if (serial !== modalSerial) return;
      membersList = result.members || [];
      if (el("groupMembersCount")) text(el("groupMembersCount"), membersList.length);
      if (modalView === "groupSettings" && currentChat && currentChat.id === chatId) {
        var i, memberRole;
        for (i = 0; i < membersList.length; i++) {
          if (String(membersList[i].login).toLowerCase() === myLogin.toLowerCase()) {
            memberRole = membersList[i].role;
            break;
          }
        }
        if (memberRole && memberRole !== currentChat.role) {
          currentChat.role = memberRole;
          updateComposerAccess();
          groupSettingsModal();
          return;
        }
      }
      renderMembers();
    }).catch(function (e) { if (serial === modalSerial && !membersList.length) showError(e); });
  }
  function renderMembers() {
    var html = "", i, m, status, ordered = [], me = myLogin.toLowerCase(), myRole = "member";
    // роль текущего пользователя в этой группе
    for (i = 0; i < membersList.length; i++) if (membersList[i].login.toLowerCase() === me) { myRole = membersList[i].role || "member"; break; }
    // сам пользователь всегда первым, остальные — в порядке, который прислал сервер
    for (i = 0; i < membersList.length; i++) if (membersList[i].login.toLowerCase() === me) ordered.push(membersList[i]);
    for (i = 0; i < membersList.length; i++) if (membersList[i].login.toLowerCase() !== me) ordered.push(membersList[i]);
    for (i = 0; i < ordered.length; i++) {
      m = ordered[i];
      status = m.lastSeen === undefined && !m.online ? "не в сети" : presenceText(m);
      var isMe = m.login.toLowerCase() === myLogin.toLowerCase();
      var label = roleLabel(m.role);
      var roleBadge = label ? roleBadgeHtml(m.role) : "";
      var actions = "", menuItems = [];
      if (!isMe) {
        var canManage = myRole === "owner" || myRole === "admin";
        var canKick = myRole === "owner" || myRole === "admin";
        var canTransfer = myRole === "owner";
        if (canManage && m.role !== "owner") {
          if (m.role === "admin") {
            if (myRole === "owner") menuItems.push(
              '<button class="member-action-menu-item mm-action" data-action="demote" data-login="' + escapeHtml(m.login) + '" type="button" role="menuitem">Снять роль админа</button>' +
              '<button class="member-action-menu-item mm-action" data-action="promote-moderator" data-login="' + escapeHtml(m.login) + '" type="button" role="menuitem">Назначить модератором</button>');
          } else if (m.role === "moderator") {
            menuItems.push('<button class="member-action-menu-item mm-action" data-action="demote" data-login="' + escapeHtml(m.login) + '" type="button" role="menuitem">Снять роль модератора</button>');
            if (myRole === "owner") menuItems.push('<button class="member-action-menu-item mm-action" data-action="promote-admin" data-login="' + escapeHtml(m.login) + '" type="button" role="menuitem">Назначить админом</button>');
          } else {
            if (myRole === "owner") menuItems.push('<button class="member-action-menu-item mm-action" data-action="promote-admin" data-login="' + escapeHtml(m.login) + '" type="button" role="menuitem">Назначить админом</button>');
            menuItems.push('<button class="member-action-menu-item mm-action" data-action="promote-moderator" data-login="' + escapeHtml(m.login) + '" type="button" role="menuitem">Назначить модератором</button>');
          }
        }
        if (canKick && m.role !== "owner" && !(myRole === "admin" && m.role === "admin")) menuItems.push('<button class="member-action-menu-item mm-action danger" data-action="kick" data-login="' + escapeHtml(m.login) + '" type="button" role="menuitem">Удалить из группы</button>');
        if (canTransfer && m.role !== "owner") menuItems.push('<button class="member-action-menu-item mm-action" data-action="transfer" data-login="' + escapeHtml(m.login) + '" type="button" role="menuitem">Передать права владельца</button>');
        if (menuItems.length) actions = '<div class="member-menu-wrap">' +
          '<button class="member-menu-button" type="button" aria-haspopup="true" aria-expanded="false" aria-label="Действия с участником ' + escapeHtml(m.login) + '">⋮</button>' +
          '<div class="member-action-menu hidden" role="menu">' + menuItems.join("") + '</div></div>';
      }
      html += '<div class="member-line"><div class="avatar"' + avatarAttr(m.login) + '>' + avatars.html(m.login) + escapeHtml(m.login.charAt(0).toUpperCase()) + '<span class="' + dotClass({ online: !!m.online }) + '"></span></div>' +
        '<div class="member-text"><div class="member-name">' + escapeHtml(m.login) + roleBadge + '</div>' +
        '<div class="member-status' + (m.online ? ' online' : '') + '">' + status + '</div></div>' +
        (isMe ? '<span class="member-you">вы</span>' :
          '<button class="member-chat" type="button" data-login="' + escapeHtml(m.login) + '" title="Открыть личный чат" aria-label="Открыть личный чат с ' + escapeHtml(m.login) + '">' + icon("chat") + '</button>') +
        actions + '</div>';
    }
    var listNode = el("memberList");
    if (!listNode) return;
    if (el("membersTitle")) text(el("membersTitle"), "Участники · " + membersList.length);
    if (el("groupMembersCount")) text(el("groupMembersCount"), membersList.length);
    listNode.innerHTML = html;
    avatars.refresh(listNode);
    var buttons = listNode.getElementsByClassName("member-chat");
    for (i = 0; i < buttons.length; i++) buttons[i].onclick = function () {
      var login = this.getAttribute("data-login");
      closeModal(); openDm(login);
    };
    function closeMemberMenus() {
      var menus = listNode.getElementsByClassName("member-action-menu");
      var toggles = listNode.getElementsByClassName("member-menu-button");
      var j;
      for (j = 0; j < menus.length; j++) hide(menus[j]);
      for (j = 0; j < toggles.length; j++) toggles[j].setAttribute("aria-expanded", "false");
    }
    var menuButtons = listNode.getElementsByClassName("member-menu-button");
    for (i = 0; i < menuButtons.length; i++) menuButtons[i].onclick = function (event) {
      event.preventDefault(); event.stopPropagation();
      var menu = this.parentNode.getElementsByClassName("member-action-menu")[0];
      var wasOpen = menu && menu.className.indexOf("hidden") < 0;
      closeMemberMenus();
      if (menu && !wasOpen) { show(menu); this.setAttribute("aria-expanded", "true"); }
    };
    var actionButtons = listNode.getElementsByClassName("member-action-menu-item");
    for (i = 0; i < actionButtons.length; i++) actionButtons[i].onclick = function (event) {
      event.preventDefault(); event.stopPropagation();
      var action = this.getAttribute("data-action"), login = this.getAttribute("data-login");
      closeMemberMenus();
      if (action === "transfer") startTransferOwnership(login);
      else if (action === "kick") confirmKickMember(login);
      else if (action === "promote-admin") setMemberRole(login, "admin");
      else if (action === "promote-moderator") setMemberRole(login, "moderator");
      else if (action === "demote") setMemberRole(login, "member");
    };
    listNode.onclick = closeMemberMenus;
  }

  /* ---------- управление ролями и участниками группы ---------- */
  function setMemberRole(login, role) {
    var id = membersChatId;
    if (!id) return;
    var labels = { admin: "Администратор", moderator: "Модератор", member: "Участник" };
    request("setGroupRole", { chatId: id, login: login, role: role }).then(function () {
      flash(login + " теперь " + labels[role]);
      if ((modalView === "members" || modalView === "groupSettings") && membersChatId === id) loadMembers();
      refreshLists();
    }).catch(function (e) {
      if (e && e.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
      showError(e);
    });
  }
  function confirmKickMember(login, ok) {
    if (!ok) { askConfirm("Удалить " + login + " из группы?", "Удалить", function () { confirmKickMember(login, true); }); return; }
    var id = membersChatId;
    if (!id) return;
    request("removeGroupMember", { chatId: id, login: login }).then(function () {
      flash(login + " удалён из группы");
      if ((modalView === "members" || modalView === "groupSettings") && membersChatId === id) loadMembers();
      refreshLists();
    }).catch(function (e) {
      if (e && e.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
      showError(e);
    });
  }
  function startTransferOwnership(login, ok) {
    var id = membersChatId;
    if (!id) return;
    if (!ok) { askConfirm("Передать права владельца группе «" + currentChat.name + "» участнику " + login + "?", "Передать", function () { startTransferOwnership(login, true); }, false); return; }
    request("transferGroupOwnership", { chatId: id, login: login }).then(function () {
      flash("Владелец группы: " + login);
      if ((modalView === "members" || modalView === "groupSettings") && membersChatId === id) loadMembers();
      refreshLists();
      syncTitle();
    }).catch(function (e) {
      if (e && e.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
      showError(e);
    });
  }

  /* ---------- настройки группы ---------- */
  function groupSettingsModal() {
    if (!currentChat || currentChat.type !== "group") return;
    // обычному участнику настроек не показываем: вместо них окно группы (оно же открывается по нажатию на шапку чата)
    if (!isGroupManager(currentChat)) { chatInfoModal(); return; }
    var id = currentChat.id, name = currentChat.name || "";
    var myRole = currentChat.role || "member", adminsOnly = !!currentChat.adminsOnly, membersCanInvite = !!currentChat.membersCanInvite, avatarUrl = currentChat.avatarUrl || null;
    var groupCropper = null, avatarPick = 0, uploadingAvatar = false;
    var settingsSerial;
    // окно перерисовывается при событиях сервера: не теряем название, которое человек уже печатает
    var nameDraft = modalView === "groupSettings" && el("groupNameInput") ? el("groupNameInput").value : null;
    var canManage = myRole === "owner" || myRole === "admin";
    var canChangeAvatar = myRole === "owner" || myRole === "admin";
    var html = '<div class="profile group-settings-heading"><h3 id="groupSettingsName">' + escapeHtml(name) + '</h3>' +
      '<div class="profile-type">Настройки группы</div></div>' +
      '<div class="group-section group-avatar-section">' +
      '<div class="group-section-title">Аватар группы</div>' +
      '<div class="group-avatar-wrap" id="groupAvatarWrap">' +
      '<div class="group-avatar" id="groupSettingsAvatarImg">' + escapeHtml(String(name).charAt(0).toUpperCase()) + '</div>' +
      '</div>' +
      '<div id="groupAvatarCrop"></div>' +
      (canChangeAvatar ? '<div class="group-actions group-avatar-actions">' +
      '<div class="outline-button file-button full"><span>Выбрать изображение</span><input id="groupAvatarFile" type="file" accept="image/jpeg,image/png,image/webp" aria-label="Выбрать изображение"></div>' +
      '<button id="groupAvatarSave" class="primary-button full" type="button" disabled>Установить фото</button>' +
      '<button id="groupAvatarRemove" class="outline-button revoke-button full" type="button"' + (avatarUrl ? '' : ' disabled') + '>Удалить аватарку</button>' +
      '<div id="groupAvatarError" class="error-text" aria-live="polite"></div>' +
      '</div>' : '') +
      '<div class="account-hint">JPEG, PNG или WebP до 5 МБ. Передвиньте и увеличьте фото, чтобы выбрать нужную часть.</div>' +
      '<div class="group-avatar-status" id="groupAvatarUploading">Загрузка…</div>' +
      '</div>' +
      (canManage ? '<div class="group-section">' +
      '<div class="group-section-title">Название группы</div>' +
      '<input id="groupNameInput" class="group-name-input" type="text" maxlength="32" value="' + escapeHtml(name) + '">' +
      '<div id="groupNameError" class="error-text"></div>' +
      '<div class="group-actions"><button id="groupNameSave" class="primary-button full" type="button">Сохранить название</button></div>' +
      '</div>' : '') +
      (canManage ? '<div class="group-section">' +
      '<div class="group-section-title">Права на отправку</div>' +
      '<div class="group-actions">' +
      '<button id="adminsOnlyToggle" class="outline-button full admins-only-toggle' + (adminsOnly ? ' active' : '') + '" type="button" aria-pressed="' + (adminsOnly ? 'true' : 'false') + '">' +
      '<span>Писать могут только администраторы и модераторы</span><span id="adminsOnlyState" class="admins-only-state">' + (adminsOnly ? 'Включено' : 'Выключено') + '</span></button>' +
      '</div>' +
      '<div id="adminsOnlyHint" class="admins-only-hint">' + (adminsOnly ? 'Участники не смогут отправлять сообщения.' : 'Сейчас писать могут все участники.') + '</div>' +
      '</div>' : '') +
      '<div class="group-section">' +
      '<div class="group-section-title">Приглашения</div>' +
      '<div class="group-actions">' +
      '<button id="membersInviteToggle" class="outline-button full admins-only-toggle' + (membersCanInvite ? ' active' : '') + '" type="button" aria-pressed="' + (membersCanInvite ? 'true' : 'false') + '">' +
      '<span>Обычные участники могут приглашать</span><span id="membersInviteState" class="admins-only-state">' + (membersCanInvite ? 'Включено' : 'Выключено') + '</span></button>' +
      '</div>' +
      '<div id="membersInviteHint" class="admins-only-hint">' + (membersCanInvite ? 'Все участники могут создавать ссылки-приглашения и добавлять людей по нику.' : 'Приглашать могут только владелец, администраторы и модераторы.') + '</div>' +
      '</div>' +
      '<div class="group-section">' +
      '<div class="group-section-title">Участники</div>' +
      '<div class="fact"><span class="fact-name">В группе</span><span class="fact-value" id="groupMembersCount">' + (Number(currentChat.count) || 0) + '</span></div>' +
      '<div class="fact"><span class="fact-name">Ваша роль</span><span class="fact-value">' + (roleLabel(myRole) || "Участник") + '</span></div>' +
      (canManage ? '' : '<div class="group-role-note">Название, аватар и права на отправку меняют владелец и администраторы группы.</div>') +
      '</div>' +
      '<div class="group-actions"><button id="groupSettingsClose" class="notify-btn notify-on system-info-close" type="button">Закрыть</button></div>';
    openModal(html);
    modalView = "groupSettings";
    settingsSerial = modalSerial;
    // загружаем аватар
    var avatarNode = el("groupSettingsAvatarImg"), avatarWrap = el("groupAvatarWrap"), cropHost = el("groupAvatarCrop");
    modalCleanup = function () {
      avatarPick += 1;
      if (groupCropper) groupCropper.destroy();
      groupCropper = null;
    };
    function paintGroupSettingsAvatar() {
      if (!avatarNode) return;
      if (groupCropper) {
        hide(avatarWrap);
      } else {
        show(avatarWrap);
        var cachedUrl = groupAvatarObjectUrl(id, avatarUrl);
        if (cachedUrl) {
          avatarNode.style.backgroundImage = "url(" + cachedUrl + ")";
          avatarNode.style.backgroundSize = "cover";
          avatarNode.style.backgroundPosition = "center";
          text(avatarNode, "");
        } else {
          avatarNode.style.backgroundImage = "";
          avatarNode.style.backgroundSize = "";
          avatarNode.style.backgroundPosition = "";
          text(avatarNode, String(name).charAt(0).toUpperCase());
        }
      }
      if (el("groupAvatarRemove")) el("groupAvatarRemove").disabled = uploadingAvatar || !avatarUrl;
      if (el("groupAvatarSave")) el("groupAvatarSave").disabled = uploadingAvatar || !groupCropper;
      if (el("groupAvatarFile")) el("groupAvatarFile").disabled = uploadingAvatar;
    }
    function paintAdminsOnlyButton() {
      var button = el("adminsOnlyToggle");
      if (!button) return;
      button.className = "outline-button full admins-only-toggle" + (adminsOnly ? " active" : "");
      button.setAttribute("aria-pressed", adminsOnly ? "true" : "false");
      text(el("adminsOnlyState"), adminsOnly ? "Включено" : "Выключено");
      text(el("adminsOnlyHint"), adminsOnly ? "Участники не смогут отправлять сообщения." : "Сейчас писать могут все участники.");
    }
    function paintMembersInviteButton() {
      var button = el("membersInviteToggle");
      if (!button) return;
      button.className = "outline-button full admins-only-toggle" + (membersCanInvite ? " active" : "");
      button.setAttribute("aria-pressed", membersCanInvite ? "true" : "false");
      text(el("membersInviteState"), membersCanInvite ? "Включено" : "Выключено");
      text(el("membersInviteHint"), membersCanInvite ? "Все участники могут создавать ссылки-приглашения и добавлять людей по нику." : "Приглашать могут только владелец, администраторы и модераторы.");
    }
    function setAvatarUploading(value) {
      uploadingAvatar = value;
      var status = el("groupAvatarUploading");
      if (status) {
        status.className = value ? "group-avatar-status show" : "group-avatar-status";
        text(status, value ? "Загрузка…" : "");
      }
      paintGroupSettingsAvatar();
    }
    function paintAvatar() {
      if (!avatarNode) return;
      paintGroupSettingsAvatar();
    }
    groupSettingsPainter = paintAvatar;
    paintAdminsOnlyButton();
    if (nameDraft !== null && el("groupNameInput")) el("groupNameInput").value = nameDraft;
    // роль, аватар и режим отправки уже есть в currentChat (их обновляют «open» и событие group_updated); историю чата заново не качаем
    paintAvatar();
    el("groupSettingsClose").onclick = closeModal;
    membersChatId = id;
    membersList = [];
    loadMembers();
    if (el("groupNameSave")) el("groupNameSave").onclick = function () {
      var input = el("groupNameInput"), newName = input.value.replace(/^\s+|\s+$/g, ""), button = el("groupNameSave"), errorNode = el("groupNameError");
      text(errorNode, "");
      if (!newName) { text(errorNode, "Название не может быть пустым."); return; }
      button.disabled = true;
      request("renameGroup", { chatId: id, name: newName }).then(function () {
        if (modalSerial !== settingsSerial || !currentChat || currentChat.id !== id) return;
        button.disabled = false;
        currentChat.name = newName;
        text(el("chatTitle"), newName);
        text(el("groupSettingsName"), newName);
        name = newName;
        paintAvatar();
        flash("Название группы изменено");
        refreshLists();
        closeModal();
      }).catch(function (e) {
        if (modalSerial !== settingsSerial || modalView !== "groupSettings") return;
        button.disabled = false;
        if (e && e.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
        text(errorNode, e.message || "Не удалось изменить название.");
      });
    };
    if (el("adminsOnlyToggle")) el("adminsOnlyToggle").onclick = function () {
      var button = this, nextValue = !adminsOnly;
      if (button.disabled) return;
      button.disabled = true;
      request("updateGroupSettings", { chatId: id, adminsOnly: nextValue }).then(function () {
        if (!currentChat || currentChat.id !== id) return;
        adminsOnly = nextValue;
        currentChat.adminsOnly = nextValue;
        updateComposerAccess();
        refreshLists();
        if (modalSerial === settingsSerial && modalView === "groupSettings") {
          button.disabled = false;
          paintAdminsOnlyButton();
        }
        flash(nextValue ? "Режим ограниченной отправки включён" : "Режим ограниченной отправки выключен");
      }).catch(function (e) {
        if (modalSerial !== settingsSerial || modalView !== "groupSettings") return;
        button.disabled = false;
        if (e && e.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
        showError(e);
      });
    };
    if (el("membersInviteToggle")) el("membersInviteToggle").onclick = function () {
      var button = this, nextValue = !membersCanInvite;
      if (button.disabled) return;
      button.disabled = true;
      request("updateGroupSettings", { chatId: id, membersCanInvite: nextValue }).then(function () {
        if (!currentChat || currentChat.id !== id) return;
        membersCanInvite = nextValue;
        currentChat.membersCanInvite = nextValue;
        refreshLists();
        if (modalSerial === settingsSerial && modalView === "groupSettings") {
          button.disabled = false;
          paintMembersInviteButton();
        }
        flash(nextValue ? "Обычные участники теперь могут приглашать" : "Приглашать могут только владелец, администраторы и модераторы");
      }).catch(function (e) {
        if (modalSerial !== settingsSerial || modalView !== "groupSettings") return;
        button.disabled = false;
        if (e && e.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
        showError(e);
      });
    };
    if (el("groupAvatarRemove")) el("groupAvatarRemove").onclick = function removeGroupAvatarAsk(e, ok) {
      if (!ok) { askConfirm("Удалить аватарку группы?", "Удалить", function () { removeGroupAvatarAsk(null, true); }); return; }
      text(el("groupAvatarError"), "");
      setAvatarUploading(true);
      text(el("groupAvatarUploading"), "Удаляем…");
      var xhr = new XMLHttpRequest();
      xhr.open("DELETE", apiMediaPath("/media/group-avatar/" + id));
      xhr.setRequestHeader("Authorization", "Bearer " + token);
      xhr.onload = function () {
        if (xhr.status === 401) { signOut("Сессия завершена. Войдите снова."); return; }
        if (modalSerial !== settingsSerial || modalView !== "groupSettings" || !currentChat || currentChat.id !== id) return;
        setAvatarUploading(false);
        if (xhr.status === 200) {
          clearGroupAvatar(id);
          if (groupCropper) groupCropper.destroy();
          groupCropper = null;
          avatarUrl = null; currentChat.avatarUrl = null; paintAvatar(); flash("Аватарка удалена"); refreshLists(); syncTitle();
        } else {
          var message = "Не удалось удалить аватарку.";
          try { message = JSON.parse(xhr.responseText).error || message; } catch (e) {}
          text(el("groupAvatarError"), message);
        }
      };
      xhr.onerror = function () {
        if (modalSerial !== settingsSerial || modalView !== "groupSettings") return;
        setAvatarUploading(false);
        text(el("groupAvatarError"), "Не удалось удалить аватарку.");
      };
      xhr.send();
    };
    if (el("groupAvatarFile")) el("groupAvatarFile").onchange = function () {
      var file = this.files && this.files[0];
      if (!file) return;
      this.value = "";
      text(el("groupAvatarError"), "");
      var mine = ++avatarPick;
      if (groupCropper) groupCropper.destroy();
      groupCropper = null;
      setAvatarUploading(true);
      text(el("groupAvatarUploading"), "Подготовка изображения…");
      avatars.prepare(file).then(function (source) {
        if (mine !== avatarPick || modalSerial !== settingsSerial || modalView !== "groupSettings") {
          source.width = source.height = 0;
          return;
        }
        groupCropper = avatars.cropper(cropHost, source);
        paintAvatar();
        setAvatarUploading(false);
      }).catch(function (e) {
        if (mine !== avatarPick || modalSerial !== settingsSerial || modalView !== "groupSettings") return;
        setAvatarUploading(false);
        text(el("groupAvatarError"), e.message || "Не удалось подготовить изображение.");
      });
    };
    if (el("groupAvatarSave")) el("groupAvatarSave").onclick = function () {
      var blob;
      if (!groupCropper || uploadingAvatar) return;
      text(el("groupAvatarError"), "");
      try { blob = groupCropper.blob(); } catch (e) {
        text(el("groupAvatarError"), "Не удалось обрезать изображение. Выберите другое.");
        return;
      }
      setAvatarUploading(true);
      uploadGroupAvatar(id, blob, function (err, url) {
        if (err && err.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
        if (!err && currentChat && currentChat.id === id) {
          clearGroupAvatar(id);
          currentChat.avatarUrl = url;
          refreshLists();
          syncTitle();
        }
        if (modalSerial !== settingsSerial || modalView !== "groupSettings" || !currentChat || currentChat.id !== id) return;
        setAvatarUploading(false);
        if (err) {
          text(el("groupAvatarError"), err.message || "Не удалось загрузить аватарку.");
          return;
        }
        avatarUrl = url;
        if (groupCropper) groupCropper.destroy();
        groupCropper = null;
        paintAvatar();
        flash("Аватарка группы обновлена");
      });
    };
  }
  function paintGroupSettingsAvatar() {
    if (groupSettingsPainter) groupSettingsPainter();
  }
  function apiMediaPath(path) {
    return (window.AVORERXML_CONFIG && window.AVORERXML_CONFIG.websocket || "wss://xm-api.avorerxml.ru/ws").replace(/^ws/, "http").replace(/\/ws\/?$/, "") + path;
  }
  function uploadGroupAvatar(chatId, blob, cb) {
    var xhr = new XMLHttpRequest();
    xhr.open("POST", apiMediaPath("/media/group-avatar/" + chatId));
    xhr.setRequestHeader("Authorization", "Bearer " + token);
    xhr.onload = function () {
      if (xhr.status === 201) {
        try {
          var data = JSON.parse(xhr.responseText);
          if (!data || !data.url) cb(new Error("Сервер не вернул адрес аватарки."));
          else cb(null, data.url);
        } catch (e) { cb(new Error("Не удалось обновить аватарку.")); }
      } else {
        if (xhr.status === 401) { var authError = new Error("Сессия завершена. Войдите снова."); authError.code = "auth"; cb(authError); return; }
        try { var d = JSON.parse(xhr.responseText); cb(new Error(d && d.error ? d.error : "Ошибка загрузки аватарки (код " + xhr.status + ").")); } catch (e) { cb(new Error("Ошибка загрузки аватарки (код " + xhr.status + ").")); }
      }
    };
    xhr.onerror = function () { cb(new Error("Не удалось загрузить аватарку. Проверьте соединение.")); };
    xhr.send(blob);
  }

  /* ---------- прочтение сообщений ---------- */
  function isMine(m) { return !!m.from && m.from.toLowerCase() === myLogin.toLowerCase(); }
  var TICK = '<svg width="18" height="11" viewBox="0 0 18 11" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="';
  function receiptHtml(m) {
    var read = m.readBy ? m.readBy.count : 0;
    // в группах так же: одна галочка — никто не прочитал, две синие — прочитал хотя бы один участник
    var label = read ? "Прочитано" : "Отправлено";
    return '<span class="receipt' + (read ? ' read' : '') + '" title="' + label + '" aria-label="' + label + '">' +
      TICK + (read ? 'M1 6l3 3 7-7.5M8 8.5l.5.5 7-7.5' : 'M4 6l3 3 7-7.5') + '"/></svg></span>';
  }
  function updateReceipt(id) {
    var node = el("receipt-" + id), stick;
    if (!node || !knownIds[id]) return;
    var html = receiptHtml(knownIds[id]);
    if (node.getAttribute("data-html") === html) return;
    stick = nearBottom();
    node.innerHTML = html; node.setAttribute("data-html", html);
    if (stick) scrollBottom();
  }
  function onRead(data) {
    var me = String(data.login).toLowerCase() === myLogin.toLowerCase(), i, m, readers, times, key;
    if (me) refreshLists(); // прочитано на другом моём устройстве
    if (!currentChat || currentChat.id !== data.chatId) return;
    if (me && data.lastReadMessageId > myRead) myRead = data.lastReadMessageId;
    for (i = 0; i < history.length; i++) {
      m = history[i];
      if (m.id > data.lastReadMessageId) break;
      if (!m.readBy || String(m.from).toLowerCase() === String(data.login).toLowerCase()) continue;
      readers = m.readBy.readers;
      if (readers.indexOf(data.login) >= 0) continue;
      readers = readers.concat([data.login]).sort();
      times = {}; for (key in (m.readBy.readTimes || {})) if (m.readBy.readTimes.hasOwnProperty(key)) times[key] = m.readBy.readTimes[key];
      if (data.at) times[data.login] = data.at;
      m.readBy = { count: readers.length, total: Math.max(m.readBy.total, readers.length), readers: readers, readTimes: times };
      updateReceipt(m.id);
    }
    refreshMenu();
  }
  function renameInMessage(m, from, to) {
    if (m.from === from) m.from = to;
    var at = m.readBy ? m.readBy.readers.indexOf(from) : -1;
    if (at >= 0) m.readBy.readers[at] = to;
  }
  // id последнего сообщения, которое сейчас действительно видно на экране
  function lastSeenMessageId() {
    var area = el("messageArea").getBoundingClientRect(), i, node, box, visible;
    for (i = history.length - 1; i >= 0; i--) {
      node = el("msg-" + history[i].id);
      if (!node) continue;
      box = node.getBoundingClientRect();
      if (box.bottom <= area.top) break;
      if (box.top >= area.bottom) continue;
      visible = Math.min(box.bottom, area.bottom) - Math.max(box.top, area.top);
      // виден нижний край, а очень длинное сообщение занимает большую часть экрана
      if (box.bottom <= area.bottom + 8 || visible >= (area.bottom - area.top) * 0.6) return history[i].id;
    }
    return 0;
  }
  function scheduleRead() {
    if (readTimer) return;
    readTimer = window.setTimeout(function () { readTimer = null; checkRead(); }, 300);
  }
  function checkRead() {
    if (!currentChat || !token || !socket || socket.readyState !== 1 || document.hidden || syncAfter !== null) return;
    if (el("modalLayer").className.indexOf("hidden") < 0 || el("messenger").className.indexOf("chat-open") < 0) return;
    var seen = lastSeenMessageId(), from = Math.max(myRead, readSent), i, unread = false;
    if (seen <= from) return;
    for (i = history.length - 1; i >= 0 && history[i].id > from; i--) {
      if (history[i].id <= seen && !isMine(history[i])) { unread = true; break; }
    }
    if (!unread) return;
    var version = chatVersion, chatId = currentChat.id;
    readSent = seen;
    function done(last) {
      if (version !== chatVersion) return;
      if (last > myRead) myRead = last;
      refreshLists();
    }
    request("read", { chatId: chatId, messageId: seen }).then(function (result) { done(result.lastReadMessageId); }).catch(function (e) {
      // старый сервер без действия read: отмечаем по-прежнему через open
      if (unsupported(e)) { request("open", { chatId: chatId }).then(function () { done(seen); }).catch(function () {}); return; }
      // ответ сервера не повторяем; после обрыва связи следующая проверка отправит снова
      if (!e.code && version === chatVersion) readSent = myRead;
    });
  }

  /* ---------- присутствие ---------- */
  function presenceOf(login) {
    var key = "~" + String(login).toLowerCase();
    return presence.hasOwnProperty(key) ? presence[key] : null;
  }
  function setPresence(login, online, lastSeen) {
    presence["~" + String(login).toLowerCase()] = { online: !!online, lastSeen: lastSeen };
  }
  function takeUsers(users) {
    var i;
    // сервер без lastSeen не присылает и событий presence: такие статусы быстро устарели бы
    for (i = 0; i < users.length; i++) if (users[i].lastSeen !== undefined) setPresence(users[i].login, users[i].online, users[i].lastSeen);
    renderPresence();
  }
  function resetPresence() { presence = {}; presenceAsked = {}; presenceBusy = false; renderPresence(); }
  function loadPresence() {
    presenceAsked = {}; presenceBusy = true;
    var asked = presenceAsked;
    request("users", { query: "" }).then(function (result) {
      if (asked !== presenceAsked) return;
      presenceBusy = false; takeUsers(result.users || []); askPresence();
    }).catch(function () { if (asked === presenceAsked) presenceBusy = false; });
  }
  // users отдаёт не больше 200 человек: остальных собеседников спрашиваем по одному, без очереди запросов
  function askPresence() {
    if (presenceBusy) return;
    var i, name, key, asked = presenceAsked;
    for (i = 0; i < chats.length; i++) {
      name = chats[i].name; key = "~" + name.toLowerCase();
      if (chats[i].type !== "user" || chats[i].isAi || presenceOf(name) || asked[key]) continue;
      asked[key] = true; presenceBusy = true;
      request("users", { query: name }).then(function (result) {
        if (asked !== presenceAsked) return;
        presenceBusy = false; takeUsers(result.users || []); askPresence();
      }).catch(function () { if (asked === presenceAsked) presenceBusy = false; });
      return;
    }
  }
  function onPresence(data) {
    var i, changed = false;
    setPresence(data.login, data.online, data.lastSeen);
    for (i = 0; i < membersList.length; i++) {
      if (membersList[i].login.toLowerCase() === String(data.login).toLowerCase()) {
        membersList[i].online = !!data.online; membersList[i].lastSeen = data.lastSeen; changed = true;
      }
    }
    if (changed && (modalView === "members" || modalView === "groupSettings")) renderMembers();
    updateSubtitle();
  }
  function renamePresence(from, to) {
    var old = presenceOf(from);
    delete presence["~" + String(from).toLowerCase()];
    if (old) setPresence(to, old.online, old.lastSeen);
  }
  function plural(n, one, few, many) {
    var a = n % 10, b = n % 100;
    return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many;
  }
  function presenceText(p) {
    if (p.online) return "В сети";
    var time = typeof p.lastSeen === "number" ? p.lastSeen : 0;
    if (!(time > 0) || isNaN(new Date(time).getTime())) return "Не в сети";
    var now = new Date(), then = new Date(time), passed = now.getTime() - time, minutes = Math.floor(passed / 60000);
    if (passed < 60000) return "Был(а) только что";
    if (minutes < 60) return "Был(а) " + minutes + " " + plural(minutes, "минуту", "минуты", "минут") + " назад";
    var clock = pad(then.getHours()) + ":" + pad(then.getMinutes());
    if (then.toDateString() === now.toDateString()) return "Был(а) сегодня в " + clock;
    if (then.toDateString() === new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString()) return "Был(а) вчера в " + clock;
    return "Был(а) " + pad(then.getDate()) + "." + pad(then.getMonth() + 1) + "." + then.getFullYear() + " в " + clock;
  }
  // кружок присутствия на нижнем правом краю аватара: зелёный — в сети, серый — не в сети, нет данных — скрыт
  function dotClass(p) { return p ? "presence-dot " + (p.online ? "online" : "offline") : "presence-dot hidden"; }
  function paintDots() {
    var nodes = el("chatList").getElementsByClassName("chat-item"), i, dot, head = el("chatDot");
    for (i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute("data-type") !== "user") continue;
      dot = nodes[i].getElementsByClassName("presence-dot")[0];
      if (dot) dot.className = dotClass(presenceOf(nodes[i].getAttribute("data-name")));
    }
    if (head) head.className = currentChat && currentChat.type !== "group" && !isSystemChat(currentChat) && !currentChat.isAi ? dotClass(presenceOf(currentChat.name)) : "presence-dot hidden";
  }
  /* ---------- «печатает…» ---------- */
  // typers[chatId][login] = момент, до которого считаем, что человек печатает; клиент шлёт отметку раз в 4 с, показываем 6 с
  var typers = {}, typingTimer = 0, typingSentAt = 0, TYPING_SHOW_MS = 6000, TYPING_SEND_MS = 4000;
  // Кто показан в статусе: пока хоть кто-то печатает, показываем только «печатает» (запись голоса скрыта); когда печатающих нет, а кто-то
  // записывает голосовое — «записывает голосовое сообщение». У массива есть свойство kind: "" или "voice".
  function typingNow(chatId) {
    var typing = [], voice = [], box = typers[chatId], login, now = new Date().getTime(), list;
    if (box) for (login in box) if (box.hasOwnProperty(login)) {
      if (box[login].until <= now) delete box[login];
      else if (box[login].kind === "voice") voice.push(login); else typing.push(login);
    }
    list = typing.length ? typing : voice;
    list.kind = typing.length ? "" : "voice";
    return list;
  }
  function typingHtml(who, group, short) {
    var label, voice = who.kind === "voice", verb = voice ? ["записывает", "записывают"] : ["печатает", "печатают"], tail = voice ? " голосовое сообщение" : "";
    if (!group) label = verb[0] + tail;
    else if (who.length === 1) label = escapeHtml(who[0]) + " " + verb[0] + tail;
    else if (who.length === 2) label = escapeHtml(who[0]) + " и " + escapeHtml(who[1]) + " " + verb[1] + tail;
    else label = who.length + " " + plural(who.length, "человек", "человека", "человек") + " " + verb[1] + tail;
    return label + (voice ? '<span class="rec-dot" aria-hidden="true"><i></i></span>' : '<span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span>');
  }
  // подпись и список чатов перерисовываем, только когда поменялось, кто печатает: иначе анимация точек каждую секунду начинается заново и дёргается
  var typingSig = "";
  function refreshTyping() {
    var sig = "", chatId;
    for (chatId in typers) if (typers.hasOwnProperty(chatId)) sig += chatId + ":" + typingNow(chatId).kind + typingNow(chatId).join(",") + ";";
    updateSubtitle();
    if (sig !== typingSig) { typingSig = sig; renderChatList(); }
  }
  function typingTick() {
    var chatId, any = false;
    typingTimer = 0;
    for (chatId in typers) if (typers.hasOwnProperty(chatId) && typingNow(chatId).length) any = true;
    refreshTyping();
    if (any) typingTimer = window.setTimeout(typingTick, 1000);
  }
  function onTyping(data) {
    var me = String(data.login).toLowerCase() === myLogin.toLowerCase();
    if (me || !data.chatId) return;
    if (data.kind === "stop") { stopTyping(data.chatId, data.login); refreshTyping(); return; }
    if (!typers[data.chatId]) typers[data.chatId] = {};
    typers[data.chatId][data.login] = { until: new Date().getTime() + TYPING_SHOW_MS, kind: data.kind === "voice" ? "voice" : "" };
    refreshTyping();
    if (!typingTimer) typingTimer = window.setTimeout(typingTick, 1000);
  }
  // человек отправил сообщение — «печатает» сразу пропадает
  function stopTyping(chatId, login) {
    var box = typers[chatId];
    if (!box || !login) return;
    for (var key in box) if (box.hasOwnProperty(key) && key.toLowerCase() === String(login).toLowerCase()) delete box[key];
  }
  // мои нажатия клавиш: сообщаем собеседникам не чаще раза в 4 с
  function reportTyping() {
    var now = new Date().getTime();
    if (!currentChat || !canSendToChat(currentChat) || isSystemChat(currentChat) || currentChat.isAi || !el("messageInput").value) return;
    if (now - typingSentAt < TYPING_SEND_MS) return;
    typingSentAt = now;
    request("typing", { chatId: currentChat.id }).catch(function () {});
  }
  // запись голосового: сообщаем участникам чата, где началась запись, и снимаем отметку в том же чате
  var recordingChat = null;
  function reportRecording(kind) {
    var id = kind === "voice" ? (currentChat && !isSystemChat(currentChat) && !currentChat.isAi ? currentChat.id : null) : recordingChat;
    if (!id) return;
    recordingChat = kind === "voice" ? id : null;
    request("typing", { chatId: id, kind: kind }).catch(function () {});
  }
  var aiOnline = null;   // null — сервер не сообщал (старый сервер)
  function setAiOnline(value) {
    if (aiOnline === value) return;
    aiOnline = value;
    if (currentChat && currentChat.isAi) updateSubtitle();
  }
  function updateSubtitle() {
    paintDots();
    if (!currentChat) return;
    var node = el("chatSubtitle"), seen = currentChat.type === "group" || isSystemChat(currentChat) || currentChat.isAi ? null : presenceOf(currentChat.name), who = typingNow(currentChat.id);
    if (who.length && !isSystemChat(currentChat)) {
      var html = typingHtml(who, currentChat.type === "group", false);
      if (node.getAttribute("data-typing") !== html) { node.innerHTML = html; node.setAttribute("data-typing", html); }
      node.className = "chat-subtitle is-typing"; return;
    }
    node.removeAttribute("data-typing");
    node.className = "chat-subtitle";
    if (isSystemChat(currentChat)) { text(node, currentChat.type === "info" ? "Новости AXML" : "Только для вас"); return; }
    if (currentChat.isAi) {
      // доступность ИИ-моста: «онлайн», пока мост на связи; при лимитах OpenRouter или обрыве — «офлайн»
      if (aiOnline === true) { text(node, "онлайн"); node.className = "chat-subtitle ai-online"; }
      else if (aiOnline === false) { text(node, "офлайн · ответит позже"); node.className = "chat-subtitle ai-offline"; }
      else text(node, "ИИ-ассистент");
      return;
    }
    if (seen) text(node, presenceText(seen));
    else text(node, currentChat.type === "group" ? "Групповой чат" : "личные сообщения");
  }
  // собеседник мог сменить логин, пока не было связи
  function syncTitle() {
    var i;
    for (i = 0; i < chats.length; i++) {
      if (currentChat && chats[i].chatId === currentChat.id && chats[i].name !== currentChat.name) {
        currentChat.name = chats[i].name;
        text(el("chatTitle"), currentChat.name);
        paintChatAvatar();
        renderChatList();
      }
    }
    updateSubtitle();
  }
  // «5 минут назад» со временем устаревает
  function renderPresence() {
    if (!el("messenger") || el("messenger").className.indexOf("hidden") >= 0) return;
    updateSubtitle();
    if ((modalView === "members" || modalView === "groupSettings") && membersList.length) renderMembers();
  }

  /* ---------- пинг: время ответа сервера на whoami ---------- */
  function showPing(ms) {
    var node = el("ping");
    if (ms === null) { node.className = "ping hidden"; return; }
    node.className = "ping " + (ms < 150 ? "good" : ms < 400 ? "fair" : "poor");
    text(el("pingText"), ms + " мс");
  }
  function measurePing() {
    if (pinging || !token || !socket || socket.readyState !== 1 || document.hidden) return;
    var started = new Date().getTime(), ws = socket, used = token, mark = pinging = started;
    request("whoami", {}).then(function (info) {
      if (pinging === mark) pinging = 0;
      if (socket !== ws || token !== used) return;
      myLogin = info.login || myLogin;
      showPing(new Date().getTime() - started);
    }).catch(function () { if (pinging === mark) pinging = 0; if (socket === ws) showPing(null); });
  }

  /* ---------- меню сообщения ---------- */
  // будущие действия («Закрепить», «Переслать», «Удалить») добавляются сюда:
  // { label: "…", danger: false, available: function (message) {…}, run: function (message) {…} }
  var MESSAGE_ACTIONS = [
    { label: "Ответить", available: function () { return !!currentChat && canSendToChat(currentChat); }, run: function (message) { setReply(message); } },
    { label: "Скопировать", available: function (message) { return !!message.text; }, run: function (message) { copyMessage(message.text); },
      runMany: function (messages) {
        var texts = [], i;
        for (i = 0; i < messages.length; i++) if (messages[i].text) texts.push(messages[i].text); // сообщения только с фото и видео пропускаются
        if (texts.length) copyMessage(texts.join("\n")); else flash("В выбранных сообщениях нет текста");
      } },
    { label: "Скачать", available: function (message) { return hasDownloadable(message); }, run: function (message) { window.AvorerMedia.download(message.attachments); } },
    // из Инфо канала пересылать нельзя; для нескольких выбранных сообщений порядок сохраняется (selectedMessages идёт по id)
    { label: "Переслать", available: function () { return canForwardFromCurrent(); }, manyAvailable: function () { return canForwardFromCurrent(); },
      run: function (message) { forwardMessages([message]); }, runMany: function (messages) { forwardMessages(messages); } },
    // только свои сообщения (даже администратор группы чужие удалить не может); несколько выбранных удаляются, только если все свои
    { label: "Удалить", danger: true, available: function (message) { return isMine(message) && !!currentChat && currentChat.type !== "info"; }, run: function (message) { deleteOwnMessage(message); },
      manyAvailable: function (list) {
        var i;
        if (!currentChat || currentChat.type === "info" || !list || !list.length) return false;
        for (i = 0; i < list.length; i++) if (!isMine(list[i])) return false;
        return true;
      },
      runMany: function (messages) { deleteOwnMessages(messages); } }
  ];
  function hasDownloadable(m) {
    var i, list = m && m.attachments;
    if (!window.AvorerMedia || !window.AvorerMedia.download || !list) return false;
    for (i = 0; i < list.length; i++) if (list[i].mediaType === "image" || list[i].mediaType === "video" || list[i].mediaType === "file") return true;
    return false;
  }
  function canForwardFromCurrent() { return !!currentChat && currentChat.type !== "info"; }
  function deleteOwnMessage(message, ok) {
    if (!currentChat || !message || !isMine(message) || currentChat.type === "info") return;
    if (!ok) { askConfirm("Удалить сообщение у всех участников чата? Восстановить его будет нельзя.", "Удалить", function () { deleteOwnMessage(message, true); }); return; }
    var chatId = currentChat.id, id = message.id;
    function gone() { if (currentChat && currentChat.id === chatId) removeMessages([id]); refreshLists(); }
    request("deleteMessage", { chatId: chatId, messageId: id }).then(gone).catch(function (e) {
      if (e && e.code === "message_not_found") { gone(); return; } // уже удалено (например, с другого устройства)
      if (e && e.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
      showError(e);
    });
  }
  // несколько выбранных сообщений: одно подтверждение, потом по одному запросу; пропавшие на сервере считаются удалёнными
  function deleteOwnMessages(list, ok) {
    var mine = [], i, chatId, done = [], index = 0;
    if (!currentChat || currentChat.type === "info") return;
    for (i = 0; i < list.length; i++) if (isMine(list[i])) mine.push(list[i]);
    if (!mine.length) return;
    if (!ok) { askConfirm("Удалить сообщения (" + mine.length + ") у всех участников чата? Восстановить их будет нельзя.", "Удалить", function () { deleteOwnMessages(mine, true); }, true); return; }
    chatId = currentChat.id;
    function finish() { if (currentChat && currentChat.id === chatId && done.length) removeMessages(done); refreshLists(); }
    (function next() {
      var message;
      if (index >= mine.length) { finish(); return; }
      message = mine[index++];
      request("deleteMessage", { chatId: chatId, messageId: message.id }).then(function () { done.push(message.id); next(); }).catch(function (e) {
        if (e && e.code === "message_not_found") { done.push(message.id); next(); return; }
        finish();
        if (e && e.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
        showError(e);
      });
    }());
  }
  /* ---------- пересылка ---------- */
  var FORWARD_MAX = 50; // столько же принимает сервер за один запрос
  // получатели: личные чаты, группы и свои Избранные; Инфо канал и текущий чат не предлагаются
  function forwardTargets(sourceId) {
    var out = [], i;
    for (i = 0; i < chats.length; i++) {
      if (chats[i].chatId === sourceId || chats[i].type === "info") continue;
      if (chats[i].type === "favorites" && !chats[i].canForwardTo) continue;
      out.push(chats[i]);
    }
    return out;
  }
  function forwardMessages(list) {
    if (!canForwardFromCurrent() || !list || !list.length) return;
    if (list.length > FORWARD_MAX) { flash("За один раз можно переслать не больше " + FORWARD_MAX + " сообщений"); return; }
    var ids = [], i;
    for (i = 0; i < list.length; i++) ids.push(list[i].id);
    ids.sort(function (a, b) { return a - b; }); // от старого к новому
    forwardModal(currentChat.id, ids);
  }
  var forwardPaint = null;
  function forwardModal(sourceId, ids) {
    openModal('<h3>Переслать' + (ids.length > 1 ? ' · ' + ids.length : '') + '</h3><input id="forwardSearch" type="search" placeholder="Поиск" aria-label="Поиск" autocomplete="off">' +
      '<div id="forwardList" class="member-list forward-list"></div>');
    var serial = modalSerial, targets = forwardTargets(sourceId), box = el("forwardList"), busy = false;
    function paint() {
      var q = el("forwardSearch").value.toLowerCase(), html = "", first = "", i, t, row, kind, gav;
      for (i = 0; i < targets.length; i++) {
        t = targets[i];
        if (q && t.name.toLowerCase().indexOf(q) < 0) continue;
        kind = t.type === "group" ? "Группа" : t.type === "favorites" ? "Только для вас" : "Личный чат";
        if (t.type === "group" && t.avatarUrl) loadGroupAvatar(t.id, t.avatarUrl);
        gav = t.type === "group" && t.avatarUrl ? groupAvatarMarkup(t.id, t.avatarUrl) : "";
        row = '<div class="member-line" data-chat="' + Number(t.chatId) + '" data-name="' + escapeHtml(t.name) + '"><div class="avatar' + (t.type === "group" ? ' group' : '') + (gav ? ' group-avatar-img-wrap forward-group-avatar' : '') + (t.type === "favorites" ? ' system favorites' : '') + (t.isAi ? ' system ai' : '') + '"' + (t.type === "user" && !t.isAi ? avatarAttr(t.name) : '') + '>' +
          (gav ? gav : t.isAi ? icon("robot", 26) : t.type === "favorites" ? icon("bookmark", 26) : escapeHtml(t.name.charAt(0).toUpperCase()) + (t.type === "user" ? avatars.html(t.name) : '')) + '</div><div class="member-text"><div class="member-name">' + escapeHtml(t.name) + '</div><div class="member-status">' + kind + '</div></div></div>';
        if (t.type === "favorites") first += row; else html += row; // Избранные всегда первыми
      }
      box.innerHTML = first + html || '<div class="invite-empty">Нет подходящих чатов</div>';
      avatars.refresh(box);
    }
    // один обработчик на весь список, а не по обработчику на строку
    box.onclick = function (event) {
      var node = event.target, targetId, name;
      if (busy) return;
      while (node && node !== box && !(node.getAttribute && node.getAttribute("data-chat"))) node = node.parentNode;
      if (!node || node === box) return;
      targetId = Number(node.getAttribute("data-chat")); name = node.getAttribute("data-name");
      busy = true; box.className += " busy"; // повторное нажатие во время запроса не отправит ещё одну пересылку
      request("forwardMessages", { sourceChatId: sourceId, messageIds: ids, targetChatId: targetId }).then(function () {
        if (serial === modalSerial) closeModal();
        flash("Переслано: " + name);
        refreshLists();
      }).catch(function (e) {
        if (serial === modalSerial) busy = false;
        if (e && e.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
        showError(e);
      });
    };
    el("forwardSearch").oninput = paint;
    forwardPaint = paint;   // когда аватарка группы догрузится, список перерисуется
    paint();
  }
  // iOS 9 не умеет копировать из скрипта: тогда показываем текст в окне, где его можно выделить и скопировать вручную
  function copyMessage(value) {
    function done() { flash("Скопировано"); }
    function legacy() {
      var area = document.createElement("textarea"), copied = false;
      area.value = value; area.setAttribute("readonly", "");
      area.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;font-size:16px";
      document.body.appendChild(area);
      try { area.focus(); area.setSelectionRange(0, value.length); copied = document.execCommand("copy"); } catch (e) {}
      document.body.removeChild(area);
      if (copied) done(); else manual();
    }
    function manual() {
      openModal('<h3>Скопируйте текст</h3><textarea id="copyArea" class="copy-area" readonly rows="5"></textarea><div class="account-hint">Нажмите на текст и выберите «Копировать» в меню браузера.</div><button id="copyClose" class="plain-button" type="button">Закрыть</button>');
      el("copyArea").value = value;
      el("copyClose").onclick = closeModal;
      try { el("copyArea").focus(); el("copyArea").setSelectionRange(0, value.length); } catch (e) {}
    }
    if (window.navigator.clipboard && window.navigator.clipboard.writeText) window.navigator.clipboard.writeText(value).then(done, legacy);
    else legacy();
  }
  // «Отправлено» всегда сверху, под ним — «Просмотрено» и время просмотра (время сервер отдаёт в readBy.readTimes; у старых прочтений его нет)
  function sentLine(m) {
    var sent = new Date(m.time);
    return isNaN(sent.getTime()) ? '' : '<div class="mm-empty">Отправлено ' + formatDate(sent.getTime()) + '</div>';
  }
  function readTime(m, login) {
    var at = m.readBy && m.readBy.readTimes ? Number(m.readBy.readTimes[login]) : 0;
    return at ? formatDate(at) : "";
  }
  function readInfoHtml(m) {
    var group = currentChat.type === "group", html = "", i, readers, count, when;
    if (!isMine(m)) return '<div class="mm-title">' + (m.from ? 'Сообщение от ' + escapeHtml(m.from) : 'Сообщение AXML') + '</div>' + sentLine(m);
    if (currentChat.type === "favorites") return sentLine(m);
    if (!m.readBy) return sentLine(m) + '<div class="mm-empty">Сведения о просмотрах пока недоступны.</div>';
    readers = m.readBy.readers || []; count = Number(m.readBy.count) || 0;
    if (!group) {
      when = count ? readTime(m, readers[0]) : "";
      return sentLine(m) + '<div class="mm-empty mm-read">' + (count ? 'Просмотрено' + (when ? ' ' + when : '') : 'Не просмотрено') + '</div>';
    }
    html = sentLine(m) + '<button class="mm-views' + (readersOpen ? ' open' : '') + '" type="button" aria-expanded="' + (readersOpen ? 'true' : 'false') + '"><span>' +
      count + ' ' + plural(count, "просмотр", "просмотра", "просмотров") + '</span><i class="mm-arrow"></i></button>';
    if (!readersOpen) return html;
    if (!readers.length) return html + '<div class="mm-empty">Пока никто не просмотрел</div>';
    html += '<div class="mm-readers">';
    for (i = 0; i < readers.length; i++) {
      when = readTime(m, readers[i]);
      html += '<div class="mm-reader"><div class="avatar"' + avatarAttr(readers[i]) + '>' + avatars.html(readers[i]) + escapeHtml(String(readers[i]).charAt(0).toUpperCase()) + '</div><div class="mm-name">' + escapeHtml(readers[i]) + (when ? '<span class="mm-when">' + when + '</span>' : '') + '</div>' +
        '<button class="mm-chat" type="button" data-login="' + escapeHtml(readers[i]) + '" title="Открыть личный чат" aria-label="Открыть личный чат с ' + escapeHtml(readers[i]) + '">' + icon("chat") + '</button></div>';
    }
    return html + '</div>';
  }
  // выбранные сообщения: один — обычное меню, два и больше — только «Скопировать» для всех выбранных
  function selectedIds() {
    var ids = [], key;
    for (key in selected) if (selected.hasOwnProperty(key) && knownIds[key] && el("msg-" + key)) ids.push(Number(key));
    ids.sort(function (a, b) { return a - b; });
    return ids;
  }
  function selectedMessages() {
    var ids = selectedIds(), list = [], i;
    for (i = 0; i < ids.length; i++) list.push(knownIds[ids[i]]);
    return list;
  }
  function renderMessageMenu() {
    var menu = el("messageMenu"), list = selectedMessages(), many = list.length > 1, m = list[0], html, actions = [], i;
    if (!m) return;
    html = many ? '' : reactionStripHtml(m) + '<div class="mm-section">' + readInfoHtml(m) + reactionListHtml(m) + '</div>';
    for (i = 0; i < MESSAGE_ACTIONS.length; i++) {
      if (many ? (!MESSAGE_ACTIONS[i].runMany || (MESSAGE_ACTIONS[i].manyAvailable && !MESSAGE_ACTIONS[i].manyAvailable(list))) : (MESSAGE_ACTIONS[i].available && !MESSAGE_ACTIONS[i].available(m))) continue;
      actions.push(MESSAGE_ACTIONS[i]);
    }
    for (i = 0; i < actions.length; i++) html += '<button class="mm-action' + (many ? ' first' : '') + (actions[i].danger ? ' danger' : '') + '" type="button" role="menuitem">' +
      escapeHtml(actions[i].label) + (many ? ' (' + list.length + ')' : '') + '</button>';
    menu.innerHTML = html;
    avatars.refresh(menu); // аватарки просмотревших: из кэша сразу, остальные подгрузятся
    var buttons = menu.getElementsByClassName("mm-action");
    for (i = 0; i < buttons.length; i++) buttons[i].onclick = (function (action, items) {
      return function () { closeMessageMenu(); if (items.length > 1) action.runMany(items); else action.run(items[0]); };
    }(actions[i], list));
    var views = menu.getElementsByClassName("mm-views")[0], chats = menu.getElementsByClassName("mm-chat"), reacts, more, rviews, tabs;
    if (views && !hasClassName(views, "mm-react-views")) views.onclick = function () { readersOpen = !readersOpen; refreshMenu(); };
    if (!many) {
      reacts = menu.getElementsByClassName("mm-react");
      for (i = 0; i < reacts.length; i++) reacts[i].onclick = function () { var emoji = this.getAttribute("data-emoji"); closeMessageMenu(); sendReaction(m, emoji); };
      more = menu.getElementsByClassName("mm-react-more")[0];
      if (more) more.onclick = function () { reactPickerOpen = !reactPickerOpen; refreshMenu(); };
      rviews = menu.getElementsByClassName("mm-react-views")[0];
      if (rviews) rviews.onclick = function () { reactListOpen = !reactListOpen; reactFilter = ""; refreshMenu(); };
      tabs = menu.getElementsByClassName("mm-react-tab");
      for (i = 0; i < tabs.length; i++) tabs[i].onclick = function () { reactFilter = this.getAttribute("data-filter"); refreshMenu(); };
    }
    for (i = 0; i < chats.length; i++) chats[i].onclick = function () {
      var login = this.getAttribute("data-login");
      closeMessageMenu(); openDm(login);
    };
  }
  // рядом с сообщением: под ним, если не помещается — над ним, и всегда в пределах экрана
  function placeMessageMenu(bubble, mine) {
    var menu = el("messageMenu"), box = bubble.getBoundingClientRect(), edge = 8;
    var screenW = document.documentElement.clientWidth, screenH = window.innerHeight;
    menu.style.left = "0px"; menu.style.top = "0px";
    menu.style.maxHeight = (screenH - edge * 2) + "px";
    var width = menu.offsetWidth, height = menu.offsetHeight;
    var left = mine ? box.right - width : box.left, top = box.bottom + 6;
    if (top + height > screenH - edge) top = box.top - height - 6;
    if (top < edge) top = screenH - height - edge;
    menu.style.left = Math.max(edge, Math.min(left, screenW - width - edge)) + "px";
    menu.style.top = Math.max(edge, Math.min(top, screenH - height - edge)) + "px";
  }
  function markSelected() {
    var marked = el("messages").getElementsByClassName("menu-target"), ids = selectedIds(), i, bubble;
    while (marked.length) marked[0].className = marked[0].className.replace(" menu-target", "");
    for (i = 0; i < ids.length; i++) { bubble = el("msg-" + ids[i]); if (bubble) bubble.className += " menu-target"; }
  }
  function openMessageMenu(id) {
    if (!knownIds[id] || !el("msg-" + id) || !currentChat) return;
    menuGuard = new Date().getTime();
    (function (box) { box.style.pointerEvents = "none"; window.setTimeout(function () { box.style.pointerEvents = ""; }, 600); }(el("messageMenu")));   // пока палец ещё над меню, пункты не подсвечиваются
    closeMessageMenu();
    selected[id] = true; menuMessageId = id; readersOpen = false; reactPickerOpen = false; reactListOpen = false; reactFilter = "";
    document.body.className += " selecting";
    show(el("messageMenuBackdrop")); show(el("messageMenu"));
    if (drag) el("messageMenu").style.pointerEvents = "none";
    refreshMenu();
  }
  // обновляет подсветку и меню под текущий выбор; пустой выбор закрывает меню
  function refreshMenu() {
    if (menuMessageId === null) return;
    var ids = selectedIds(), m, bubble, list, top;
    if (!ids.length) { closeMessageMenu(); return; }
    if (!selected[menuMessageId] || !el("msg-" + menuMessageId)) menuMessageId = ids[ids.length - 1];
    if (ids.length > 1) { readersOpen = false; reactPickerOpen = false; reactListOpen = false; }
    m = knownIds[menuMessageId]; bubble = el("msg-" + menuMessageId);
    list = el("messageMenu").getElementsByClassName("mm-readers")[0]; top = list ? list.scrollTop : 0;    markSelected();
    renderMessageMenu();
    list = el("messageMenu").getElementsByClassName("mm-readers")[0];
    if (list) list.scrollTop = top;
    if (ids.length > 1) placeMenuOnTop(); else placeMessageMenu(bubble, isMine(m));
  }
  // при нескольких выбранных меню уходит наверх экрана, чтобы не закрывать сообщения, которые ещё надо отметить
  function placeMenuOnTop() {
    var menu = el("messageMenu"), view = el("messageArea").getBoundingClientRect(), head = document.getElementsByClassName("chat-header")[0];
    var screenW = document.documentElement.clientWidth, top = view.top, width, left;
    // Опора — неподвижная видимая область переписки (#messageArea), а не высокий
    // прокручиваемый блок #messages: у него top уезжает вместе с прокруткой, и кнопка
    // оказывалась посередине экрана. Кнопка всегда сразу под шапкой чата.
    if (head) top = Math.max(top, head.getBoundingClientRect().bottom);
    menu.style.maxHeight = ""; menu.style.top = Math.max(8, top + 8) + "px"; menu.style.left = "0px";
    width = menu.offsetWidth; left = view.left + (view.width - width) / 2;
    menu.style.left = Math.max(8, Math.min(left, screenW - width - 8)) + "px";
  }
  function closeMessageMenu() {
    if (menuMessageId === null) return;
    selected = {}; markSelected();
    menuMessageId = null;
    document.body.className = document.body.className.replace(" selecting", "");
    hide(el("messageMenu")); hide(el("messageMenuBackdrop"));
    el("messageMenu").style.pointerEvents = "";
  }
  function toggleSelect(id) {
    if (!knownIds[id] || !el("msg-" + id)) return;
    if (menuMessageId === null) { openMessageMenu(id); return; }
    if (selected[id]) delete selected[id]; else { selected[id] = true; menuMessageId = id; }
    refreshMenu();
  }
  function messageIdAt(node) {
    while (node && node !== document.body) {
      if (node.nodeType === 1 && /^msg-\d+$/.test(node.id)) return Number(node.getAttribute("data-id"));
      node = node.parentNode;
    }
    return null;
  }
  function inside(node, id) {
    while (node && node !== document.body) { if (node.id === id) return true; node = node.parentNode; }
    return false;
  }
  function cancelPress() { if (press) window.clearTimeout(press.timer); press = null; }
  function pressSelect(id) { if (menuMessageId === null) openMessageMenu(id); else toggleSelect(id); }
  // долгое нажатие: iOS не присылает contextmenu, поэтому считаем время касания сами
  function onTouchStart(event) {
    lastTouch = new Date().getTime();
    cancelPress();
    var id = messageIdAt(event.target);
    if (id === null || event.touches.length !== 1) return;
    var current = press = { id: id, x: event.touches[0].clientX, y: event.touches[0].clientY, fired: false };
    current.timer = window.setTimeout(function () { current.fired = true; menuGuard = new Date().getTime(); pressSelect(current.id); }, 500);
  }
  function onTouchMove(event) {
    if (!press || press.fired) return;
    var touch = event.touches[0];
    if (event.touches.length !== 1 || Math.abs(touch.clientX - press.x) > 10 || Math.abs(touch.clientY - press.y) > 10) cancelPress();
  }
  function onTouchEnd(event) {
    lastTouch = new Date().getTime();
    if (press && press.fired) {
      // иначе браузер пошлёт «клик» и выбор тут же сбросится
      if (event.cancelable !== false) event.preventDefault();
      lastLongPress = lastTouch;
    }
    cancelPress();
  }
  function onMessageContextMenu(event) {
    var id = messageIdAt(event.target), node = event.target;
    if (id === null) return;
    while (node && node !== event.currentTarget) { // у ссылки остаётся системное меню («Открыть в новой вкладке»)
      if (node.tagName === "A" && !press && new Date().getTime() - lastTouch >= 1000) return;
      node = node.parentNode;
    }
    event.preventDefault();
    if (press || new Date().getTime() - lastTouch < 1000) { // Android сам шлёт contextmenu при долгом нажатии
      if (press) { window.clearTimeout(press.timer); press.fired = true; }
      if (menuMessageId !== id) pressSelect(id);
    } else pressSelect(id);
  }
  // пока выбор открыт, любое нажатие вне меню: по сообщению — отметить/снять, по пустому месту — отменить выбор
  function onDocumentClick(event) {
    // палец, которым зажали сообщение, часто оказывается над только что открывшимся меню: его отпускание не должно нажимать кнопку
    if (menuMessageId !== null && inside(event.target, "messageMenu") && new Date().getTime() - menuGuard < 600) { event.preventDefault(); event.stopPropagation(); return; }
    if (menuMessageId === null || inside(event.target, "messageMenu")) return;
    event.preventDefault(); event.stopPropagation();
    var now = new Date().getTime();
    if (now - lastLongPress < 400 || now - dragEnd < 300) return;
    var id = inside(event.target, "messages") ? messageIdAt(event.target) : null;
    if (id !== null) toggleSelect(id); else closeMessageMenu();
  }
  function onDocumentContextMenu(event) {
    var now = new Date().getTime();
    if (now - dragEnd < 300) { event.preventDefault(); event.stopPropagation(); return; }
    if (menuMessageId === null || inside(event.target, "messageMenu")) { if (menuMessageId !== null) event.preventDefault(); return; }
    event.preventDefault(); event.stopPropagation();
    var id = inside(event.target, "messages") ? messageIdAt(event.target) : null;
    if (press || now - lastTouch < 1000) { // долгое нажатие обрабатывает таймер
      if (press && !press.fired && id !== null) { window.clearTimeout(press.timer); press.fired = true; toggleSelect(id); }
      return;
    }
    if (id !== null) toggleSelect(id); else closeMessageMenu();
  }
  // мышь: зажать (левую при открытом выборе или правую) и вести по сообщениям — выбрать все от первого до текущего
  function messageRange(from, to) {
    var nodes = el("messages").getElementsByClassName("message"), ids = [], i, id, inRange = false;
    for (i = 0; i < nodes.length; i++) {
      id = Number(nodes[i].getAttribute("data-id"));
      if (id === from || id === to) { ids.push(id); if (from === to) break; inRange = !inRange; continue; }
      if (inRange) ids.push(id);
    }
    return ids;
  }
  function onMouseDown(event) {
    drag = null;
    if (new Date().getTime() - lastTouch < 1000 || !inside(event.target, "messages")) return;
    if (!(event.button === 2 || (event.button === 0 && menuMessageId !== null))) return;
    var id = messageIdAt(event.target);
    if (id === null) return;
    drag = { id: id, button: event.button, moved: false, base: {}, last: id };
    var key; for (key in selected) if (selected.hasOwnProperty(key)) drag.base[key] = true;
    el("messageMenu").style.pointerEvents = "none"; // меню не должно перехватывать мышь под курсором
  }
  function onMouseMove(event) {
    if (!drag) return;
    if (event.buttons !== undefined && !(event.buttons & (drag.button === 2 ? 2 : 1))) { drag = null; return; }
    var id = messageIdAt(event.target);
    if (id === null || id === drag.last || (!drag.moved && id === drag.id)) return;
    var range = messageRange(drag.id, id), key, i;
    drag.moved = true; drag.last = id;
    selected = {};
    for (key in drag.base) if (drag.base.hasOwnProperty(key)) selected[key] = true;
    for (i = 0; i < range.length; i++) selected[range[i]] = true;
    if (menuMessageId === null) {
      menuMessageId = id; readersOpen = false;
      document.body.className += " selecting";
      show(el("messageMenuBackdrop")); show(el("messageMenu"));
    } else menuMessageId = id;
    refreshMenu();
  }
  function onMouseUp() {
    if (drag && drag.moved) dragEnd = new Date().getTime();
    drag = null;
    el("messageMenu").style.pointerEvents = "";
  }

  // короткая плашка внизу экрана: исчезает сама и ничего не закрывает
  var flashTimer = null;
  function flash(message, ms) {
    var node = el("flash");
    if (!node) { node = document.createElement("div"); node.id = "flash"; node.className = "flash hidden"; node.setAttribute("role", "status"); document.body.appendChild(node); }
    text(node, message); node.className = "flash";
    window.clearTimeout(flashTimer);
    flashTimer = window.setTimeout(function () { node.className = "flash hidden"; }, ms || 1700);
  }
  function showToast(message) { openModal('<p>' + escapeHtml(message) + '</p><button id="toastOk" class="primary-button full" type="button">ОК</button>'); el("toastOk").onclick = closeModal; }
  /* ---------- ссылки-приглашения: управление ---------- */
  var INVITE_ERRORS = {
    invite_invalid: "Ссылка-приглашение недействительна. Проверьте, что она скопирована целиком.",
    invite_revoked: "Это приглашение отозвано. Попросите участника группы прислать новую ссылку.",
    invite_expired: "Срок действия приглашения истёк. Попросите участника группы прислать новую ссылку.",
    invite_exhausted: "Лимит вступлений по этой ссылке исчерпан. Попросите участника группы прислать новую.",
    invite_unavailable: "Приглашение стало недоступным, пока вы вступали. Попросите новую ссылку."
  };
  var EXPIRY_CHOICES = [["", "Без ограничения"], ["1", "1 час"], ["24", "1 день"], ["168", "7 дней"], ["720", "30 дней"], ["8760", "365 дней"]];
  var USES_CHOICES = [["", "Без ограничения"], ["1", "1 вступление"], ["5", "5 вступлений"], ["10", "10 вступлений"], ["25", "25 вступлений"], ["100", "100 вступлений"], ["1000", "1000 вступлений"]];

  // старый сервер, ещё не знающий новых действий, отвечает именно так
  function unsupported(e) { return !!e && e.message === "Неизвестный запрос."; }
  function inviteErrorText(e) {
    if (INVITE_ERRORS.hasOwnProperty(e.code)) return INVITE_ERRORS[e.code];
    if (unsupported(e)) return "Сервер пока не поддерживает ссылки-приглашения. Попробуйте позже.";
    if (e.code === "no_chat") return "Группа больше недоступна.";
    return e.message || "Не удалось выполнить действие.";
  }
  function showInvitePermissionError(e) {
    if (!e || e.code !== "forbidden") return false;
    showError(new Error("Недостаточно прав для этого действия."));
    return true;
  }
  function formatDate(ms) {
    var d = new Date(ms);
    return pad(d.getDate()) + "." + pad(d.getMonth() + 1) + "." + d.getFullYear() + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }
  function fact(name, value, valueClass) {
    return '<div class="fact"><span class="fact-name">' + name + '</span><span class="fact-value' + (valueClass ? ' ' + valueClass : '') + '">' + escapeHtml(value) + '</span></div>';
  }
  function limitFacts(invite) {
    return fact("Действует до", invite.expiresAt === null ? "без срока" : formatDate(invite.expiresAt)) +
      fact("Использований", invite.usesCount + (invite.maxUses === null ? " (без лимита)" : " из " + invite.maxUses));
  }

  // Сервер не отдаёт ссылку повторно, поэтому созданные здесь помним в этом браузере.
  // Ключ — группа и время создания; при выходе из аккаунта всё стирается.
  function readLinks() {
    var saved = linkMemory;
    try { saved = JSON.parse(window.localStorage.getItem("avorerxml-invite-links")) || saved; } catch (e) {}
    if (!saved || !saved.links || saved.owner !== myLogin.toLowerCase()) saved = { owner: myLogin.toLowerCase(), links: {} };
    return saved;
  }
  function writeLinks(saved) {
    linkMemory = saved;
    try { window.localStorage.setItem("avorerxml-invite-links", JSON.stringify(saved)); } catch (e) {}
  }
  function setLink(chatId, createdAt, url) {
    var saved = readLinks();
    if (url) saved.links[chatId + ":" + createdAt] = url; else delete saved.links[chatId + ":" + createdAt];
    writeLinks(saved);
  }
  function renameLinkOwner(login) { var saved = readLinks(); saved.owner = login.toLowerCase(); writeLinks(saved); }
  function forgetLinks() {
    linkMemory = null;
    try { window.localStorage.removeItem("avorerxml-invite-links"); } catch (e) {}
  }

  function linkBlock(suffix) {
    // поле не readonly: на старых iOS в readonly нельзя выделить текст для копирования
    return '<input id="link' + suffix + '" class="link-input" type="text" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" aria-label="Ссылка-приглашение">' +
      '<button id="copy' + suffix + '" class="primary-button full" type="button">Копировать ссылку</button>' +
      '<div id="copied' + suffix + '" class="copy-status" aria-live="polite"></div>';
  }
  function bindLink(suffix, url) {
    var input = el("link" + suffix), status = el("copied" + suffix);
    input.value = url;
    input.oninput = function () { input.value = url; };
    el("copy" + suffix).onclick = function () { copyText(input, url, status); };
  }
  function copyText(input, value, status) {
    function done() { text(status, "Ссылка скопирована"); }
    function manual() {
      var copied = false;
      input.focus();
      try { input.setSelectionRange(0, value.length); copied = document.execCommand("copy"); } catch (e) {}
      if (copied) done();
      else text(status, "Не получилось скопировать автоматически. Выделите ссылку и скопируйте вручную.");
    }
    if (window.navigator.clipboard && window.navigator.clipboard.writeText) window.navigator.clipboard.writeText(value).then(done, manual);
    else manual();
  }

  function backToGroup(chatId) {
    if (currentChat && currentChat.id === chatId) chatInfoModal(); else closeModal();
  }
  function closeInvitesFor(chatId) {
    if (modalView.indexOf("invite") === 0 && invitesChatId === chatId) closeModal();
  }
  function invitesModal(chatId) {
    if (currentChat && currentChat.id === chatId && !canListInvites(currentChat)) { invitesCreateOnlyModal(chatId); return; }
    openModal('<h3>Ссылки-приглашения</h3><button id="createInviteOpen" class="primary-button full" type="button">Создать ссылку</button>' +
      '<div id="inviteListError" class="error-text" aria-live="polite"></div><div id="inviteList"><div class="invite-empty">Загрузка…</div></div>' +
      '<button id="invitesBack" class="notify-btn notify-on system-info-close" type="button">Назад</button>');
    modalView = "invites"; invitesChatId = chatId;
    el("createInviteOpen").onclick = function () { createInviteModal(chatId); };
    el("invitesBack").onclick = function () { backToGroup(chatId); };
    loadInvites(chatId);
  }
  // модератор или обычный участник (когда ему разрешили приглашать) может создать ссылку, но не видит список и не отзывает ссылки
  function invitesCreateOnlyModal(chatId) {
    openModal('<h3>Ссылки-приглашения</h3><button id="createInviteOpen" class="primary-button full" type="button">Создать ссылку</button>' +
      '<div class="account-hint">Созданную ссылку можно отправить любому человеку. Список ссылок и их отзыв доступны владельцу и администраторам.</div>' +
      '<button id="invitesBack" class="notify-btn notify-on system-info-close" type="button">Назад</button>');
    modalView = "invites-basic"; invitesChatId = chatId;
    el("createInviteOpen").onclick = function () { createInviteModal(chatId); };
    el("invitesBack").onclick = function () { backToGroup(chatId); };
  }
  function loadInvites(chatId) {
    var serial = modalSerial;
    request("listInvites", { chatId: chatId }).then(function (result) {
      if (serial !== modalSerial) return;
      text(el("inviteListError"), "");
      renderInvites(chatId, result.invites || []);
    }).catch(function (e) {
      if (serial !== modalSerial) return;
      if (showInvitePermissionError(e)) return;
      text(el("inviteListError"), inviteErrorText(e));
      el("inviteList").innerHTML = '<button id="invitesRetry" class="outline-button" type="button">Повторить</button>';
      el("invitesRetry").onclick = function () { invitesModal(chatId); };
    });
  }
  function renderInvites(chatId, invites) {
    var html = "", links = [], saved = readLinks(), i, v, state, url, active;
    for (i = 0; i < invites.length; i++) {
      v = invites[i];
      state = v.revoked ? ["revoked", "Отозвана"] : v.expired ? ["expired", "Срок истёк"] : v.exhausted ? ["exhausted", "Лимит исчерпан"] : ["active", "Активна"];
      active = state[0] === "active";
      url = saved.links[chatId + ":" + v.createdAt];
      html += '<div class="invite-card ' + state[0] + '"><div class="invite-head"><span class="invite-title">Ссылка № ' + Number(v.id) + '</span>' +
        '<span class="invite-state">' + state[1] + '</span></div>' + fact("Создана", formatDate(v.createdAt)) + limitFacts(v) +
        (v.revoked ? fact("Отозвана", formatDate(v.revokedAt)) : "");
      if (active) {
        if (url) { html += linkBlock(Number(v.id)); links.push([Number(v.id), url]); }
        else html += '<div class="invite-note">Саму ссылку можно увидеть только в браузере, где она создана.</div>';
        html += '<button class="outline-button revoke-button" type="button" data-id="' + Number(v.id) + '" data-created="' + Number(v.createdAt) + '">Отозвать</button>';
      }
      html += '</div>';
    }
    el("inviteList").innerHTML = html || '<div class="invite-empty">Для этой группы ещё нет ссылок.</div>';
    for (i = 0; i < links.length; i++) bindLink(links[i][0], links[i][1]);
    var buttons = el("inviteList").getElementsByClassName("revoke-button");
    for (i = 0; i < buttons.length; i++) buttons[i].onclick = function () {
      revokeInvite(chatId, Number(this.getAttribute("data-id")), this.getAttribute("data-created"), this);
    };
  }
  function revokeInvite(chatId, inviteId, createdAt, button, ok) {
    if (!ok) { askConfirm("Отозвать ссылку? По ней больше нельзя будет вступить в группу.", "Отозвать", function () { revokeInvite(chatId, inviteId, createdAt, button, true); }); return; }
    var serial = modalSerial;
    button.disabled = true;
    request("revokeInvite", { chatId: chatId, inviteId: inviteId }).then(function () {
      setLink(chatId, createdAt, null);
      if (serial === modalSerial) loadInvites(chatId);
    }).catch(function (e) {
      if (serial !== modalSerial) return;
      button.disabled = false;
      if (showInvitePermissionError(e)) return;
      // возможно, ссылку уже отозвал другой участник — перечитываем список и оставляем причину на экране
      request("listInvites", { chatId: chatId }).then(function (result) {
        if (serial === modalSerial) renderInvites(chatId, result.invites || []);
      }).catch(function () {});
      text(el("inviteListError"), inviteErrorText(e));
    });
  }
  function selectHtml(id, choices) {
    var html = '<div class="select-wrap"><select id="' + id + '">', i;
    for (i = 0; i < choices.length; i++) html += '<option value="' + choices[i][0] + '">' + choices[i][1] + '</option>';
    return html + '</select></div>';
  }
  function createInviteModal(chatId) {
    openModal('<h3>Новая ссылка</h3><label for="inviteExpiry">Срок действия</label>' + selectHtml("inviteExpiry", EXPIRY_CHOICES) +
      '<label for="inviteUses">Сколько раз можно вступить</label>' + selectHtml("inviteUses", USES_CHOICES) +
      '<button id="createInviteSubmit" class="primary-button full" type="button">Создать ссылку</button>' +
      '<div id="createInviteError" class="error-text" aria-live="polite"></div>' +
      '<button id="createInviteBack" class="notify-btn notify-on system-info-close" type="button">Назад</button>');
    modalView = "invite-create"; invitesChatId = chatId;
    el("createInviteBack").onclick = function () { invitesModal(chatId); };
    el("createInviteSubmit").onclick = function () {
      var button = el("createInviteSubmit"), serial = modalSerial;
      var hours = el("inviteExpiry").value, uses = el("inviteUses").value;
      button.disabled = true; text(el("createInviteError"), "");
      request("createInvite", { chatId: chatId, expiresInHours: hours ? Number(hours) : null, maxUses: uses ? Number(uses) : null }).then(function (result) {
        setLink(chatId, result.createdAt, result.url); // даже если окно уже закрыли: повторно сервер ссылку не отдаст
        if (serial === modalSerial) createdInviteModal(chatId, result);
      }).catch(function (e) {
        if (serial !== modalSerial) return;
        if (showInvitePermissionError(e)) return;
        button.disabled = false; text(el("createInviteError"), inviteErrorText(e));
      });
    };
  }
  function createdInviteModal(chatId, invite) {
    openModal('<h3>Ссылка готова</h3>' + linkBlock("New") + '<div class="invite-card">' + fact("Создана", formatDate(invite.createdAt)) + limitFacts(invite) + '</div>' +
      '<button id="createdDone" class="notify-btn notify-on system-info-close" type="button">' + (currentChat && currentChat.id === chatId && !canListInvites(currentChat) ? 'Готово' : 'К списку ссылок') + '</button>');
    modalView = "invite-created"; invitesChatId = chatId;
    bindLink("New", invite.url);
    el("createdDone").onclick = function () { invitesModal(chatId); };
  }

  /* ---------- Telegram и библиотека стикеров ---------- */
  function readTelegramLink() {
    var match = /^#telegram_link=([A-Za-z0-9_-]{43})$/.exec(window.location.hash);
    if (match) {
      try {
        window.sessionStorage.setItem("avorerxml-telegram-link", match[1]);
        window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      } catch (error) {}
      return match[1];
    }
    try { return window.sessionStorage.getItem("avorerxml-telegram-link") || ""; }
    catch (error) { return ""; }
  }
  function clearTelegramLink() {
    pendingTelegram = "";
    try { window.sessionStorage.removeItem("avorerxml-telegram-link"); } catch (error) {}
  }
  function loadStickerCapability() {
    var session = token;
    request("telegramStickerStatus").then(function () {
      if (token !== session) return;
      stickersAvailable = true;
      if (window.AvorerEmoji) { try { window.AvorerEmoji.setStickers(stickerApi); } catch (e) {} }
    }).catch(function () {});
  }
  function telegramAnchor(url, label, id) {
    if (typeof url !== "string" || !/^https:\/\/t\.me\/[A-Za-z0-9_]{5,32}(?:\?start=axml_[A-Za-z0-9_-]{43})?$/.test(url)) return "";
    return '<a id="' + id + '" class="notify-btn notify-on sticker-link" href="' + escapeHtml(url) +
      '" target="_blank" rel="noopener noreferrer">' + icon("link") + '<span>' + label + '</span></a>';
  }
  function telegramAuthorizeModal() {
    openModal('<h3>Привязать Telegram</h3><p>Разрешить импорт стикеров в аккаунт <strong>' + escapeHtml(myLogin) +
      '</strong>?</p><div id="telegramLinkAction">' + actionButton("telegramAuthorize", "notify-btn notify-on", "link", "Разрешить импорт") + '</div>' +
      '<p id="telegramStatus" class="error-text" aria-live="polite"></p><button id="telegramCancel" class="plain-button" type="button">Закрыть</button>');
    var serial = modalSerial;
    el("telegramCancel").onclick = function () { clearTelegramLink(); closeModal(); };
    el("telegramAuthorize").onclick = function () {
      var button = this;
      button.disabled = true;
      request("telegramStickerAuthorize", { linkToken: pendingTelegram }).then(function (result) {
        if (serial !== modalSerial) return;
        clearTelegramLink();
        el("telegramLinkAction").innerHTML = telegramAnchor(result.confirmUrl, "Подтвердить в Telegram", "telegramConfirmUrl");
        el("telegramStatus").className = "muted";
        text(el("telegramStatus"), "Откройте Telegram и нажмите «Запустить». Ссылка действует 5 минут.");
      }).catch(function (error) {
        if (serial !== modalSerial) return;
        button.disabled = false;
        text(el("telegramStatus"), error.message);
      });
    };
  }
  // «Добавить стикерпак»: привязка и отвязка Telegram и краткая инструкция; back — куда вернуться по «Назад»
  function telegramSettingsModal(back) {
    if (window.AvorerEmoji) { try { window.AvorerEmoji.refreshStickers(); } catch (e) {} } // после импорта панель перечитает наборы
    openModal('<h3>Добавить стикерпак</h3><div class="invite-card account-card">' + fact("Статус", "загрузка…") + '</div>' +
      '<div id="telegramSteps"></div><div id="telegramLinkAction"></div><div id="telegramStatus" class="error-text" aria-live="polite"></div>' +
      '<button id="telegramBack" class="outline-button" type="button">' + (back ? "Назад" : "Закрыть") + '</button>');
    var serial = modalSerial;
    function failure(error) { if (serial === modalSerial) text(el("telegramStatus"), error.message || "Не удалось выполнить действие."); }
    function steps(list) {
      var html = '<ol class="sticker-steps">', i;
      for (i = 0; i < list.length; i++) html += "<li>" + list[i] + "</li>";
      return html + "</ol>";
    }
    function paint(result) {
      if (serial !== modalSerial) return;
      var card = el("modalContent").getElementsByClassName("invite-card")[0], bot = !!telegramAnchor(result.botUrl, "x", "x");
      card.innerHTML = fact("Статус", result.linked ? "подключён" : bot ? "не подключён" : "бот недоступен", result.linked ? "st-ok" : "st-bad");
      el("telegramSteps").innerHTML = !bot ? '<div class="account-hint">Бот импорта пока недоступен на сервере.</div>' : result.linked ?
        steps(["Нажмите «Открыть бота».", "Отправьте боту стикер из нужного пака.", "Выберите «Весь набор»: пак появится во вкладке «Стикеры»."]) :
        steps(["Нажмите «Открыть бота» и «Запустить».", "В боте нажмите «Войти в AXML».", "Подтвердите привязку здесь и в боте."]);
      el("telegramLinkAction").innerHTML = telegramAnchor(result.botUrl, "Открыть бота", "telegramBotUrl") +
        (result.linked ? actionButton("telegramRevoke", "notify-btn notify-off", "leave", "Отвязать Telegram") : "");
      if (el("telegramRevoke")) el("telegramRevoke").onclick = function () {
        var button = this;
        button.disabled = true; text(el("telegramStatus"), "");
        request("telegramStickerRevoke").then(paint).catch(function (error) { button.disabled = false; failure(error); });
      };
    }
    el("telegramBack").onclick = function () { if (back) back(); else closeModal(); };
    request("telegramStickerStatus").then(paint).catch(function (error) {
      if (serial !== modalSerial) return;
      el("modalContent").getElementsByClassName("invite-card")[0].innerHTML = fact("Статус", "не удалось загрузить");
      failure(error);
    });
  }
  // отправка стикера из панели «Стикеры / Эмодзи»: панель остаётся открытой, как в Telegram
  var stickerSending = false;
  function sendSticker(id) {
    if (stickerSending || !currentChat || !canSendToChat(currentChat)) return;
    var chatId = currentChat.id, payload = { chatId: chatId, stickerId: id }, quoted = replyTo;
    if (quoted && quoted.chatId === chatId) payload.replyTo = quoted.id;
    stickerSending = true;
    request("send", payload).then(function (result) {
      stickerSending = false;
      if (currentChat && currentChat.id === chatId) {
        if (replyTo === quoted) clearReply();
        addMessages([result.message]); scrollBottom(); scheduleRead();
      }
      previewSent(chatId, result.message); refreshLists();
    }).catch(function (error) { stickerSending = false; showError(error); });
  }
  var stickerApi = {
    library: function (params) { return request("stickerLibrary", params); },
    html: function (item, live) { return window.AvorerStickers.html(item, escapeHtml, live ? "live" : true); },
    send: sendSticker,
    recent: function () { return request("stickerRecent"); },
    manageOpen: function () { stickerManageModal(); },
    importOpen: function () { telegramSettingsModal(null); }
  };

  /* ---------- открытие чата из Push-уведомления ---------- */
  // id чата на сервере — число; из адреса приходит строка, поэтому цифры приводим обратно к числу
  function normalizeChatId(value) {
    if (typeof value === "number" && isFinite(value)) return value;
    if (typeof value === "string" && /^\d{1,15}$/.test(value)) return Number(value);
    return null;
  }
  function readChatParam() {
    var parts = window.location.search.replace(/^\?/, "").split("&"), i, pair;
    for (i = 0; i < parts.length; i++) {
      pair = parts[i].split("=");
      if (pair[0] === "chat") {
        try { return normalizeChatId(decodeURIComponent(pair.slice(1).join("="))); } catch (e) { return null; }
      }
    }
    return null;
  }
  function forgetChatParam() {
    var parts = window.location.search.replace(/^\?/, "").split("&"), keep = [], i;
    for (i = 0; i < parts.length; i++) if (parts[i] && parts[i].split("=")[0] !== "chat") keep.push(parts[i]);
    try { window.history.replaceState(window.history.state, "", window.location.pathname + (keep.length ? "?" + keep.join("&") : "") + window.location.hash); } catch (e) {}
  }
  // Доступ к чату проверяет сервер: чужой или удалённый чат просто не откроется
  function openPendingChat() {
    if (pendingChat === null || !token) return;
    var id = pendingChat, used = token;
    pendingChat = null; forgetChatParam();
    request("open", { chatId: id }).then(function (result) {
      if (token !== used) return;
      closeModal(); openChatResult(result);
    }).catch(function (e) {
      if (token !== used) return;
      if (e && e.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
      refreshLists(); flash("Этот чат больше недоступен");
    });
  }
  function onPushChat(chatId) {
    var id = normalizeChatId(chatId);
    if (id === null) return;
    pendingChat = id;
    // не вошли или нет связи: чат откроется после входа / переподключения (см. afterLogin)
    if (token && socket && socket.readyState === 1 && el("messenger").className.indexOf("hidden") < 0) openPendingChat();
  }
  if (window.chrome && window.chrome.webview && window.chrome.webview.addEventListener) {
    try {
      window.chrome.webview.addEventListener("message", function (event) {
        var data = event && event.data;
        if (data && data.type === "avorerxml-open-chat") onPushChat(data.chatId);
      });
    } catch (e) {}
  }

  if ("serviceWorker" in window.navigator) {
    try {
      window.navigator.serviceWorker.addEventListener("message", function (event) {
        var data = event && event.data;
        if (data && data.type === "avorerxml-open-chat") onPushChat(data.chatId);
        // сервис-воркер спрашивает, открыт ли этот чат прямо сейчас: тогда системное уведомление не показывается
        if (data && data.type === "avorerxml-viewing" && event.ports && event.ports[0]) {
          try { event.ports[0].postMessage({ viewing: !!(currentChat && String(currentChat.id) === String(data.chatId) && !document.hidden) }); } catch (e1) {}
        }
      });
    } catch (e) {}
  }

  /* ---------- ссылки-приглашения: вступление ---------- */
  function readInviteParam() {
    var parts = window.location.search.replace(/^\?/, "").split("&"), i, pair;
    for (i = 0; i < parts.length; i++) {
      pair = parts[i].split("=");
      if (pair[0] === "invite") {
        try { return decodeURIComponent(pair.slice(1).join("=")); } catch (e) { return pair.slice(1).join("="); }
      }
    }
    return null;
  }
  // убирает из адреса только invite; window.history, потому что history здесь — сообщения чата
  function forgetInvite() {
    pendingInvite = null;
    hide(el("inviteNotice"));
    var parts = window.location.search.replace(/^\?/, "").split("&"), keep = [], i;
    for (i = 0; i < parts.length; i++) if (parts[i] && parts[i].split("=")[0] !== "invite") keep.push(parts[i]);
    try { window.history.replaceState(window.history.state, "", window.location.pathname + (keep.length ? "?" + keep.join("&") : "") + window.location.hash); } catch (e) {}
  }
  function joinWindow(html) { openModal(html); modalView = "join"; }
  function processInvite() {
    if (pendingInvite === null || !token || joining) return;
    var invite = pendingInvite, used = token;
    joinWindow('<h3>Приглашение в группу</h3><p>Проверяем приглашение…</p>');
    var serial = modalSerial;
    request("checkInvite", { token: invite }).then(function (info) {
      if (serial !== modalSerial || token !== used) return;
      if (info.alreadyMember) showMemberState(info.chat);
      else showInviteInfo(invite, info);
    }).catch(function (e) {
      if (serial !== modalSerial || token !== used) return;
      inviteFailed(e);
    });
  }
  function groupProfile(chat, subtitle) {
    // аватарку группы отдаёт сервер по действующей ссылке-приглашению (путь с ?invite=…), поэтому она видна ещё до вступления
    var initial = escapeHtml(String(chat.name || "X").charAt(0).toUpperCase());
    return '<div class="profile"><div id="joinAvatar" class="avatar profile-avatar group profile-group-avatar" data-chat="' + Number(chat.id) + '">' +
      (groupAvatarMarkup(chat.id, chat.avatarUrl) || initial) + '</div><h3>' +
      escapeHtml(chat.name) + '</h3><div class="profile-type">' + escapeHtml(subtitle) + '</div></div>';
  }
  function showInviteInfo(invite, info) {
    joinWindow(groupProfile(info.chat, "Приглашение в группу") + '<div class="invite-card">' + fact("Участников", info.membersCount) +
      fact("Действует до", info.expiresAt === null ? "без срока" : formatDate(info.expiresAt)) +
      fact("Лимит вступлений", info.maxUses === null ? "без лимита" : info.maxUses) +
      fact("Уже использовано", info.usesCount) +
      (info.remainingUses === null ? "" : fact("Осталось", info.remainingUses)) + '</div>' +
      '<button id="joinSubmit" class="primary-button full" type="button">Вступить в группу</button>' +
      '<button id="joinCancel" class="plain-button" type="button">Не сейчас</button>');
    el("joinSubmit").onclick = function () { joinInvite(invite, info.chat); };
    el("joinCancel").onclick = userCloseModal;
  }
  function joinInvite(invite, chat) {
    if (joining) return;
    var serial = modalSerial, used = token;
    joining = true; el("joinSubmit").disabled = true;
    request("joinByInvite", { token: invite }).then(function (result) {
      if (token !== used) return;
      joining = false; forgetInvite(); refreshLists();
      if (serial !== modalSerial) return; // окно закрыли, пока шёл запрос: чат уже в списке
      closeModal(); openGroup(result.chat.id, result.chat.name);
    }).catch(function (e) {
      if (token !== used) return;
      joining = false; refreshLists();
      if (serial !== modalSerial) return;
      if (e.code === "already_member") showMemberState(chat);
      else inviteFailed(e);
    });
  }
  function showMemberState(chat) {
    forgetInvite();
    joinWindow(groupProfile(chat, "Вы уже состоите в этой группе") +
      '<button id="openInvitedGroup" class="primary-button full" type="button">Открыть группу</button>');
    el("openInvitedGroup").onclick = function () { closeModal(); openGroup(chat.id, chat.name); };
  }
  function inviteFailed(e) {
    if (e.code === "auth") { signOut("Войдите, чтобы воспользоваться приглашением."); return; }
    // окончательный отказ: ссылку из адреса убираем; временный сбой: токен сохраняем и даём повторить
    var final = INVITE_ERRORS.hasOwnProperty(e.code);
    if (final) forgetInvite();
    joinWindow('<h3>' + (final ? 'Приглашение не работает' : 'Не удалось обработать приглашение') + '</h3><p>' + escapeHtml(inviteErrorText(e)) + '</p>' +
      (final ? '<button id="joinClose" class="primary-button full" type="button">Закрыть</button>'
             : '<button id="joinRetry" class="primary-button full" type="button">Повторить</button><button id="joinClose" class="plain-button" type="button">Отмена</button>'));
    el("joinClose").onclick = userCloseModal;
    if (!final) el("joinRetry").onclick = processInvite;
  }

  /* ---------- персональная ссылка профиля ---------- */
  var PROFILE_INVITE_TEXT = "Привет! Я пользуюсь AXML — быстрым и лёгким мессенджером с хорошей оптимизацией, который можно использовать без VPN. Присоединяйся: зарегистрируйся и переходи по моей ссылке, чтобы начать личную переписку со мной!";
  function readProfileParam() {
    var parts = window.location.search.replace(/^\?/, "").split("&"), i, pair;
    for (i = 0; i < parts.length; i++) {
      pair = parts[i].split("=");
      if (pair[0] === "profile") {
        try { return decodeURIComponent(pair.slice(1).join("=")); } catch (e) { return pair.slice(1).join("="); }
      }
    }
    return null;
  }
  function forgetProfileParam() {
    pendingProfile = null;
    if (pendingInvite === null) hide(el("inviteNotice"));
    var parts = window.location.search.replace(/^\?/, "").split("&"), keep = [], i;
    for (i = 0; i < parts.length; i++) if (parts[i] && parts[i].split("=")[0] !== "profile") keep.push(parts[i]);
    try { window.history.replaceState(window.history.state, "", window.location.pathname + (keep.length ? "?" + keep.join("&") : "") + window.location.hash); } catch (e) {}
  }
  function profileErrorText(e) {
    if (e && e.code === "profile_invalid") return "Ссылка профиля недействительна или больше не существует.";
    if (e && e.code === "auth") return "Войдите в аккаунт, чтобы открыть личный чат.";
    if (e && e.message === "Нельзя открыть диалог с самим собой.") return "Это ваша собственная ссылка профиля. Нельзя открыть чат с самим собой.";
    if (unsupported(e)) return "Сервер пока не поддерживает персональные ссылки профиля.";
    return e && e.message ? e.message : "Не удалось обработать ссылку профиля.";
  }
  function showProfileNotice(login) {
    text(el("inviteNotice"), "Вас приглашают в личный чат с " + login + ". Войдите или зарегистрируйтесь, чтобы начать переписку.");
    show(el("inviteNotice"));
  }
  function checkProfileLink() {
    if (pendingProfile === null || profileChecked || token || !socket || socket.readyState !== 1) return;
    profileChecked = true;
    request("checkProfile", { token: pendingProfile }).then(function (result) {
      if (pendingProfile === null) return;
      profileLogin = result.profile && result.profile.login ? result.profile.login : "пользователем";
      showProfileNotice(profileLogin);
    }).catch(function (e) {
      if (pendingProfile === null) return;
      // обрыв связи или тайм-аут: ссылку не стираем, проверка повторится после переподключения
      if (!e.code && !unsupported(e)) { profileChecked = false; return; }
      forgetProfileParam();
      text(el("loginError"), profileErrorText(e));
    });
  }
  function processProfileLink() {
    if (pendingProfile === null || !token) return;
    var used = pendingProfile, serial = modalSerial;
    request("openProfile", { token: used }).then(function (result) {
      if (pendingProfile !== used) return;
      forgetProfileParam();
      var opened = false;
      try {
        if (result.chat) { openChatResult(result); opened = true; }
        else if (result.id || result.chatId) {
          openChatResult({ chat: { id: result.chatId || result.id, type: "dm", name: result.name || profileLogin || "Чат" }, messages: result.messages || [], more: result.more });
          opened = true;
        }
      } catch (err) { opened = false; }
      if (opened) { if (pendingInvite !== null) processInvite(); }
      else { refreshLists(); showError(new Error("Ссылка обработана, но не удалось открыть чат. Откройте его из списка.")); }
    }).catch(function (e) {
      if (pendingProfile !== used) return;
      forgetProfileParam();
      var msg = profileErrorText(e);
      if (e && e.code === "profile_invalid") showError(new Error(msg));
      else showError(new Error(msg));
    });
  }
  function loadProfileLink() {
    var button = el("profileLinkOpen");
    if (button) button.disabled = true;
    request("profileLink", {}).then(function (result) {
      profileUrl = result.url || "";
      if (!profileUrl) throw new Error("Сервер не вернул ссылку профиля.");
      renderProfileLink(profileUrl);
    }).catch(function (e) {
      if (el("profileLinkOpen")) el("profileLinkOpen").disabled = false;
      if (el("accountNote")) text(el("accountNote"), profileErrorText(e));
    });
  }
  function renderProfileLink(url) {
    var area = el("profileLinkArea");
    if (!area) return;
    area.innerHTML = '<div class="profile-link-panel"><label for="profileLinkValue">Ваша постоянная ссылка</label>' +
      '<input id="profileLinkValue" class="link-input" type="text" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false">' +
      '<button id="profileCopyButton" class="primary-button full" type="button">Копировать ссылку</button>' +
      '<button id="profileShareButton" class="outline-button" type="button">Поделиться профилем</button>' +
      '<div id="profileCopyStatus" class="copy-status" aria-live="polite"></div></div>';
    el("profileLinkValue").value = url;
    el("profileCopyButton").onclick = function () { copyText(el("profileLinkValue"), url, el("profileCopyStatus")); };
    el("profileShareButton").onclick = shareProfile;
    var openButton = el("profileLinkOpen"); if (openButton) openButton.disabled = false;
  }
  function profileInvitation() { return PROFILE_INVITE_TEXT + "\n" + profileUrl; }
  function copyProfileInvitation() {
    var value = profileInvitation(), area = el("profileLinkArea"), field, copied = false;
    if (window.navigator.clipboard && window.navigator.clipboard.writeText) {
      try {
        window.navigator.clipboard.writeText(value).then(function () { if (el("profileCopyStatus")) text(el("profileCopyStatus"), "Ссылка и приглашение скопированы"); }, function () { manualProfileCopy(value); });
        return;
      } catch (clipboardError) {}
    }
    if (area) {
      field = document.createElement("textarea"); field.value = value;
      field.style.position = "absolute"; field.style.left = "-9999px"; area.appendChild(field);
      field.focus(); field.select();
      try { copied = document.execCommand("copy"); } catch (e) {}
      area.removeChild(field);
    }
    if (copied) { if (el("profileCopyStatus")) text(el("profileCopyStatus"), "Ссылка и приглашение скопированы"); }
    else manualProfileCopy(value);
  }
  function manualProfileCopy(value) {
    var area = el("profileLinkArea"), field;
    if (!area) return;
    field = el("profileInviteManual");
    if (field && field.parentNode) field.parentNode.removeChild(field);
    field = document.createElement("textarea"); field.id = "profileInviteManual"; field.value = value;
    field.setAttribute("aria-label", "Текст приглашения для копирования");
    field.style.width = "100%"; field.style.minHeight = "110px"; field.style.marginTop = "8px";
    area.appendChild(field); field.focus(); field.select();
    if (el("profileCopyStatus")) text(el("profileCopyStatus"), "Автокопирование недоступно. Выделите текст и скопируйте вручную.");
  }
  function shareProfile() {
    var shareData = { title: "AXML", text: PROFILE_INVITE_TEXT, url: profileUrl };
    if (window.navigator.share) {
      try {
        window.navigator.share(shareData).then(function () {}, function (e) {
          if (!e || e.name !== "AbortError") copyProfileInvitation();
        });
      } catch (e) { copyProfileInvitation(); }
    } else copyProfileInvitation();
  }

  /* ---------- темы и аккаунт ---------- */
  var THEME_NAMES = [["light", "Белый снег"], ["dark", "Ночная синь"], ["green", "Зелёная матрица"], ["amber", "Янтарный закат"], ["white", "Серебряный иней"], ["synth", "Фиолетовый неон"], ["newyear", "Новый 2К27"]];
  function currentTheme() {
    var c = document.body.className;
    return c === "" ? "light" : c === "dark" ? "dark" : c.replace(/^dark theme-/, "");
  }
  function themeLabel(name) {
    var i;
    for (i = 0; i < THEME_NAMES.length; i++) if (THEME_NAMES[i][0] === name) return THEME_NAMES[i][1];
    return name;
  }
  function themeToggleHtml(open) {
    var name = currentTheme();
    return '<span class="swatch swatch-' + name + '"></span>Тема: ' + escapeHtml(themeLabel(name)) + '<span class="dd-arrow">' + (open ? "▴" : "▾") + '</span>';
  }
  // тема выбирается из выпадающего списка: по умолчанию свёрнут, чтобы окно не состояло из одних тем
  function themesHtml() {
    var html = '<button id="themeToggle" class="menu-item theme-toggle" type="button" aria-expanded="false">' + themeToggleHtml(false) + '</button><div id="themeList" class="theme-list hidden">', i;
    for (i = 0; i < THEME_NAMES.length; i++) {
      html += '<button class="menu-item theme-option" type="button" data-theme="' + THEME_NAMES[i][0] + '" aria-pressed="false"><span class="swatch swatch-' + THEME_NAMES[i][0] + '"></span>' + THEME_NAMES[i][1] + '<span class="check">✓</span></button>';
    }
    return html + '</div>';
  }
  function setThemesOpen(open) {
    var toggle = el("themeToggle");
    if (open) show(el("themeList")); else hide(el("themeList"));
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    toggle.innerHTML = themeToggleHtml(open);
  }
  function bindThemes() {
    var options = el("modalContent").getElementsByClassName("theme-option"), i;
    for (i = 0; i < options.length; i++) options[i].onclick = function () { chooseTheme.call(this); setThemesOpen(false); };
    el("themeToggle").onclick = function () { setThemesOpen(el("themeList").className.indexOf("hidden") >= 0); };
    applyTheme(currentTheme());
  }
  /* ---------- управление стикерами ---------- */
  function stickerCount(n) {
    var m10 = n % 10, m100 = n % 100;
    return n + (m10 === 1 && m100 !== 11 ? " стикер" : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? " стикера" : " стикеров");
  }
  var CHEVRON_UP = '<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg>';
  var CHEVRON_DOWN = '<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';
  function refreshStickerPanel() { if (window.AvorerEmoji) { try { window.AvorerEmoji.refreshStickers(); } catch (e) {} } }
  // список установленных паков: название, примеры, «Открыть» и стрелки порядка (он же порядок в панели стикеров)
  function stickerManageModal() {
    openModal('<h3>Управление стикерами</h3><div id="smBody" class="sm-scroll"><p class="muted">Загрузка…</p></div><div id="smMsg" class="error-text" aria-live="polite"></div>' +
      '<button id="smBack" class="outline-button" type="button">Назад</button>');
    fitModal(true);
    var serial = modalSerial, busy = false, items = [];
    function paint() {
      var html = "", i, j, set;
      if (!items.length) {
        html = '<div class="account-hint">Стикерпаков пока нет. Добавьте их через Telegram-бота.</div><div class="sm-empty">' +
          actionButton("smAdd", "notify-btn notify-on", "sticker", "Добавить стикерпак") + '</div>';
      } else {
        html = '<div class="account-hint sm-hint">Порядок паков здесь совпадает с порядком в панели стикеров. Стрелками можно сдвинуть пак выше или ниже.</div>';
        for (i = 0; i < items.length; i++) {
          set = items[i];
          html += '<div class="sm-pack"><div class="sm-head"><span class="sm-title">' + escapeHtml(set.title) + '</span><span class="sm-count">' + stickerCount(set.count) + '</span></div>' +
            '<div class="sm-body"><div class="sm-examples">';
          for (j = 0; j < set.examples.length; j++) html += '<span class="sm-ex">' + window.AvorerStickers.html(set.examples[j], escapeHtml, true) + '</span>';
          html += '</div><div class="sm-side"><button class="sm-open" type="button" data-open="' + i + '">Открыть</button><div class="sm-move">' +
            '<button class="sm-arrow" type="button" data-move="up" data-i="' + i + '" aria-label="Выше"' + (i === 0 ? " disabled" : "") + '>' + CHEVRON_UP + '</button>' +
            '<button class="sm-arrow" type="button" data-move="down" data-i="' + i + '" aria-label="Ниже"' + (i === items.length - 1 ? " disabled" : "") + '>' + CHEVRON_DOWN + '</button>' +
            '</div></div></div></div>';
        }
      }
      el("smBody").innerHTML = html;
      if (el("smAdd")) el("smAdd").onclick = function () { telegramSettingsModal(stickerManageModal); };
    }
    el("smBack").onclick = function () { chatSettingsModal(); };
    el("smBody").onclick = function (event) {
      var n = event.target || event.srcElement, open, dir;
      while (n && n !== el("smBody") && !(n.getAttribute && (n.getAttribute("data-open") || n.getAttribute("data-move")))) n = n.parentNode;
      if (!n || n === el("smBody") || busy) return;
      open = n.getAttribute("data-open"); dir = n.getAttribute("data-move");
      if (open !== null) { stickerPackModal(items[Number(open)]); return; }
      if (n.disabled) return;
      busy = true; text(el("smMsg"), "");
      request("stickerSetMove", { setId: items[Number(n.getAttribute("data-i"))].id, direction: dir }).then(function (result) {
        busy = false;
        if (serial !== modalSerial) return;
        items = result.items; paint(); refreshStickerPanel();
      }).catch(function (error) { busy = false; if (serial === modalSerial) text(el("smMsg"), error.message || "Не удалось изменить порядок."); });
    };
    request("stickerSets").then(function (result) {
      if (serial !== modalSerial) return;
      items = result.items; paint();
    }).catch(function (error) {
      if (serial !== modalSerial) return;
      el("smBody").innerHTML = "";
      text(el("smMsg"), error.message || "Не удалось загрузить стикеры.");
    });
  }
  // один пак: все стикеры и «Удалить пак» (с подтверждением вторым нажатием)
  function stickerPackModal(set) {
    openModal('<h3>' + escapeHtml(set.title) + '</h3><div class="account-hint sm-sub">' + stickerCount(set.count) + '</div><div id="spGrid" class="sp-tiles sm-grid sm-scroll"></div>' +
      '<div id="spMsg" class="error-text" aria-live="polite"></div><div id="spAction">' + actionButton("spDelete", "notify-btn notify-off", "trash", "Удалить пак") + '</div>' +
      '<button id="spBack" class="outline-button" type="button">Назад</button>');
    fitModal(true);
    var serial = modalSerial, armed = false, timer = null, busy = false;
    function load(after) {
      request("stickerLibrary", { setId: set.id, after: after }).then(function (result) {
        if (serial !== modalSerial) return;
        var html = "", i;
        for (i = 0; i < result.items.length; i++) html += '<span class="sp-tile sm-tile">' + window.AvorerStickers.html(result.items[i], escapeHtml, "live") + '</span>';
        el("spGrid").insertAdjacentHTML("beforeend", html);
        if (result.next !== null) load(result.next);
      }).catch(function (error) { if (serial === modalSerial) text(el("spMsg"), error.message || "Не удалось загрузить стикеры."); });
    }
    load(0);
    el("spBack").onclick = function () { window.clearTimeout(timer); stickerManageModal(); };
    el("spDelete").onclick = function () {
      var label = this.getElementsByTagName("span")[0];
      if (busy) return;
      if (!armed) {
        armed = true; label.textContent = "Нажмите ещё раз для удаления";
        timer = window.setTimeout(function () { armed = false; if (serial === modalSerial) label.textContent = "Удалить пак"; }, 4000);
        return;
      }
      window.clearTimeout(timer); busy = true; text(el("spMsg"), "");
      request("stickerSetRemove", { setId: set.id }).then(function () {
        refreshStickerPanel();
        if (serial === modalSerial) stickerManageModal();
      }).catch(function (error) {
        busy = false; armed = false; label.textContent = "Удалить пак";
        if (serial === modalSerial) text(el("spMsg"), error.message || "Не удалось удалить пак.");
      });
    };
  }
  // набор стикера из чата: все стикеры, «Добавить стикеры» или «Удалить стикеры» (удаление подтверждается вторым нажатием).
  // Стикер без набора можно добавить в «Отдельные стикеры» или убрать оттуда
  var packOpening = false;
  function chatStickerPackModal(stickerId, format) {
    if (packOpening) return;
    packOpening = true;
    request("stickerPack", { stickerId: stickerId }).then(function (pack) {
      packOpening = false;
      var single = !pack.set;
      if (single && !pack.single) return;
      var set = pack.set, installed = single ? pack.single.installed : pack.installed, armed = false, timer = null, busy = false, serial, html = "", i;
      var noun = single ? "стикер" : "стикеры";
      if (single) {
        openModal('<h3>Отдельный стикер</h3><div class="account-hint sm-sub">Не входит ни в один набор. Добавленные по одному стикеры хранятся в «Отдельных стикерах».</div>' +
          '<div class="sm-one"><span class="sp-tile sm-tile">' + window.AvorerStickers.html({ id: stickerId, emoji: "", format: format || "png" }, escapeHtml, "live") + '</span></div>' +
          '<div id="cpMsg" class="error-text" aria-live="polite"></div><div id="cpAction"></div><button id="cpClose" class="outline-button" type="button">Закрыть</button>');
      } else {
        for (i = 0; i < pack.items.length; i++) html += '<span class="sp-tile sm-tile">' + window.AvorerStickers.html(pack.items[i], escapeHtml, "live") + '</span>';
        openModal('<h3>' + escapeHtml(set.title) + '</h3><div class="account-hint sm-sub">' + stickerCount(set.count) + '</div><div class="sp-tiles sm-grid sm-scroll">' + html + '</div>' +
          '<div id="cpMsg" class="error-text" aria-live="polite"></div><div id="cpAction"></div><button id="cpClose" class="outline-button" type="button">Закрыть</button>');
      }
      fitModal(true);
      serial = modalSerial;
      function paint() {
        el("cpAction").innerHTML = installed ? actionButton("cpDelete", "notify-btn notify-off", "trash", "Удалить " + noun) :
          actionButton("cpAdd", "notify-btn notify-accent", "plus", "Добавить " + noun);
        el(installed ? "cpDelete" : "cpAdd").onclick = act;
      }
      function act() {
        var label = this.getElementsByTagName("span")[0], request_;
        if (busy) return;
        if (installed && !armed) {
          armed = true; label.textContent = "Нажмите ещё раз для удаления";
          timer = window.setTimeout(function () { armed = false; if (serial === modalSerial) label.textContent = "Удалить " + noun; }, 4000);
          return;
        }
        window.clearTimeout(timer); busy = true; text(el("cpMsg"), "");
        request_ = single ? request(installed ? "stickerSingleRemove" : "stickerSingleAdd", { stickerId: stickerId }) :
          request(installed ? "stickerSetRemove" : "stickerSetAdd", { setId: set.id });
        request_.then(function () {
          refreshStickerPanel();
          if (serial === modalSerial) closeModal();
          if (single) flash(installed ? "Стикер удалён из «Отдельных стикеров»" : "Стикер добавлен в «Отдельные стикеры»", 3500);
          else flash((installed ? "Набор «" + set.title + "» удалён" : "Набор «" + set.title + "» добавлен") + ". Он " + (installed ? "убран из" : "появился в") + " панели стикеров", 3500);
        }).catch(function (error) {
          busy = false; armed = false;
          if (serial === modalSerial) { text(el("cpMsg"), error.message || "Не удалось выполнить действие."); paint(); }
        });
      }
      paint();
      el("cpClose").onclick = function () { window.clearTimeout(timer); closeModal(); };
    }).catch(function () { packOpening = false; });
  }
  /* ---------- уведомления (Web Push) ---------- */
  var PUSH_UNSUPPORTED = {
    "insecure": "Уведомления работают только на защищённом соединении (https).",
    "ios-install": "На iPhone и iPad уведомления доступны только в приложении с экрана «Домой». Откройте сайт в Safari, нажмите «Поделиться» → «На экран «Домой»», затем запустите AXML с главного экрана и включите уведомления здесь.",
    "ios-old": "Для уведомлений нужна iOS / iPadOS 16.4 или новее.",
    "no-sw": "Этот браузер не поддерживает уведомления. Мессенджер работает как обычно.",
    "no-push": "Этот браузер не поддерживает уведомления. Мессенджер работает как обычно."
  };
  var PUSH_STATUS_CLASS = { on: "st-ok", off: "st-bad", denied: "st-bad", conflict: "st-bad", "server-off": "st-bad", unsupported: "st-bad" };
  var PUSH_STATUS = { on: "включены", off: "выключены", denied: "заблокированы в браузере", conflict: "привязаны к другому аккаунту", "server-off": "недоступны на сервере", unsupported: "не поддерживаются" };
  // «Приложение»: темы, стикеры и уведомления; сами настройки уведомлений — в окне из js/notify.js
  // окно «Настройки» на всех платформах: только кнопки; «Продвинутые настройки» и «Версия и обновления» есть там, где поддерживаются
  // на телефоне (веб и APK) окна настроек — в стиле «Уведомления и звуки»: карточки со строками, значками и стрелками
  function phoneStyle() { return !!(window.AvorerNotify && window.AvorerNotify.ui && window.AvorerNotify.ui.isPhone()); }
  function phoneModal(html) { openModal(html); fitModal(true, "ns-host"); }
  function micStatusText(state) {
    return state === "granted" ? "Доступ разрешён" : state === "denied" ? "Доступ запрещён: разрешите его в настройках браузера или телефона" : "Нажмите, чтобы разрешить доступ";
  }
  function phoneSettings(message, isError) {
    var ui = window.AvorerNotify.ui, upd = window.AvorerUpdate, dev = window.AvorerDeviceMemory, voice = window.AvorerVoice, h;
    var hasAdv = !!((upd && upd.openAdvanced) || dev), hasMic = !!(voice && voice.supported && voice.supported() && voice.micState);
    function r(id, iconName, name, sub, cls) { return ui.row({ id: id, link: true, chevron: true, iconName: iconName, iconClass: cls, name: name, sub: sub }); }
    h = ui.head("Настройки", false) + '<div class="ns-scroll sm-scroll">' +
      '<div class="ns-card">' + r("nsChats", "chat", "Настройки чатов", "Темы и стикеры", "c-blue") + r("nsNotify", "bell", "Уведомления и звуки", "Сообщения, звук, голос", "c-green") + '</div>' +
      (hasMic ? ui.section("Голос") + '<div class="ns-card">' + r("nsMic", "mic", "Микрофон", "Проверяем…", "c-purple") + '</div>' : '') +
      ((hasAdv || upd) ? ui.section("Устройство") + '<div class="ns-card">' +
        (hasAdv ? r("nsAdv", "sliders", "Продвинутые настройки", dev ? "Память устройства" : "Папка сохранения, память", "c-blue") : '') +
        (upd ? r("nsUpd", "refresh", "Версия и обновления", upd.hasNew() ? "Доступно обновление" : "", "c-green") : '') + '</div>' : '') +
      '<div id="notifyMsg" class="' + (isError ? 'error-text' : 'ok-text') + ' ns-msg" aria-live="polite"></div></div>';
    phoneModal(ui.wrap(h));
    el("nsChats").onclick = function () { chatSettingsModal(); };
    el("nsNotify").onclick = function () { if (window.AvorerNotify) window.AvorerNotify.open(function () { appModal(); }); };
    if (hasAdv) el("nsAdv").onclick = function () { if (dev) dev.open(function () { appModal(); }); else upd.openAdvanced(function () { appModal(); }); };
    if (upd) {
      if (upd.hasNew()) el("nsUpd").insertAdjacentHTML("beforeend", '<i class="upd-dot" aria-label="Есть обновление"></i>');
      el("nsUpd").onclick = function () { upd.open(function () { appModal(); }); };
    }
    if (hasMic) {
      var serial = modalSerial;
      var paintMic = function () {
        voice.micState(function (state) {
          var node = el("nsMic");
          if (serial !== modalSerial || !node) return;
          node.getElementsByClassName("ns-sub")[0].textContent = micStatusText(state) + (state !== "granted" && voice.isIOS && voice.isIOS() ? ". На iPhone Safari спрашивает при каждом заходе: «аА» → Настройки веб-сайта → Микрофон → Разрешить" : "");
        });
      };
      paintMic();
      el("nsMic").onclick = function () { voice.requestMic(function (ok) { flash(ok ? "Доступ к микрофону есть" : "Нет доступа к микрофону"); paintMic(); }); };
    }
    text(el("notifyMsg"), message || "");
  }
  function desktopSettings(message, isError) {
    var upd = window.AvorerUpdate, adv = !!(upd && upd.openAdvanced);
    if (phoneStyle()) { phoneSettings(message, isError); return; }
    openModal('<h3>Настройки</h3><div class="action-list">' +
      actionButton("chatSetOpen", "modal-action", "chat", "Настройки чатов") +
      actionButton("notifyOpen", "modal-action", "bell", "Уведомления и звуки") +
      (adv ? actionButton("advancedOpen", "modal-action", "sliders", "Продвинутые настройки") : '') +
      (upd ? actionButton("updateOpen", "modal-action upd-action", "refresh", "Версия и обновления") : '') + '</div>' +
      '<div id="notifyMsg" class="' + (isError ? 'error-text' : 'ok-text') + '" aria-live="polite"></div>');
    el("chatSetOpen").onclick = function () { chatSettingsModal(); };
    el("notifyOpen").onclick = function () { if (window.AvorerNotify) window.AvorerNotify.open(function () { appModal(); }); };
    if (adv) el("advancedOpen").onclick = function () { upd.openAdvanced(function () { appModal(); }); };
    if (upd) {
      if (upd.hasNew()) el("updateOpen").insertAdjacentHTML("beforeend", '<i class="upd-dot" aria-label="Есть обновление"></i>');
      el("updateOpen").onclick = function () { upd.open(function () { appModal(); }); };
    }
    text(el("notifyMsg"), message || "");
  }
  function chatSettingsModal() {
    if (phoneStyle()) {
      var ui = window.AvorerNotify.ui;
      phoneModal(ui.wrap(ui.head("Настройки чатов", true) + '<div class="ns-scroll sm-scroll"><div class="ns-card">' +
        (stickersAvailable ? ui.row({ id: "nsStickers", link: true, chevron: true, iconName: "sticker", iconClass: "c-purple", name: "Управление стикерами", sub: "Наборы и добавление" }) : '') +
        ui.row({ id: "nsThemes", link: true, chevron: true, iconName: "palette", iconClass: "c-blue", name: "Темы", sub: "Оформление мессенджера" }) + '</div></div>'));
      el("nsBack").onclick = function () { appModal(); };
      if (el("nsStickers")) el("nsStickers").onclick = function () { stickerManageModal(); };
      el("nsThemes").onclick = function () {
        openModal('<h3>Темы</h3>' + themesHtml() + '<button id="themesBack" class="outline-button" type="button">Назад</button>');
        bindThemes(); setThemesOpen(true);
        el("themesBack").onclick = function () { chatSettingsModal(); };
      };
      return;
    }
    openModal('<h3>Настройки чатов</h3><div class="action-list">' +
      (stickersAvailable ? actionButton("stickerManageOpen", "modal-action", "sticker", "Управление стикерами") : '') +
      actionButton("themesOpen", "modal-action", "palette", "Темы") + '</div>' +
      '<button id="chatSetBack" class="outline-button" type="button">Назад</button>');
    if (el("stickerManageOpen")) el("stickerManageOpen").onclick = function () { stickerManageModal(); };
    el("themesOpen").onclick = function () {
      openModal('<h3>Темы</h3>' + themesHtml() + '<button id="themesBack" class="outline-button" type="button">Назад</button>');
      bindThemes(); setThemesOpen(true);
      el("themesBack").onclick = function () { chatSettingsModal(); };
    };
    el("chatSetBack").onclick = function () { appModal(); };
  }
  function appModal(message, isError) { desktopSettings(message, isError); }

  var accountInfo = null; // email и его статус из whoami
  function emailFact(info) {
    if (!info) return fact("Почта", "загрузка…");
    if (!info.email) return fact("Почта", "не привязана");
    return fact("Почта", info.email) + fact("Статус", info.emailVerified ? "подтверждена" : "не подтверждена");
  }
  function ownProfile(subtitle) {
    return '<div class="profile"><div class="avatar profile-avatar"' + avatarAttr(myLogin) + '>' + escapeHtml(myLogin.charAt(0).toUpperCase()) + '</div><h3>' + escapeHtml(myLogin) + '</h3><div class="profile-type">' + subtitle + '</div></div>';
  }
  // выбор файла → обрезка (кружок показывает результат) → «Установить»; до нажатия на сервер ничего не уходит
  function avatarModal() {
    openModal(ownProfile("Фото профиля") +
      '<div class="outline-button file-button"><span>Выбрать изображение</span><input id="avatarFile" type="file" aria-label="Выбрать изображение" accept="image/jpeg,image/png,image/webp"></div>' +
      '<div id="avatarCrop"></div>' +
      '<div class="account-hint">JPEG, PNG или WebP до 5 МБ. Передвиньте и увеличьте фото, чтобы выбрать нужную часть.</div>' +
      '<button id="avatarSave" class="primary-button full" type="button" disabled>Установить</button>' +
      '<button id="avatarDelete" class="outline-button revoke-button" type="button">Удалить аватарку</button>' +
      '<div id="accountError" class="error-text" aria-live="polite"></div><div id="accountNote" class="ok-text" aria-live="polite"></div>' +
      '<button id="accountBack" class="plain-button" type="button">Назад</button>');
    var serial = modalSerial, crop = null, busy = false, pick = 0;
    var circle = el("modalContent").getElementsByClassName("profile-avatar")[0];
    avatars.refresh(el("modalContent"));
    avatars.load(myLogin, 0); // фото могли сменить с другого устройства
    function dropCrop() {
      if (crop) crop.destroy();
      crop = null;
      show(circle);
    }
    function setBusy(value) {
      busy = value;
      el("avatarSave").disabled = value || !crop;
      el("avatarDelete").disabled = el("avatarFile").disabled = value;
    }
    function status(note, error) { text(el("accountNote"), note); text(el("accountError"), error); }
    modalCleanup = dropCrop;
    el("accountBack").onclick = function () { accountModal(); };
    el("avatarFile").onchange = function () {
      var input = this, file = input.files && input.files[0], mine = ++pick;
      if (!file) return;
      dropCrop(); setBusy(false); status("Готовим изображение…", "");
      avatars.prepare(file).then(function (source) {
        if (serial !== modalSerial || mine !== pick) return;
        hide(circle); // место занимает окно обрезки
        crop = avatars.cropper(el("avatarCrop"), source);
        setBusy(false); status("Выберите область и нажмите «Установить».", "");
      }).catch(function (e) {
        if (serial !== modalSerial || mine !== pick) return;
        status("", e.message);
      });
      input.value = ""; // тот же файл можно выбрать повторно
    };
    function run(job, progress, done) {
      if (busy) return;
      setBusy(true); status(progress, "");
      job().then(function () {
        if (serial !== modalSerial) { flash(done); return; }
        dropCrop(); setBusy(false); status(done, "");
      }).catch(function (e) {
        if (e.code === "auth") { signOut(e.message); return; }
        if (serial !== modalSerial) { flash(e.message); return; }
        setBusy(false); status("", e.message);
      });
    }
    el("avatarSave").onclick = function () {
      var blob, login = myLogin;
      if (!crop || busy) return;
      try { blob = crop.blob(); } catch (e) { status("", "Не удалось обрезать изображение. Выберите другое."); return; }
      run(function () { return avatars.upload(login, blob); }, "Загружаем…", "Аватарка установлена");
    };
    el("avatarDelete").onclick = function deleteMyAvatarAsk(e, ok) {
      var login = myLogin;
      if (busy) return;
      if (!ok) { askConfirm("Удалить аватарку?", "Удалить", function () { deleteMyAvatarAsk(null, true); }); return; }
      run(function () { return avatars.remove(login); }, "Удаляем…", "Аватарка удалена");
    };
  }
  function accountBody(note, info) {
    return ownProfile("Ваш аккаунт") +
      '<div class="action-list">' + actionButton("avatarOpen", "modal-action", "photo", "Фото профиля") + '</div>' +
      '<div class="action-list">' + actionButton("profileLinkOpen", "modal-action", "link", "Получить ссылку профиля") + '</div>' +
      '<div id="profileLinkArea"></div>' +
      '<div class="invite-card account-card">' + emailFact(info) + '</div>' +
      '<div class="action-list">' + actionButton("changeLoginOpen", "modal-action", "user", "Сменить логин") +
      (info ? actionButton("changeEmailOpen", "modal-action", "mail", info.email ? "Сменить почту" : "Привязать почту") : '') +
      actionButton("changePasswordOpen", "modal-action", "lock", "Сменить пароль") +
      (stickersAvailable ? actionButton("telegramStickersOpen", "modal-action", "link", "Telegram") : "") + '</div>' +
      '<div id="accountNote" class="ok-text" aria-live="polite"></div>';
  }
  function bindAccount(note, keepLink) {
    text(el("accountNote"), note || "");
    avatars.refresh(el("modalContent"));
    el("avatarOpen").onclick = avatarModal;
    el("profileLinkOpen").onclick = loadProfileLink;
    el("changeLoginOpen").onclick = loginChangeModal;
    el("changePasswordOpen").onclick = passwordChangeModal;
    if (el("telegramStickersOpen")) el("telegramStickersOpen").onclick = function () { telegramSettingsModal(function () { accountModal(); }); };
    // панель со ссылкой не переживает закрытие окна: при новом открытии её нужно запросить заново
    if (keepLink && profileUrl) renderProfileLink(profileUrl);
    if (el("changeEmailOpen")) el("changeEmailOpen").onclick = emailChangeModal;
  }
  function accountModal(note) {
    openModal(accountBody(note, accountInfo));
    bindAccount(note);
    var serial = modalSerial;
    request("whoami", {}).then(function (info) {
      if (serial !== modalSerial) return;
      accountInfo = { email: info.email || "", emailVerified: !!info.emailVerified };
      var shown = el("accountNote") ? el("accountNote").textContent : "", linkShown = !!el("profileLinkValue");
      el("modalContent").innerHTML = accountBody(shown, accountInfo);
      bindAccount(shown, linkShown);
    }).catch(function () {
      if (serial !== modalSerial || accountInfo) return;
      var rows = el("modalContent").getElementsByClassName("invite-card");
      if (rows.length) rows[0].innerHTML = fact("Почта", "не удалось загрузить");
    });
  }
  // окно ввода кода из письма для действий внутри аккаунта
  function codeModal(opts) {
    var challenge = opts.challenge, minutes = Math.max(1, Math.round((Number(challenge.expiresIn) || 600) / 60));
    openModal('<h3>' + escapeHtml(opts.title) + '</h3><div class="account-form"><div class="account-hint">' + escapeHtml(opts.hint) + ' Код действует ' + minutes + ' мин.</div>' +
      '<label for="accCode">Шестизначный код</label><input id="accCode" class="code-input" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" autocapitalize="none" autocorrect="off" spellcheck="false">' +
      (opts.newPassword ? '<label for="accNew">Новый пароль</label><input id="accNew" type="password" autocomplete="new-password"><label for="accNewRepeat">Повторите новый пароль</label><input id="accNewRepeat" type="password" autocomplete="new-password"><div class="account-hint">От 8 до 128 символов.</div>' : '') +
      '<button id="accCodeSubmit" class="primary-button full" type="button">' + escapeHtml(opts.submit) + '</button></div>' +
      '<div id="accountError" class="error-text" aria-live="polite"></div><div id="accountNote" class="ok-text" aria-live="polite"></div>' +
      '<button id="accCodeResend" class="plain-button" type="button"></button><button id="accountBack" class="plain-button" type="button">Назад</button>');
    var serial = modalSerial, button = el("accCodeSubmit");
    startResend(el("accCodeResend"), challenge.resendAfter);
    el("accCodeResend").onclick = function () { resendCode(challenge, el("accCodeResend"), el("accountNote"), el("accountError")); };
    el("accountBack").onclick = opts.back;
    button.onclick = function () {
      var code = el("accCode").value.replace(/\s+/g, ""), password = opts.newPassword ? el("accNew").value : "";
      text(el("accountError"), ""); text(el("accountNote"), "");
      if (!/^\d{6}$/.test(code)) { text(el("accountError"), "Введите шестизначный код из письма."); return; }
      if (opts.newPassword) {
        if (password.length < 8 || password.length > 128) { text(el("accountError"), "Новый пароль: от 8 до 128 символов."); return; }
        if (password !== el("accNewRepeat").value) { text(el("accountError"), "Пароли не совпадают."); return; }
      }
      if (!challenge.id) { text(el("accountError"), "Код неверный или истёк. Запросите новый."); return; }
      button.disabled = true;
      opts.verify(challenge.id, code, password).then(function (result) {
        if (serial === modalSerial) opts.done(result);
      }).catch(function (e) {
        if (serial !== modalSerial) return;
        button.disabled = false; el("accCode").value = ""; accountError(e);
      });
    };
  }
  function emailChangeModal() {
    var had = accountInfo && accountInfo.email;
    openModal('<h3>' + (had ? 'Сменить почту' : 'Привязать почту') + '</h3><div class="account-form"><label for="newEmail">' + (had ? 'Новая почта' : 'Почта') + '</label>' +
      '<input id="newEmail" type="email" maxlength="254" autocomplete="email" autocapitalize="none" autocorrect="off" spellcheck="false">' +
      '<label for="emailPassword">Текущий пароль</label><input id="emailPassword" type="password" autocomplete="current-password">' +
      '<div class="account-hint">' + (had ? 'Пока вы не подтвердите новый адрес, действует прежний.' : 'Мы отправим на неё код подтверждения.') + '</div>' +
      '<button id="emailChangeSubmit" class="primary-button full" type="button">Получить код</button></div>' +
      '<div id="accountError" class="error-text" aria-live="polite"></div><button id="accountBack" class="plain-button" type="button">Назад</button>');
    el("accountBack").onclick = function () { accountModal(); };
    el("emailChangeSubmit").onclick = function () {
      var email = el("newEmail").value.replace(/^\s+|\s+$/g, ""), password = el("emailPassword").value, serial = modalSerial, button = el("emailChangeSubmit");
      text(el("accountError"), "");
      if (!validEmail(email)) { text(el("accountError"), "Введите корректный email."); return; }
      if (had && email.toLowerCase() === accountInfo.email.toLowerCase()) { text(el("accountError"), "Эта почта уже привязана."); return; }
      if (!password) { text(el("accountError"), "Введите текущий пароль."); return; }
      button.disabled = true;
      request("emailChangeStart", { email: email, password: password }).then(function (result) {
        if (serial !== modalSerial) return;
        codeModal({
          title: "Подтвердите почту", hint: "Мы отправили код на " + email + ".", submit: "Подтвердить",
          challenge: { id: result.challengeId, resendAfter: result.resendAfter, expiresIn: result.expiresIn },
          verify: function (id, code) { return request("emailChangeVerify", { challengeId: id, code: code }); },
          done: function () { accountInfo = null; accountModal(had ? "Почта изменена" : "Почта привязана"); },
          back: emailChangeModal
        });
      }).catch(function (e) {
        if (serial !== modalSerial) return;
        button.disabled = false; el("emailPassword").value = ""; accountError(e);
      });
    };
  }
  function accountError(e) {
    if (e.code === "auth") { signOut("Сессия завершена. Войдите снова."); return; }
    text(el("accountError"), e.message || "Не удалось выполнить действие.");
  }
  function loginChangeModal() {
    openModal('<h3>Сменить логин</h3><div class="account-form"><label for="newLogin">Новый логин</label>' +
      '<input id="newLogin" type="text" maxlength="24" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false">' +
      '<label for="loginPassword">Текущий пароль</label><input id="loginPassword" type="password" autocomplete="current-password">' +
      '<div class="account-hint">3–24 символа: латинские буквы, цифры, точка, _ или -.</div>' +
      '<button id="loginChangeSubmit" class="primary-button full" type="button">Сохранить</button></div>' +
      '<div id="accountError" class="error-text" aria-live="polite"></div><button id="accountBack" class="plain-button" type="button">Назад</button>');
    el("accountBack").onclick = function () { accountModal(); };
    el("loginChangeSubmit").onclick = function () {
      var login = el("newLogin").value.replace(/^\s+|\s+$/g, "").toLowerCase(), password = el("loginPassword").value, serial = modalSerial, button = el("loginChangeSubmit");
      text(el("accountError"), "");
      if (!/^[a-z0-9_.-]{3,24}$/.test(login)) { text(el("accountError"), "Логин: 3–24 символа, латиница, цифры, точка, _ или -."); return; }
      if (login === myLogin.toLowerCase()) { text(el("accountError"), "Это ваш текущий логин."); return; }
      if (!password) { text(el("accountError"), "Введите текущий пароль."); return; }
      button.disabled = true;
      request("rename", { login: login, password: password }).then(function (result) {
        applyRename(result.login || login);
        if (serial === modalSerial) accountModal("Логин изменён");
      }).catch(function (e) {
        if (serial !== modalSerial) return;
        button.disabled = false; el("loginPassword").value = ""; accountError(e);
      });
    };
  }
  // с подтверждённой почтой пароль меняется по коду из письма; без неё остаётся прежний способ
  function passwordChangeModal() {
    if (accountInfo && accountInfo.email && accountInfo.emailVerified) { passwordByEmailModal(); return; }
    passwordPlainModal();
  }
  function passwordByEmailModal() {
    openModal('<h3>Сменить пароль</h3><div class="account-form"><label for="mailPassword">Текущий пароль</label><input id="mailPassword" type="password" autocomplete="current-password">' +
      '<div class="account-hint">Код подтверждения придёт на ' + escapeHtml(accountInfo.email) + '.</div>' +
      '<button id="passwordStartSubmit" class="primary-button full" type="button">Получить код</button></div>' +
      '<div id="accountError" class="error-text" aria-live="polite"></div><button id="accountBack" class="plain-button" type="button">Назад</button>');
    el("accountBack").onclick = function () { accountModal(); };
    el("passwordStartSubmit").onclick = function () {
      var password = el("mailPassword").value, serial = modalSerial, button = el("passwordStartSubmit");
      text(el("accountError"), "");
      if (!password) { text(el("accountError"), "Введите текущий пароль."); return; }
      button.disabled = true;
      request("passwordChangeStart", { password: password }).then(function (result) {
        if (serial !== modalSerial) return;
        codeModal({
          title: "Новый пароль", hint: "Мы отправили код на " + accountInfo.email + ".", submit: "Сменить пароль", newPassword: true,
          challenge: { id: result.challengeId, resendAfter: result.resendAfter, expiresIn: result.expiresIn },
          verify: function (id, code, next) { return request("passwordChangeVerify", { challengeId: id, code: code, newPassword: next }); },
          done: function (reply) {
            if (reply && reply.token) { token = reply.token; try { window.localStorage.setItem("avorerxml-token", token); } catch (e) {} }
            accountModal("Пароль изменён");
          },
          back: passwordByEmailModal
        });
      }).catch(function (e) {
        if (serial !== modalSerial) return;
        button.disabled = false; el("mailPassword").value = ""; accountError(e);
      });
    };
  }
  function passwordPlainModal() {
    openModal('<h3>Сменить пароль</h3><div class="account-form"><label for="oldPassword">Текущий пароль</label><input id="oldPassword" type="password" autocomplete="current-password">' +
      '<label for="newPassword">Новый пароль</label><input id="newPassword" type="password" autocomplete="new-password">' +
      '<label for="repeatNewPassword">Повторите новый пароль</label><input id="repeatNewPassword" type="password" autocomplete="new-password">' +
      '<div class="account-hint">От 8 до 128 символов. На других устройствах придётся войти заново.' + (accountInfo && accountInfo.email ? ' Подтвердите почту, чтобы менять пароль по коду из письма.' : ' Привяжите почту, чтобы менять пароль по коду из письма.') + '</div>' +
      '<button id="passwordChangeSubmit" class="primary-button full" type="button">Сохранить</button></div>' +
      '<div id="accountError" class="error-text" aria-live="polite"></div><button id="accountBack" class="plain-button" type="button">Назад</button>');
    el("accountBack").onclick = function () { accountModal(); };
    el("passwordChangeSubmit").onclick = function () {
      var old = el("oldPassword").value, next = el("newPassword").value, serial = modalSerial, button = el("passwordChangeSubmit");
      text(el("accountError"), "");
      if (!old) { text(el("accountError"), "Введите текущий пароль."); return; }
      if (next.length < 8 || next.length > 128) { text(el("accountError"), "Новый пароль: от 8 до 128 символов."); return; }
      if (next !== el("repeatNewPassword").value) { text(el("accountError"), "Пароли не совпадают."); return; }
      button.disabled = true;
      request("passwd", { password: old, next: next }).then(function () {
        if (serial === modalSerial) accountModal("Пароль изменён");
      }).catch(function (e) {
        if (serial !== modalSerial) return;
        button.disabled = false; el("oldPassword").value = ""; accountError(e);
      });
    };
  }
  // тот же порядок действий, что и при событии renamed от другого моего устройства
  function applyRename(login) {
    var old = myLogin, i;
    renameLinkOwner(login); myLogin = login;
    for (i = 0; i < history.length; i++) renameInMessage(history[i], old, login);
    for (i = 0; i < membersList.length; i++) if (membersList[i].login === old) membersList[i].login = login;
    renamePresence(old, login);
    avatars.forget(old); avatars.forget(login);
    refreshLists(); refreshMenu();
  }

  var THEMES = ["light", "dark", "green", "amber", "white", "synth", "newyear"];
  function applyTheme(name) {
    var options = document.getElementsByClassName("theme-option"), i, on;
    if (THEMES.indexOf(name) < 0) name = "light";
    // цветные темы строятся поверх тёмной
    document.body.className = name === "light" ? "" : name === "dark" ? "dark" : "dark theme-" + name;
    for (i = 0; i < options.length; i++) {
      on = options[i].getAttribute("data-theme") === name;
      options[i].className = on ? "menu-item theme-option active" : "menu-item theme-option";
      options[i].setAttribute("aria-pressed", on ? "true" : "false");
    }
  }
  function chooseTheme() {
    var name = this.getAttribute("data-theme");
    applyTheme(name);
    try { window.localStorage.setItem("avorerxml-theme", name); } catch (e) {}
  }
  function closeMenu() {
    hide(el("menu")); hide(el("menuBackdrop"));
    el("menuButton").setAttribute("aria-expanded", "false");
  }
  function toggleMenu() {
    if (el("menu").className.indexOf("hidden") < 0) { closeMenu(); return; }
    show(el("menu")); show(el("menuBackdrop"));
    el("menuButton").setAttribute("aria-expanded", "true");
  }
  function logout() {
    function end() { request("logout", {}).then(function () {}).catch(function () {}); }
    // сначала снимаем Push-подписку, пока сеанс авторизован; выход ждёт её не дольше 3 секунд и от Push не зависит
    if (window.AvorerPush) {
      try { window.AvorerPush.release(3000).then(end, end); } catch (e) { end(); }
    } else end();
    signOut("");
  }
  // поле растёт вместе с числом строк, не больше четырёх видимых
  function fitInput() {
    var rows = (Math.min(4, el("messageInput").value.split("\n").length) - 1) * 21;
    var extra = rows + replyHeight() + (window.AvorerMedia ? window.AvorerMedia.stripHeight() : 0); // полоса с выбранными фото и видео над полем
    var stick = nearBottom(), panel = 0;
    if (window.AvorerEmoji) { try { panel = window.AvorerEmoji.height(); window.AvorerEmoji.layout(62 + extra); } catch (e) { panel = 0; } }
    el("messageInput").style.height = (45 + rows) + "px";
    el("sendForm").style.height = (62 + extra) + "px";
    if (window.AvorerVoice) window.AvorerVoice.refresh();
    if (el("sendForm").className.indexOf("hidden") >= 0) {
      el("messageArea").style.bottom = el("readOnlyNotice").className.indexOf("hidden") >= 0 ? "0px" : "62px";
    } else el("messageArea").style.bottom = (62 + extra + panel) + "px";
    el("scrollDownButton").style.bottom = (parseInt(el("messageArea").style.bottom, 10) || 0) + 12 + "px";
    if (stick) scrollBottom();
    updateScrollDown();
    scheduleRead();
  }
  // телефон или планшет: основной указатель — палец (ноутбук с сенсорным экраном остаётся «компьютером»)
  function isTouchDevice() {
    var ua = window.navigator.userAgent || "";
    if (/iPad|iPhone|iPod|Android|Mobile/.test(ua)) return true;
    if (/Macintosh/.test(ua) && window.navigator.maxTouchPoints > 1) return true; // iPadOS в режиме «сайт для компьютера»
    return !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
  }
  function onMessageKey(event) {
    // На компьютере Enter отправляет, Shift+Enter переносит строку; на телефоне Enter всегда переносит строку, отправляет кнопка.
    // Во время набора через IME не вмешиваемся.
    if (event.keyCode !== 13 || event.shiftKey || event.isComposing || isTouchDevice()) return;
    event.preventDefault();
    sendMessage();
  }

  var authMode = "login";

  function setAuthMode(mode) {
    authMode = mode;
    el("loginModeButton").className = mode === "login" ? "auth-mode active" : "auth-mode";
    el("registerModeButton").className = mode === "register" ? "auth-mode active" : "auth-mode";
    text(el("authDescription"), mode === "login" ? "Войдите в свой аккаунт" : "Создайте новый аккаунт");
    text(el("authSubmitButton"), mode === "login" ? "Войти" : "Создать аккаунт");
    el("repeatPasswordLabel").className = mode === "register" ? "" : "hidden";
    el("repeatPasswordInput").className = mode === "register" ? "" : "hidden";
    el("repeatPasswordInput").required = mode === "register";
    el("repeatPasswordInput").value = "";
    el("emailLabel").className = mode === "register" ? "" : "hidden";
    el("emailInput").className = mode === "register" ? "" : "hidden";
    el("forgotOpen").className = mode === "login" ? "plain-button" : "plain-button hidden";
    text(el("loginError"), "");
  }

  el("loginModeButton").onclick = function () { setAuthMode("login"); };
  el("registerModeButton").onclick = function () { setAuthMode("register"); };

  el("loginForm").onsubmit = function (event) {
    if (event && event.preventDefault) event.preventDefault();

    var login = el("loginInput").value.replace(/^\s+|\s+$/g, "");
    var password = el("passwordInput").value;
    var repeatPassword = el("repeatPasswordInput").value;

    text(el("loginError"), "");

    var email = el("emailInput").value.replace(/^\s+|\s+$/g, "");

    if (authMode === "register") {
      if (!validEmail(email)) {
        text(el("loginError"), "Введите корректный email.");
        return false;
      }
      if (password.length < 8 || password.length > 128) {
        text(el("loginError"), "Пароль должен содержать от 8 до 128 символов.");
        return false;
      }
      if (password !== repeatPassword) {
        text(el("loginError"), "Пароли не совпадают.");
        return false;
      }
    }

    if (!socket || socket.readyState !== 1) {
      text(el("loginError"), "Нет соединения с сервером. Подождите…");
      return false;
    }

    var button = el("authSubmitButton");
    button.disabled = true;
    if (authMode === "register") {
      // аккаунт создаётся только после кода из письма; пароль сервер держит у себя, во frontend он не сохраняется
      request("registerStart", { login: login, password: password, email: email }).then(function (result) {
        button.disabled = false;
        openCodeScreen({ kind: "register", id: result.challengeId, resendAfter: result.resendAfter, expiresIn: result.expiresIn, email: email });      }).catch(function (e) {
        button.disabled = false; text(el("loginError"), e.message);
      });
      return false;
    }

    request("login", { login: login, password: password }).then(function (result) {
      button.disabled = false; finishLogin(result);
    }).catch(function (e) {
      button.disabled = false; text(el("loginError"), e.message);
    });

    return false;
  };
  function finishLogin(result) {
    token = result.token;
    myLogin = result.login;
    try { window.localStorage.setItem("avorerxml-token", token); } catch (e) {}
    el("passwordInput").value = ""; el("repeatPasswordInput").value = ""; el("emailInput").value = "";
    el("codeInput").value = ""; el("codeNewPassword").value = ""; el("codeRepeatPassword").value = "";
    stopResend(); showAuthForm("loginForm");
    afterLogin();
  }

  /* ---------- email: код подтверждения, восстановление пароля ---------- */
  function validEmail(value) { return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value); }
  var resendTimer = null;
  function stopResend() { window.clearTimeout(resendTimer); resendTimer = null; }
  // одна секундная «цепочка» таймеров только пока открыт экран с кодом; повторная отправка доступна по истечении ожидания
  function startResend(button, seconds) {
    stopResend();
    var until = new Date().getTime() + (Number(seconds) > 0 ? Number(seconds) : 60) * 1000;
    function tick() {
      if (!document.body.contains(button)) { resendTimer = null; return; }
      var left = Math.ceil((until - new Date().getTime()) / 1000);
      if (left > 0) { button.disabled = true; text(button, "Отправить код повторно через " + left + " с"); resendTimer = window.setTimeout(tick, 1000); }
      else { resendTimer = null; button.disabled = false; text(button, "Отправить код повторно"); }
    }
    tick();
  }
  function resendCode(challenge, button, note, errorNode) {
    if (!challenge.id) { text(errorNode, "Код неверный или истёк. Запросите новый."); return; }
    text(errorNode, ""); text(note, ""); button.disabled = true;
    request("emailCodeResend", { challengeId: challenge.id }).then(function (result) {
      if (!document.body.contains(button)) return;
      if (result.challengeId) challenge.id = result.challengeId;
      startResend(button, result.resendAfter);
      text(note, "Код отправлен снова.");
    }).catch(function (e) {
      if (!document.body.contains(button)) return;
      button.disabled = false; text(errorNode, e.message || "Не удалось отправить код.");
    });
  }
  function showAuthForm(id) {
    var ids = ["loginForm", "forgotForm", "codeForm"], i;
    for (i = 0; i < ids.length; i++) { if (ids[i] === id) show(el(ids[i])); else hide(el(ids[i])); }
  }
  var authChallenge = null;
  function openCodeScreen(challenge) {
    authChallenge = challenge;
    var reset = challenge.kind === "reset", minutes = Math.max(1, Math.round((Number(challenge.expiresIn) || 600) / 60));
    text(el("codeTitle"), reset ? "Новый пароль" : "Подтверждение почты");
    text(el("codeDescription"), reset ? "Если этот адрес зарегистрирован, мы отправили на него код. Введите код и новый пароль."
      : "Мы отправили шестизначный код на " + challenge.email + ". Он действует " + minutes + " мин.");
    text(el("codeSubmit"), reset ? "Сменить пароль" : "Подтвердить");
    var ids = ["codeNewLabel", "codeNewPassword", "codeRepeatLabel", "codeRepeatPassword"], i;
    for (i = 0; i < ids.length; i++) el(ids[i]).className = reset ? "" : "hidden";
    el("codeInput").value = ""; el("codeNewPassword").value = ""; el("codeRepeatPassword").value = "";
    text(el("codeError"), ""); text(el("codeNote"), "");
    showAuthForm("codeForm");
    startResend(el("codeResend"), challenge.resendAfter);
  }
  el("codeForm").onsubmit = function (event) {
    if (event && event.preventDefault) event.preventDefault();
    var challenge = authChallenge, code = el("codeInput").value.replace(/\s+/g, ""), password = el("codeNewPassword").value, button = el("codeSubmit");
    if (!challenge) return false;
    text(el("codeError"), ""); text(el("codeNote"), "");
    if (!/^\d{6}$/.test(code)) { text(el("codeError"), "Введите шестизначный код из письма."); return false; }
    if (challenge.kind === "reset") {
      if (password.length < 8 || password.length > 128) { text(el("codeError"), "Новый пароль: от 8 до 128 символов."); return false; }
      if (password !== el("codeRepeatPassword").value) { text(el("codeError"), "Пароли не совпадают."); return false; }
    }
    if (!challenge.id) { text(el("codeError"), "Код неверный или истёк. Запросите новый."); return false; }
    button.disabled = true;
    request(challenge.kind === "reset" ? "forgotPasswordReset" : "registerVerify",
      challenge.kind === "reset" ? { challengeId: challenge.id, code: code, newPassword: password } : { challengeId: challenge.id, code: code }).then(function (result) {
      button.disabled = false;
      if (authChallenge !== challenge) return;
      authChallenge = null;
      if (challenge.kind === "reset") {
        stopResend(); showAuthForm("loginForm"); setAuthMode("login");
        el("codeInput").value = ""; el("codeNewPassword").value = ""; el("codeRepeatPassword").value = "";
        text(el("loginError"), "");
        text(el("authDescription"), "Пароль изменён. Войдите с новым паролем");
      } else finishLogin(result);
    }).catch(function (e) {
      button.disabled = false;
      el("codeInput").value = "";
      text(el("codeError"), e.message || "Не удалось подтвердить код.");
    });
    return false;
  };
  el("codeResend").onclick = function () { if (authChallenge) resendCode(authChallenge, el("codeResend"), el("codeNote"), el("codeError")); };
  el("codeBack").onclick = function () {
    var reset = authChallenge && authChallenge.kind === "reset";
    authChallenge = null; stopResend();
    el("codeInput").value = ""; el("codeNewPassword").value = ""; el("codeRepeatPassword").value = "";
    showAuthForm(reset ? "forgotForm" : "loginForm");
  };
  el("forgotOpen").onclick = function () { text(el("forgotError"), ""); showAuthForm("forgotForm"); };
  el("forgotBack").onclick = function () { showAuthForm("loginForm"); };
  el("forgotForm").onsubmit = function (event) {
    if (event && event.preventDefault) event.preventDefault();
    var email = el("forgotEmail").value.replace(/^\s+|\s+$/g, ""), button = el("forgotSubmit");
    text(el("forgotError"), "");
    if (!validEmail(email)) { text(el("forgotError"), "Введите корректный email."); return false; }
    if (!socket || socket.readyState !== 1) { text(el("forgotError"), "Нет соединения с сервером. Подождите…"); return false; }
    button.disabled = true;
    request("forgotPasswordStart", { email: email }).then(function (result) {
      button.disabled = false;
      openCodeScreen({ kind: "reset", id: result.challengeId, resendAfter: result.resendAfter, expiresIn: result.expiresIn, email: email });
    }).catch(function (e) {
      button.disabled = false; text(el("forgotError"), e.message || "Не удалось отправить код.");
    });
    return false;
  };
  el("sendForm").onsubmit = sendMessage;
  el("loadOlderButton").onclick = loadOlder;
  el("newChatButton").onclick = newChatModal;
  el("chatMoreButton").onclick = chatInfoModal;
  el("modalClose").onclick = userCloseModal;
  el("backButton").onclick = function () { closeChat(); refreshLists(); };
  el("menuButton").onclick = toggleMenu;
  el("menuBackdrop").onclick = closeMenu;
  el("logoutButton").onclick = logout;
  el("appItem").innerHTML = icon("gear") + "<span>" + "Настройки" + "</span>";
  el("accountItem").innerHTML = icon("user") + "<span>Аккаунт</span>";
  el("appItem").onclick = function () { closeMenu(); appModal(); };
  // красный кружок «есть обновление» (только в приложении для компьютера, где есть AvorerUpdate)
  function paintUpdateDots() {
    var on = !!(window.AvorerUpdate && window.AvorerUpdate.hasNew()), item = el("appItem"), dot = item.getElementsByClassName("upd-dot")[0];
    el("menuButton").className = "icon-button" + (on ? " has-upd" : "");
    if (on && !dot) item.insertAdjacentHTML("beforeend", '<i class="upd-dot"></i>');
    if (!on && dot) item.removeChild(dot);
  }
  if (window.AvorerUpdate) {
    window.AvorerUpdate.init({ openModal: function (html) { openModal(html); }, icon: icon, escapeHtml: escapeHtml, onChange: paintUpdateDots });
    paintUpdateDots();
  }
  el("accountItem").onclick = function () { closeMenu(); accountModal(); };
  el("messageInput").onkeydown = onMessageKey;
  el("messageInput").oninput = function () { fitInput(); reportTyping(); };
  document.addEventListener("keydown", function (event) { if (event.keyCode === 27) { closeMenu(); closeMessageMenu(); if (el("modalLayer").className.indexOf("hidden") < 0) userCloseModal(); } });
  var messagesNode = el("messages");
  messagesNode.addEventListener("contextmenu", onMessageContextMenu);
  messagesNode.addEventListener("touchstart", onTouchStart);
  messagesNode.addEventListener("touchmove", onTouchMove);
  messagesNode.addEventListener("touchend", onTouchEnd);
  messagesNode.addEventListener("touchcancel", cancelPress);
  // на сенсорных экранах долгое нажатие не должно выделять текст и вызывать системное меню
  if ((window.matchMedia && window.matchMedia("(pointer: coarse)").matches) || /iPad|iPhone|iPod/.test(window.navigator.userAgent)) messagesNode.className += " touch";
  document.addEventListener("click", onDocumentClick, true);
  document.addEventListener("contextmenu", onDocumentContextMenu, true);
  document.addEventListener("mousedown", onMouseDown, true);
  document.addEventListener("mousemove", onMouseMove, true);
  document.addEventListener("mouseup", onMouseUp, true);
  el("messageArea").addEventListener("scroll", function () { cancelPress(); scheduleRead(); updateScrollDown(); });
  el("replyBarClose").onclick = clearReply;
  // нажатие на смайл под сообщением ставит такую же реакцию или снимает свою
  el("messages").addEventListener("click", function (event) {
    var node = event.target, id;
    while (node && node !== this && !hasClassName(node, "react-chip")) node = node.parentNode;
    if (!node || node === this) return;
    id = Number(node.parentNode.getAttribute("data-id"));
    sendReaction(knownIds[id], node.getAttribute("data-emoji"));
  });
  el("messages").addEventListener("click", function (event) {
    var node = event.target;
    while (node && node !== this && !(node.getAttribute && node.getAttribute("data-reply"))) node = node.parentNode;
    if (node && node !== this && !hasClassName(node, "deleted")) jumpToMessage(Number(node.getAttribute("data-reply")));
  });
  // нажатие на стикер в чате открывает его набор
  el("messages").addEventListener("click", function (event) {
    var node = event.target, art;
    while (node && node !== this && !hasClassName(node, "message-sticker")) node = node.parentNode;
    if (!node || node === this) return;
    art = node.getElementsByTagName("span")[0];
    if (art && art.getAttribute("data-sticker-id")) chatStickerPackModal(Number(art.getAttribute("data-sticker-id")), art.getAttribute("data-sticker-format"));
  });
  function hasClassName(node, name) { return (" " + node.className + " ").indexOf(" " + name + " ") >= 0; }
  el("scrollDownButton").onclick = function () { scrollBottom(); updateScrollDown(); scheduleRead(); };
  window.addEventListener("resize", function () { closeMessageMenu(); scheduleRead(); });
  window.setInterval(measurePing, 10000);
  window.setInterval(renderPresence, 30000);
  window.setInterval(function () { if (token && !document.hidden) avatars.refresh(); }, 60000); // сам запрос — не чаще раза в 5 минут на человека
  el("searchInput").onkeyup = function () { currentFilter = this.value; renderChatList(); };
  var tabs = document.getElementsByClassName("tab"), ti;
  for (ti = 0; ti < tabs.length; ti++) tabs[ti].onclick = function () {
    var j; for (j = 0; j < tabs.length; j++) tabs[j].className = "tab";
    this.className = "tab active"; activeTab = this.getAttribute("data-tab"); renderChatList();
  };
  // Свайпы: вправо по чату — назад к списку (на телефоне), влево/вправо по списку — соседняя вкладка (Все → Личные → Группы)
  var swipe = null, TAB_ORDER = ["all", "private", "groups"], passiveOk = false, swipeOpts = false;
  try { window.addEventListener("test-passive", null, Object.defineProperty({}, "passive", { get: function () { passiveOk = true; return true; } })); } catch (e) {}
  if (passiveOk) swipeOpts = { passive: true };   // иначе iOS ждёт обработчик на каждом касании и прокрутка списка идёт рывками
  function swipeBlocked(node) {
    var n = node, cls;
    while (n && n !== document.body && n !== document) {
      if (n.tagName === "INPUT" || n.tagName === "TEXTAREA" || n.tagName === "SELECT" || n.tagName === "VIDEO") return true;
      cls = typeof n.className === "string" ? " " + n.className + " " : "";
      if (/ (att-viewer|emoji-panel|mm-react-grid|att-player|menu|modal-layer) /.test(cls) || n.id === "messageMenu" || n.id === "modalLayer" || n.id === "attViewer") return true;
      n = n.parentNode;
    }
    return false;
  }
  function swipeArea(node) {
    var n = node;
    while (n && n !== document.body && n !== document) {
      if (n.id === "chatPanel") return "chat";
      if (hasClassName(n, "sidebar")) return "list";
      n = n.parentNode;
    }
    return "";
  }
  document.addEventListener("touchstart", function (event) {
    var t = event.touches && event.touches[0];
    swipe = null;
    if (!t || event.touches.length !== 1 || menuMessageId !== null || (press && press.fired) || swipeBlocked(event.target)) return;
    swipe = { x: t.clientX, y: t.clientY, at: new Date().getTime(), area: swipeArea(event.target), dead: false };
    swipe.scroller = swipe.area === "chat" ? el("messageArea") : swipe.area === "list" ? el("chatList") : null;
    swipe.top = swipe.scroller ? swipe.scroller.scrollTop : 0;
  }, swipeOpts);
  document.addEventListener("touchend", function (event) {
    var t = event.changedTouches && event.changedTouches[0], s = swipe, dx, dy, idx, next, list;
    swipe = null;
    if (!s || s.dead || !t || new Date().getTime() - s.at > 800) return;
    if (s.scroller && Math.abs(s.scroller.scrollTop - s.top) > 3) return;   // список успел прокрутиться — это была прокрутка, а не свайп
    dx = t.clientX - s.x; dy = t.clientY - s.y;
    if (Math.abs(dx) < 70 || Math.abs(dy) > Math.abs(dx) * 0.6) return;
    if (s.area === "chat" && dx > 0 && currentChat && el("backButton").offsetWidth > 0 && document.body.className.indexOf("selecting") < 0) {
      closeChat(); refreshLists();
    } else if (s.area === "list" && el("modalLayer").className.indexOf("hidden") >= 0) {
      idx = TAB_ORDER.indexOf(activeTab); next = idx + (dx < 0 ? 1 : -1);
      if (idx < 0 || next < 0 || next >= TAB_ORDER.length) return;
      tabs[next].onclick();
      list = el("chatList"); list.className = "chat-list " + (dx < 0 ? "swipe-next" : "swipe-prev");
      window.setTimeout(function () { list.className = "chat-list"; }, 260);
    }
  }, swipeOpts);
  document.addEventListener("touchcancel", function () { swipe = null; clearPressed(); }, swipeOpts);
  // нажатие на строку списка: подсветка своим классом, а не :active — тот на iOS залипает и тянется за пальцем при прокрутке
  var pressNode = null, pressedRow = null, pressTimer = null, pressX = 0, pressY = 0;
  function clearPressed() {
    window.clearTimeout(pressTimer); pressTimer = null; pressNode = null;
    if (pressedRow) { pressedRow.className = pressedRow.className.replace(" pressed", ""); pressedRow = null; }
  }
  function showPressed() {
    window.clearTimeout(pressTimer); pressTimer = null;
    if (pressNode && !pressedRow) { pressedRow = pressNode; pressedRow.className += " pressed"; }
  }
  document.addEventListener("touchstart", function (event) {
    var n = event.target, t = event.touches && event.touches[0];
    clearPressed();
    if (!t || event.touches.length !== 1) return;
    while (n && n !== document.body && n !== document && !hasClassName(n, "chat-item")) n = n.parentNode;
    if (!n || n === document.body || n === document) return;
    pressNode = n; pressX = t.clientX; pressY = t.clientY;
    pressTimer = window.setTimeout(showPressed, 60);
  }, swipeOpts);
  document.addEventListener("touchmove", function (event) {
    var t = event.touches && event.touches[0];
    if ((pressTimer || pressedRow) && t && (Math.abs(t.clientX - pressX) > 8 || Math.abs(t.clientY - pressY) > 8)) clearPressed();
  }, swipeOpts);
  document.addEventListener("touchend", function () {
    if (pressTimer) showPressed();      // короткое касание: подсветка успевает мигнуть
    if (pressedRow) window.setTimeout(clearPressed, 140);
  }, swipeOpts);
  document.addEventListener("visibilitychange", function () {
    syncViewing();
    if (document.hidden) { cancelPress(); return; }
    scheduleRead(); renderPresence();
    if (!socket) {
      window.clearTimeout(retryTimer); retryTimer = null; retryDelay = 1000; connect();
      return;
    }
    if (socket.readyState !== 1 || !token) return;
    var checked = socket;
    var timer = window.setTimeout(function () { if (socket === checked) dropSocket(); }, 5000);
    function alive() { window.clearTimeout(timer); }
    request("whoami", {}).then(function () { alive(); pinging = 0; measurePing(); }, function (e) { if (e.code) alive(); });
  });
  try {
    token = window.localStorage.getItem("avorerxml-token") || "";
    // вход сохранён: сразу показываем мессенджер, а не экран входа; если сервер сеанс не подтвердит, signOut() вернёт экран входа
    if (token) { hide(el("loginScreen")); show(el("messenger")); setStatus(false, "Подключение…"); }
    applyTheme(window.localStorage.getItem("avorerxml-theme") || "light");
  } catch (e) {}
  if (pendingInvite !== null) { text(el("inviteNotice"), "Вас пригласили в группу. Войдите или зарегистрируйтесь, чтобы продолжить."); show(el("inviteNotice")); }
  if (pendingProfile !== null) { text(el("inviteNotice"), "Проверяем ссылку личного профиля…"); show(el("inviteNotice")); }
  if (pendingTelegram) { text(el("inviteNotice"), "Войдите в AXML, чтобы привязать Telegram."); show(el("inviteNotice")); }
  window.avorerBooted = true;   // страховка в index.html: приложение дошло до конца запуска
  connect();
}());
