(function () {
  "use strict";

  var API = (window.AVORERXML_CONFIG && window.AVORERXML_CONFIG.websocket) || "wss://xm-api.mazafakers.ru/ws";
  var socket = null, retryTimer = null, retryDelay = 1000, requestId = 0;
  var pending = {}, token = "", myLogin = "", chats = [], currentChat = null;
  var oldestMessageId = null, canLoadMore = false, activeTab = "all", currentFilter = "";
  var history = [], knownIds = {};   // сообщения открытого чата без повторов, по возрастанию id
  var chatVersion = 0;               // растёт при смене чата: опоздавшие ответы отбрасываются
  var syncAfter = null, syncRun = 0, syncTimer = null; // с какого id дочитывать пропущенное
  var el = function (id) { return document.getElementById(id); };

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
      if (token) resume(ws); else retryDelay = 1000;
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
    // в другой вкладке мог войти кто-то ещё: чужой токен не стираем
    try { if (window.localStorage.getItem("avorerxml-token") === token) window.localStorage.removeItem("avorerxml-token"); } catch (e) {}
    token = "";
    closeMenu(); closeModal(); closeChat(); el("messageInput").value = ""; fitInput(); el("messages").innerHTML = "";
    chats = []; el("chatList").innerHTML = "";
    show(el("loginScreen")); hide(el("messenger")); text(el("loginError"), message || "");
  }
  function scheduleReconnect() {
    if (retryTimer) return;
    retryTimer = window.setTimeout(function () { retryTimer = null; connect(); }, retryDelay);
    retryDelay = Math.min(15000, retryDelay * 2);
  }
  function afterLogin() {
    hide(el("loginScreen")); show(el("messenger"));
    request("whoami", {}).then(function (info) { myLogin = info.login || myLogin; });
    refreshLists();
  }
  function refreshLists() {
    var jobs = [request("dialogs", {}), request("groups", {})];
    Promise.all(jobs).then(function (results) {
      var dialogs = results[0].dialogs || [], groups = results[1].groups || [];
      var next = [], i;
      for (i = 0; i < dialogs.length; i++) {
        next.push({
          id: "user:" + dialogs[i].name, chatId: dialogs[i].id,
          type: "user", name: dialogs[i].name,
          unread: Number(dialogs[i].unread) || 0,
          lastMessageAt: Number(dialogs[i].lastMessageAt) || 0,
          lastMessage: dialogs[i].lastMessage || ""
        });
      }
      for (i = 0; i < groups.length; i++) {
        next.push({
          id: groups[i].id, chatId: groups[i].id,
          type: "group", name: groups[i].name, count: groups[i].count,
          unread: Number(groups[i].unread) || 0,
          lastMessageAt: Number(groups[i].lastMessageAt) || 0,
          lastMessage: groups[i].lastMessage || ""
        });
      }
      next.sort(function (a, b) {
        if (a.unread !== b.unread) return b.unread - a.unread;
        return b.lastMessageAt - a.lastMessageAt;
      });
      chats = next; renderChatList();
    }).catch(function (e) { setStatus(false, e.message); });
  }
  function renderChatList() {
    var list = el("chatList"), html = "", i, item, q, typeOk;
    q = currentFilter.toLowerCase();
    for (i = 0; i < chats.length; i++) {
      item = chats[i];
      typeOk = activeTab === "all" || (activeTab === "groups" && item.type === "group") || (activeTab === "private" && item.type === "user");
      if (!typeOk || (q && item.name.toLowerCase().indexOf(q) < 0)) continue;
      html += '<div class="chat-item' + (currentChat && ((item.type === "group" && currentChat.id === item.id) || (item.type === "user" && currentChat.type === "dm" && currentChat.name === item.name)) ? ' selected' : '') + '" data-id="' + escapeHtml(item.id) + '" data-type="' + item.type + '" data-name="' + escapeHtml(item.name) + '">' +
        '<div class="avatar">' + escapeHtml(item.name.charAt(0).toUpperCase()) + '</div><div class="chat-item-text"><div class="chat-item-name">' + escapeHtml(item.name) + '</div><div class="chat-item-preview">' +
        escapeHtml(item.lastMessage || (item.type === "group" ? "Группа · " + (item.count || 0) + " участников" : "личный чат")) +
        '</div></div>' + (item.unread ? '<span class="unread-badge">' + (item.unread > 99 ? '99+' : item.unread) + '</span>' : '') + '</div>';
    }
    if (!html) html = '<div class="chat-item"><div class="chat-item-preview">Ничего не найдено</div></div>';
    list.innerHTML = html;
    var nodes = list.getElementsByClassName("chat-item");
    for (i = 0; i < nodes.length; i++) nodes[i].onclick = onChatClick;
  }
  function onChatClick() {
    var type = this.getAttribute("data-type"), name = this.getAttribute("data-name"), id = this.getAttribute("data-id");
    if (type === "group") openGroup(id, name);
    else openDm(name);
  }
  function openDm(login) {
    request("openDm", { login: login }).then(function (result) { openChatResult(result); }).catch(showError);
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
    text(el("chatTitle"), currentChat.name || "Чат");
    text(el("chatSubtitle"), currentChat.type === "group" ? "Групповой чат" : "личные сообщения");
    text(el("chatAvatar"), (currentChat.name || "X").charAt(0).toUpperCase());
    hide(el("emptyState")); show(el("messageArea")); show(el("sendForm"));
    addMessages(result.messages || []);
    if (canLoadMore) show(el("loadOlderButton")); else hide(el("loadOlderButton"));
    el("messenger").className = "messenger chat-open";
    renderChatList();
    scrollBottom();
    refreshLists();
  }
  function resetHistory() {
    chatVersion += 1;
    history = []; knownIds = {}; oldestMessageId = null;
    syncAfter = null; syncRun += 1; window.clearTimeout(syncTimer);
    el("messages").innerHTML = "";
    el("loadOlderButton").disabled = false;
  }
  // единственное место, где сообщения попадают на экран: каждое id выводится один раз
  function addMessages(list) {
    var fresh = [], i, m, first, last;
    for (i = 0; i < list.length; i++) {
      m = list[i];
      if (!knownIds.hasOwnProperty(m.id)) { knownIds[m.id] = m; fresh.push(m); }
      else knownIds[m.id].from = m.from;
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
    return fresh.length;
  }
  function byId(a, b) { return a.id - b.id; }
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
  // дочитывает всё пропущенное: идём от свежей страницы назад, пока не дойдём до уже известного
  function syncOpenChat() {
    if (!currentChat || syncAfter === null) return;
    var run = ++syncRun, version = chatVersion, chatId = currentChat.id, after = syncAfter, collected = [];
    window.clearTimeout(syncTimer);
    function outdated() { return run !== syncRun || version !== chatVersion; }
    function take(result) {
      if (outdated()) return null;
      var page = result.messages || [];
      collected = page.concat(collected);
      if (result.more && page.length && page[0].id > after) {
        return request("history", { chatId: chatId, before: page[0].id }).then(take);
      }
      // добавляем всё разом, чтобы при новой ошибке не осталось дыры в середине
      var stick = nearBottom(), area = el("messageArea"), fromBottom = area.scrollHeight - area.scrollTop;
      // в пустом чате пагинация ещё не начиналась
      if (!history.length) {
        canLoadMore = !!result.more;
        if (canLoadMore) show(el("loadOlderButton")); else hide(el("loadOlderButton"));
      }
      syncAfter = null;
      if (addMessages(collected)) { if (stick) scrollBottom(); else area.scrollTop = area.scrollHeight - fromBottom; }
      refreshLists();
      return null;
    }
    request("open", { chatId: chatId }).then(function (result) {
      if (outdated()) return null;
      currentChat = result.chat;
      text(el("chatTitle"), currentChat.name || "Чат");
      return take(result);
    }).catch(function (e) {
      if (outdated()) return;
      if (e.code === "no_chat") { closeChat(); refreshLists(); return; } // чат удалён, пока не было связи
      syncTimer = window.setTimeout(syncOpenChat, 3000);
    });
  }
  function messageHtml(m) {
    var mine = m.from && m.from.toLowerCase() === myLogin.toLowerCase();
    var d = new Date(m.time), time = "";
    if (!isNaN(d.getTime())) time = pad(d.getHours()) + ":" + pad(d.getMinutes());
    return '<div class="message' + (mine ? ' mine' : '') + '">' +
      (!mine && currentChat && currentChat.type === "group" ? '<div class="message-author">' + escapeHtml(m.from) + '</div>' : '') +
      '<div>' + escapeHtml(m.text).replace(/\n/g, "<br>") + '</div><div class="message-time">' + time + '</div></div>';
  }
  function pad(n) { return n < 10 ? "0" + n : String(n); }
  function scrollBottom() { el("messageArea").scrollTop = el("messageArea").scrollHeight; }
  function sendMessage(event) {
    if (event && event.preventDefault) event.preventDefault();
    var input = el("messageInput"), value = input.value.replace(/^\s+|\s+$/g, "");
    if (!value || !currentChat) return false;
    var chatId = currentChat.id;
    input.value = ""; fitInput();
    request("send", { chatId: chatId, text: value }).then(function (result) {
      if (currentChat && currentChat.id === chatId && result.message) { addMessages([result.message]); scrollBottom(); }
    }).catch(function (e) { showError(e); input.value = value; fitInput(); });
    return false;
  }
  function loadOlder() {
    if (!currentChat || !oldestMessageId || el("loadOlderButton").disabled) return;
    var version = chatVersion;
    el("loadOlderButton").disabled = true;
    request("history", { chatId: currentChat.id, before: oldestMessageId }).then(function (result) {
      if (version !== chatVersion) return; // пока ждали, открыли другой чат
      var area = el("messageArea"), fromBottom = area.scrollHeight - area.scrollTop;
      canLoadMore = !!result.more;
      if (!canLoadMore) hide(el("loadOlderButton"));
      addMessages(result.messages || []);
      area.scrollTop = area.scrollHeight - fromBottom;
      el("loadOlderButton").disabled = false;
    }).catch(function (e) {
      if (version !== chatVersion) return;
      el("loadOlderButton").disabled = false; showError(e);
    });
  }
  function handleEvent(data) {
    if (data.type === "message") {
      if (currentChat && data.message && data.message.chatId === currentChat.id) {
        if (addMessages([data.message])) scrollBottom();
        request("open", { chatId: currentChat.id }).then(function () { refreshLists(); }).catch(function () {});
      } else refreshLists();
    } else if (data.type === "invited" || data.type === "group_event" || data.type === "left") {
      refreshLists();
      if (data.type === "left" && currentChat && currentChat.id === data.chatId) closeChat();
    } else if (data.type === "kicked") {
      signOut("Сессия завершена. Войдите снова.");
    } else if (data.type === "renamed") {
      if (data.from === myLogin) myLogin = data.to;
      for (var i = 0; i < history.length; i++) if (history[i].from === data.from) history[i].from = data.to;
      refreshLists();
    } else if (data.type === "chat_deleted") {
      if (currentChat && currentChat.id === data.chatId) closeChat();
      refreshLists();
    }
  }
  function closeChat() {
    resetHistory(); currentChat = null;
    el("messenger").className = el("messenger").className.indexOf("hidden") >= 0 ? "messenger hidden" : "messenger";
    hide(el("messageArea")); hide(el("sendForm")); show(el("emptyState")); renderChatList();
  }
  function showError(error) {
    var msg = error && error.message ? error.message : "Не удалось выполнить действие";
    openModal('<h3>Сообщение</h3><p>' + escapeHtml(msg) + '</p><button class="primary-button full" id="modalOk" type="button">Закрыть</button>');
    el("modalOk").onclick = closeModal;
  }
  function openModal(html) { el("modalContent").innerHTML = html; show(el("modalLayer")); }
  function closeModal() { hide(el("modalLayer")); }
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
    invite: "M15 19v-1a4 4 0 00-4-4H7a4 4 0 00-4 4v1M9 10a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM19 8v6M16 11h6",
    members: "M16 19v-1a4 4 0 00-4-4H6a4 4 0 00-4 4v1M9 10a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM22 19v-1a4 4 0 00-3-3.87M16 3.13a3.5 3.5 0 010 6.75",
    leave: "M10 20H5a1 1 0 01-1-1V5a1 1 0 011-1h5M16 16l4-4-4-4M20 12H9",
    trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"
  };
  function icon(name) {
    return '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="' + ICONS[name] + '"/></svg>';
  }
  function actionButton(id, className, iconName, label) {
    return '<button id="' + id + '" class="' + className + '" type="button">' + icon(iconName) + '<span>' + label + '</span></button>';
  }
  function chatInfoModal() {
    if (!currentChat) return;
    var group = currentChat.type === "group";
    var html = '<div class="profile"><div class="avatar profile-avatar' + (group ? ' group' : '') + '">' +
      escapeHtml((currentChat.name || "X").charAt(0).toUpperCase()) + '</div><h3>' + escapeHtml(currentChat.name) + '</h3>' +
      '<div class="profile-type">' + (group ? 'Групповой чат' : 'Личный диалог') + '</div></div>';
    if (group) {
      html += '<div class="action-list">' + actionButton("inviteMember", "modal-action", "invite", "Пригласить участника") +
        actionButton("showMembers", "modal-action", "members", "Список участников") + '</div>' +
        actionButton("leaveGroup", "danger-button", "leave", "Покинуть группу");
    } else {
      html += actionButton("deleteDialog", "danger-button", "trash", "Удалить переписку у обоих") +
        '<div class="danger-note">Сообщения исчезнут у вас и у собеседника. Восстановить их нельзя.</div>';
    }
    openModal(html);
    if (group) {
      el("inviteMember").onclick = inviteModal;
      el("showMembers").onclick = membersModal;
      el("leaveGroup").onclick = function () {
        if (!window.confirm("Покинуть эту группу?")) return;
        request("leave", { chatId: currentChat.id }).then(function () { closeModal(); closeChat(); refreshLists(); }).catch(showError);
      };
    } else {
      el("deleteDialog").onclick = function () {
        var id = currentChat.id;
        if (!window.confirm("Удалить переписку у вас и собеседника? Все сообщения будут удалены без возможности восстановления.")) return;
        request("deleteDm", { chatId: id }).then(function () {
          closeModal();
          closeChat();
          refreshLists();
        }).catch(showError);
      };
    }
  }
  function inviteModal() {
    var id = currentChat.id;
    openModal('<h3>Пригласить участника</h3><label>Логин</label><input id="inviteLogin" type="text" autocapitalize="none"><button id="inviteSubmit" class="primary-button full" type="button">Пригласить</button>');
    el("inviteSubmit").onclick = function () {
      var login = el("inviteLogin").value.replace(/^\s+|\s+$/g, "");
      if (!login) return;
      request("invite", { chatId: id, login: login }).then(function () { closeModal(); showToast("Участник приглашён"); }).catch(showError);
    };
  }
  function membersModal() {
    request("members", { chatId: currentChat.id }).then(function (result) {
      var members = result.members || [], html = '<h3>Участники · ' + members.length + '</h3><div class="member-list">', i, m;
      for (i = 0; i < members.length; i++) {
        m = members[i];
        html += '<div class="member-line"><div class="avatar">' + escapeHtml(m.login.charAt(0).toUpperCase()) + '</div>' +
          '<div class="member-text"><div class="member-name">' + escapeHtml(m.login) + '</div>' +
          '<div class="member-status' + (m.online ? ' online">в сети' : '">не в сети') + '</div></div></div>';
      }
      openModal(html + '</div>');
    }).catch(showError);
  }
  function showToast(message) { openModal('<p>' + escapeHtml(message) + '</p><button id="toastOk" class="primary-button full" type="button">ОК</button>'); el("toastOk").onclick = closeModal; }
  var THEMES = ["light", "dark", "green", "amber", "white", "synth"];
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
    request("logout", {}).then(function () {}).catch(function () {});
    signOut("");
  }
  // поле растёт вместе с числом строк, не больше четырёх видимых
  function fitInput() {
    var extra = (Math.min(4, el("messageInput").value.split("\n").length) - 1) * 21;
    var stick = nearBottom();
    el("messageInput").style.height = (45 + extra) + "px";
    el("sendForm").style.height = (62 + extra) + "px";
    el("messageArea").style.bottom = (62 + extra) + "px";
    if (stick) scrollBottom();
  }
  function onMessageKey(event) {
    // Enter отправляет, Shift+Enter переносит строку; во время набора через IME не вмешиваемся
    if (event.keyCode !== 13 || event.shiftKey || event.isComposing) return;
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

    if (authMode === "register") {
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

    var action = authMode === "register" ? "register" : "login";

    request(action, { login: login, password: password }).then(function (result) {
      token = result.token;
      myLogin = result.login;
      try { window.localStorage.setItem("avorerxml-token", token); } catch (e) {}
      el("passwordInput").value = "";
      el("repeatPasswordInput").value = "";
      afterLogin();
    }).catch(function (e) {
      text(el("loginError"), e.message);
    });

    return false;
  };
  el("sendForm").onsubmit = sendMessage;
  el("loadOlderButton").onclick = loadOlder;
  el("newChatButton").onclick = newChatModal;
  el("chatMoreButton").onclick = chatInfoModal;
  el("modalClose").onclick = closeModal;
  el("backButton").onclick = closeChat;
  el("menuButton").onclick = toggleMenu;
  el("menuBackdrop").onclick = closeMenu;
  el("logoutButton").onclick = logout;
  var themeOptions = document.getElementsByClassName("theme-option"), oi;
  for (oi = 0; oi < themeOptions.length; oi++) themeOptions[oi].onclick = chooseTheme;
  el("messageInput").onkeydown = onMessageKey;
  el("messageInput").oninput = fitInput;
  document.addEventListener("keydown", function (event) { if (event.keyCode === 27) closeMenu(); });
  el("searchInput").onkeyup = function () { currentFilter = this.value; renderChatList(); };
  var tabs = document.getElementsByClassName("tab"), ti;
  for (ti = 0; ti < tabs.length; ti++) tabs[ti].onclick = function () {
    var j; for (j = 0; j < tabs.length; j++) tabs[j].className = "tab";
    this.className = "tab active"; activeTab = this.getAttribute("data-tab"); renderChatList();
  };
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) return;
    if (!socket) {
      window.clearTimeout(retryTimer); retryTimer = null; retryDelay = 1000; connect();
      return;
    }
    if (socket.readyState !== 1 || !token) return;
    var checked = socket;
    var timer = window.setTimeout(function () { if (socket === checked) dropSocket(); }, 5000);
    function alive() { window.clearTimeout(timer); }
    request("whoami", {}).then(alive, function (e) { if (e.code) alive(); });
  });
  try {
    token = window.localStorage.getItem("avorerxml-token") || "";
    applyTheme(window.localStorage.getItem("avorerxml-theme") || "light");
  } catch (e) {}
  connect();
}());
