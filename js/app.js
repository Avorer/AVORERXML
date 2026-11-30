(function () {
  "use strict";

  var API = (window.AVORERXML_CONFIG && window.AVORERXML_CONFIG.websocket) || "wss://xm-api.mazafakers.ru/ws";
  var socket = null, retryTimer = null, retryDelay = 1000, requestId = 0;
  var pending = {}, token = "", myLogin = "", chats = [], currentChat = null;
  var oldestMessageId = null, canLoadMore = false, activeTab = "all", currentFilter = "";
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
    try { socket = new WebSocket(API); }
    catch (e) { scheduleReconnect(); return; }
    socket.onopen = function () {
      retryDelay = 1000; setStatus(true, "Подключено");
      if (token) {
        request("resume", { token: token }).then(function (result) {
          myLogin = result.login || myLogin; afterLogin();
        }).catch(function () {
          token = ""; try { window.localStorage.removeItem("avorerxml-token"); } catch (e) {}
          show(el("loginScreen")); hide(el("messenger"));
        });
      }
    };
    socket.onmessage = function (event) {
      var data;
      try { data = JSON.parse(event.data); } catch (e) { return; }
      if (data.type === "reply") {
        var item = pending[data.rid];
        if (item) {
          window.clearTimeout(item.timer); delete pending[data.rid];
          if (data.ok) item.resolve(data); else item.reject(new Error(data.error || "Ошибка запроса"));
        }
      } else handleEvent(data);
    };
    socket.onclose = function () { failPending("Соединение потеряно"); setStatus(false, "Переподключение…"); scheduleReconnect(); };
    socket.onerror = function () { setStatus(false, "Ошибка соединения"); };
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
    currentChat = result.chat; oldestMessageId = null; canLoadMore = !!result.more;
    text(el("chatTitle"), currentChat.name || "Чат");
    text(el("chatSubtitle"), currentChat.type === "group" ? "Групповой чат" : "личные сообщения");
    text(el("chatAvatar"), (currentChat.name || "X").charAt(0).toUpperCase());
    hide(el("emptyState")); show(el("messageArea")); show(el("sendForm"));
    el("messages").innerHTML = "";
    renderMessages(result.messages || [], false);
    if (canLoadMore) show(el("loadOlderButton")); else hide(el("loadOlderButton"));
    el("messenger").className = "messenger chat-open";
    renderChatList();
    scrollBottom();
    refreshLists();
  }
  function renderMessages(messages, prepend) {
    var container = el("messages"), html = "", i, m, node;
    for (i = 0; i < messages.length; i++) {
      m = messages[i];
      html += messageHtml(m);
    }
    if (prepend) {
      var oldHeight = el("messageArea").scrollHeight;
      container.innerHTML = html + container.innerHTML;
      el("messageArea").scrollTop = el("messageArea").scrollHeight - oldHeight;
    } else container.innerHTML += html;
    if (messages.length) oldestMessageId = messages[0].id;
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
    input.value = "";
    request("send", { chatId: chatId, text: value }).then(function (result) {
      if (currentChat && currentChat.id === chatId && result.message) { renderMessages([result.message], false); scrollBottom(); }
    }).catch(function (e) { showError(e); input.value = value; });
    return false;
  }
  function loadOlder() {
    if (!currentChat || !oldestMessageId) return;
    el("loadOlderButton").disabled = true;
    request("history", { chatId: currentChat.id, before: oldestMessageId }).then(function (result) {
      canLoadMore = !!result.more; renderMessages(result.messages || [], true);
      if (!canLoadMore) hide(el("loadOlderButton"));
      el("loadOlderButton").disabled = false;
    }).catch(function (e) { el("loadOlderButton").disabled = false; showError(e); });
  }
  function handleEvent(data) {
    if (data.type === "message") {
      if (currentChat && data.message && data.message.chatId === currentChat.id) {
        renderMessages([data.message], false);
        scrollBottom();
        request("open", { chatId: currentChat.id }).then(function () { refreshLists(); }).catch(function () {});
      } else refreshLists();
    } else if (data.type === "invited" || data.type === "group_event" || data.type === "left") {
      refreshLists();
      if (data.type === "left" && currentChat && currentChat.id === data.chatId) closeChat();
    } else if (data.type === "kicked") {
      token = ""; try { window.localStorage.removeItem("avorerxml-token"); } catch (e) {}
      show(el("loginScreen")); hide(el("messenger")); text(el("loginError"), "Сессия завершена. Войдите снова.");
    } else if (data.type === "renamed") {
      if (data.from === myLogin) myLogin = data.to;
      refreshLists();
    } else if (data.type === "chat_deleted") {
      if (currentChat && currentChat.id === data.chatId) closeChat();
      refreshLists();
    }
  }
  function closeChat() {
    currentChat = null; el("messenger").className = "messenger";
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
  function chatInfoModal() {
    if (!currentChat) return;
    var html = '<h3>' + escapeHtml(currentChat.name) + '</h3>';
    if (currentChat.type === "group") {
      html += '<button id="inviteMember" class="modal-action" type="button">Пригласить участника</button><button id="showMembers" class="modal-action" type="button">Список участников</button><button id="leaveGroup" class="modal-action" type="button">Покинуть группу</button>';
    } else html += '<p class="muted">Личный диалог</p><button id="deleteDialog" class="modal-action" type="button" style="color:#d64b4b">Удалить переписку у обоих</button>';
    openModal(html);
    if (currentChat.type === "group") {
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
      var html = '<h3>Участники</h3>', i, m;
      for (i = 0; i < (result.members || []).length; i++) {
        m = result.members[i]; html += '<div class="member-line">' + escapeHtml(m.login) + (m.online ? ' · <span style="color:#36b779">в сети</span>' : '') + '</div>';
      }
      openModal(html);
    }).catch(showError);
  }
  function showToast(message) { openModal('<p>' + escapeHtml(message) + '</p><button id="toastOk" class="primary-button full" type="button">ОК</button>'); el("toastOk").onclick = closeModal; }
  function settingsModal() {
    openModal('<h3>Настройки</h3><button id="themeToggle" class="modal-action" type="button">Переключить светлую / тёмную тему</button><button id="logoutButton" class="modal-action" type="button">Выйти из аккаунта</button><p class="muted">AVORERXML · Blue</p>');
    el("themeToggle").onclick = function () {
      if (document.body.className.indexOf("dark") >= 0) document.body.className = document.body.className.replace("dark", "");
      else document.body.className += " dark";
      try { window.localStorage.setItem("avorerxml-theme", document.body.className.indexOf("dark") >= 0 ? "dark" : "light"); } catch (e) {}
    };
    el("logoutButton").onclick = function () {
      request("logout", {}).then(function () {}).catch(function () {});
      token = ""; try { window.localStorage.removeItem("avorerxml-token"); } catch (e) {}
      closeModal(); closeChat(); show(el("loginScreen")); hide(el("messenger"));
    };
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
  el("settingsButton").onclick = settingsModal;
  el("modalClose").onclick = closeModal;
  el("backButton").onclick = closeChat;
  el("menuButton").onclick = settingsModal;
  el("searchInput").onkeyup = function () { currentFilter = this.value; renderChatList(); };
  var tabs = document.getElementsByClassName("tab"), ti;
  for (ti = 0; ti < tabs.length; ti++) tabs[ti].onclick = function () {
    var j; for (j = 0; j < tabs.length; j++) tabs[j].className = "tab";
    this.className = "tab active"; activeTab = this.getAttribute("data-tab"); renderChatList();
  };
  try {
    token = window.localStorage.getItem("avorerxml-token") || "";
    if (window.localStorage.getItem("avorerxml-theme") === "dark") document.body.className += " dark";
  } catch (e) {}
  connect();
}());
