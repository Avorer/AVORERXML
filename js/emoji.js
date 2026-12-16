/* Панель «Стикеры / Эмодзи» для AVORERXML (как в Telegram, без поиска). Только клиент: смайл — обычный Unicode-текст, сервер не меняется.
   Набор — «базовые» системные смайлы (Unicode 6.x), которые есть на iOS 9 (iPad 2/3), Android, Windows и macOS.
   Без ZWJ-последовательностей, оттенков кожи и новых символов: на старых устройствах они превращаются в квадратики.
   ES5, без шаблонных строк, стрелочных функций, Array.from и CSS Grid. Всё в try/catch: если что-то не сработает,
   мессенджер останется как был, просто без кнопки смайлов. */
(function () {
  "use strict";
  try {
    var input = document.getElementById("messageInput");
    var form = document.getElementById("sendForm");
    if (!input || !form || !form.parentNode) return;

    var V = "\uFE0F"; // выбор «цветной» формы для символов, которые по умолчанию текстовые
    var GROUPS = [
      { title: "Смайлы", items:
        "😀 😁 😂 😃 😄 😅 😆 😉 😊 😋 😎 😍 😘 😗 😙 😚 😇 😐 😑 😶 😏 😣 😥 😮 😯 😪 😫 😴 😌 😛 😜 😝 😒 😓 😔 😕 😲 😷 😖 😞 😟 😤 😢 😭 😦 😧 😨 😩 😬 😰 😱 😳 😵 😡 😠 😈 👿 💀 👻 👽 💩 🙈 🙉 🙊 😺 😸 😹 😻 😼 😽 🙀 😿 😾 ☺" + V },
      { title: "Люди и жесты", items:
        "👍 👎 👌 ✌" + V + " ✊ ✋ 👊 👏 🙌 👐 🙏 👋 💪 👈 👉 👆 👇 ☝" + V + " 🙋 🙆 🙅 🙇 🙍 🙎 💁 💃 👯 👀 👂 👃 👄 👅 👶 👦 👧 👨 👩 👴 👵 👮 👷 👸 🎅" },
      { title: "Символы", items:
        "❤" + V + " 💔 💕 💖 💗 💘 💙 💚 💛 💜 💝 💞 💟 💋 💯 💢 💥 💫 💤 💦 💨 ✨ ⭐ 🌟 🔥 🎉 🎊 🎁 ✅ ❌ ❓ ❗ ⚠" + V + " ➕ ➖ ✔" + V + " ⭕ 🔔 🔞 ♻" + V + " ➡" + V + " ⬅" + V + " ⬆" + V + " ⬇" + V },
      { title: "Природа", items:
        "🐶 🐱 🐭 🐹 🐰 🐻 🐼 🐨 🐯 🐮 🐷 🐸 🐵 🐔 🐧 🐦 🐤 🐺 🐴 🐝 🐛 🐌 🐞 🐜 🐢 🐍 🐙 🐠 🐟 🐬 🐳 🐘 🌹 🌸 🌻 🌷 🌱 🌴 🍀 🍁 🌈 ☀" + V + " ⛅ ☁" + V + " ☔ ⚡ ❄" + V + " 🌙 🌍" },
      { title: "Еда и предметы", items:
        "🍎 🍊 🍋 🍌 🍉 🍇 🍓 🍒 🍑 🍍 🍅 🍞 🍕 🍔 🍟 🍗 🍖 🍝 🍣 🍦 🍩 🍪 🍫 🍰 🎂 🍭 ☕ 🍵 🍺 🍻 🍷 🍸 ⚽ 🏀 🏈 ⚾ 🎾 🎮 🎯 🎵 🎶 🎤 🎧 🎬 🚗 🚕 🚌 ✈" + V + " 🚀 🏠 🏫 📱 ☎" + V + " 💻 📷 📺 💡 🔑 🔒 📌 📎 ✏" + V + " 📚 💰 ⏰ ⌚" }
    ];
    var MAX_LEN = 2000, panelH = 300;
    var touch = ("ontouchstart" in window) || (window.navigator.maxTouchPoints > 0);
    var open = false, tab = "e", sel = { s: null, e: null }, st = null, scrollTop = { s: 0, e: 0 };
    var loadedAt = 0, loading = false, serial = 0;

    function make(tag, cls) { var n = document.createElement(tag); if (cls) n.className = cls; return n; }
    function svg(path) { return '<svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + path + "</svg>"; }
    var SMILE = svg('<circle cx="12" cy="12" r="9.2"/><path d="M8 14.2c1 1.4 2.4 2.1 4 2.1s3-.7 4-2.1"/><circle cx="9" cy="9.7" r=".6" fill="currentColor"/><circle cx="15" cy="9.7" r=".6" fill="currentColor"/>');
    var KEYS = svg('<rect x="2.5" y="5.5" width="19" height="13" rx="2.5"/><path d="M6 9.5h.01M9.5 9.5h.01M13 9.5h.01M16.5 9.5h.01M6 13h.01M18 13h.01M9 15.5h6"/>');
    var BACK = svg('<path d="M9 5h11a1.5 1.5 0 011.5 1.5v11A1.5 1.5 0 0120 19H9l-6.500-7z"/><path d="M13 9.500l5 5M18 9.500l-5 5"/>');

    // кнопка внутри поля ввода, у его правого края; при открытой панели на телефоне превращается в «клавиатуру»
    var button = make("button", "icon-button emoji-button");
    button.type = "button";
    button.setAttribute("aria-label", "Смайлы и стикеры");
    button.innerHTML = SMILE;
    var field = input.parentNode;                      // .composer-field из index.html, там же скрепка
    field.appendChild(button);

    // сама панель: две вкладки (каждая со своей прокруткой), «пилюля» переключения и «стереть»
    var panel = make("div", "emoji-panel hidden");
    var stView = make("div", "sp-view hidden"), emView = make("div", "sp-view");
    var sw = make("div", "sp-switch"), pill = make("div", "sp-pill");
    var tabS = make("button", "sp-seg"), tabE = make("button", "sp-seg on"), erase = make("button", "sp-erase");
    tabS.type = tabE.type = erase.type = "button";
    tabS.setAttribute("data-tab", "s"); tabE.setAttribute("data-tab", "e");
    tabS.appendChild(document.createTextNode("Стикеры")); tabE.appendChild(document.createTextNode("Эмодзи"));
    erase.setAttribute("aria-label", "Стереть"); erase.setAttribute("data-act", "erase"); erase.innerHTML = BACK;
    pill.appendChild(tabS); pill.appendChild(tabE); sw.appendChild(pill);
    panel.appendChild(stView); panel.appendChild(emView); panel.appendChild(sw); panel.appendChild(erase);
    form.parentNode.appendChild(panel);
    if (window.AvorerStickers && window.AvorerStickers.watch) window.AvorerStickers.watch(stView);

    // вкладка «Эмодзи»: группы подряд, у каждой название по центру
    var html = "", i, k, list;
    for (i = 0; i < GROUPS.length; i++) {
      list = GROUPS[i].items.split(" ");
      html += '<div class="sp-title">' + GROUPS[i].title + '</div><div class="emoji-cells">';
      for (k = 0; k < list.length; k++) if (list[k]) html += '<button type="button" class="emoji-cell" data-e="' + list[k] + '">' + list[k] + "</button>";
      html += "</div>";
    }
    emView.innerHTML = html;

    function remember() { try { sel.s = input.selectionStart; sel.e = input.selectionEnd; } catch (e) {} }
    var tracked = ["keyup", "mouseup", "touchend", "select", "input", "click", "blur"];
    for (i = 0; i < tracked.length; i++) input.addEventListener(tracked[i], remember, false);

    function relayout() { if (typeof input.oninput === "function") input.oninput(); }
    function paintTabs() {
      stView.className = "sp-view" + (tab === "s" ? "" : " hidden");
      emView.className = "sp-view" + (tab === "e" ? "" : " hidden");
      tabS.className = "sp-seg" + (tab === "s" ? " on" : "");
      tabE.className = "sp-seg" + (tab === "e" ? " on" : "");
      erase.className = "sp-erase" + (tab === "e" ? "" : " hidden");
      (tab === "s" ? stView : emView).scrollTop = scrollTop[tab];
    }
    function setTab(t) {
      if (t === tab) return;
      scrollTop[tab] = (tab === "s" ? stView : emView).scrollTop;
      tab = t; paintTabs();
      if (tab === "s") loadStickers();
    }
    function setOpen(on) {
      if (on === open) return;
      open = on;
      if (on) panelH = Math.max(240, Math.min(340, Math.round((window.innerHeight || 600) * 0.42)));
      panel.className = "emoji-panel" + (on ? "" : " hidden");
      button.className = "icon-button emoji-button" + (on ? " active" : "");
      button.innerHTML = on && touch ? KEYS : SMILE;
      if (on) { paintTabs(); if (tab === "s") loadStickers(); }
      relayout();
    }

    function insert(ch) {
      var v = input.value, s = sel.s, e = sel.e;
      if (s === null || s > v.length) s = v.length;
      if (e === null || e > v.length || e < s) e = s;
      if (v.length - (e - s) + ch.length > MAX_LEN) return;       // лимит поля — 2000 знаков
      input.value = v.slice(0, s) + ch + v.slice(e);
      s += ch.length; sel.s = sel.e = s;
      if (!touch) { try { input.focus(); } catch (x) {} }          // на телефоне клавиатуру не вызываем
      try { input.setSelectionRange(s, s); } catch (x2) {}
      relayout();
    }
    function erasePrev() {
      var v = input.value, s = sel.s, e = sel.e;
      if (s === null || s > v.length) s = v.length;
      if (e === null || e > v.length || e < s) e = s;
      if (e === s) {
        var m = /(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S])️?$/.exec(v.slice(0, s));
        if (!m) return;
        s -= m[0].length;
      }
      input.value = v.slice(0, s) + v.slice(e);
      sel.s = sel.e = s;
      if (!touch) { try { input.focus(); } catch (x) {} }
      try { input.setSelectionRange(s, s); } catch (x2) {}
      relayout();
    }

    // вкладка «Стикеры»: наборы по порядку, у каждого название по центру и сетка стикеров
    // плитка вместо первого стикера: открывает окно привязки Telegram и добавления набора
    var ADD_TILE = '<button type="button" class="sp-tile sp-add" data-act="import" aria-label="Добавить стикерпак"><span class="sp-add-in">' +
      '<svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>' +
      '<span>Добавить стикерпак</span></span></button>';
    function note(text) { return '<div class="sp-note">' + text + "</div>"; }
    function loadStickers() {
      if (!st || loading || loadedAt) return;
      loading = true; loadedAt = 1;
      var mine = ++serial, sets = [];
      stView.innerHTML = note("Загрузка…", false);
      function fail() {
        if (mine !== serial) return;
        loading = false; loadedAt = 0;
        stView.innerHTML = note("Не удалось загрузить стикеры. Откройте вкладку ещё раз.", false);
      }
      function pageSets(after) {
        return st.library({ after: after }).then(function (r) {
          if (mine !== serial) return;
          for (var n = 0; n < r.items.length; n++) sets.push(r.items[n]);
          if (r.next !== null) return pageSets(r.next);
        });
      }
      function pageItems(grid, set, after) {
        return st.library({ setId: set.id, after: after }).then(function (r) {
          if (mine !== serial) return;
          var out = "", n;
          for (n = 0; n < r.items.length; n++) out += '<button type="button" class="sp-tile" data-sid="' + Number(r.items[n].id) + '" aria-label="Отправить стикер">' + st.html(r.items[n]) + "</button>";
          grid.insertAdjacentHTML("beforeend", out);
          if (r.next !== null) return pageItems(grid, set, r.next);
        });
      }
      pageSets(0).then(function () {
        if (mine !== serial) return;
        if (!sets.length) { loading = false; loadedAt = 0; stView.innerHTML = '<div class="sp-tiles">' + ADD_TILE + "</div>" + note("Стикерпаков пока нет. Нажмите «Добавить стикерпак», чтобы импортировать их из Telegram."); return; }
        stView.innerHTML = "";
        var chain = Promise.resolve(), n;
        function section(set) {
          var title = make("div", "sp-title"), grid = make("div", "sp-tiles");
          title.appendChild(document.createTextNode(set.title));
          stView.appendChild(title); stView.appendChild(grid);
          if (!stView.getElementsByClassName("sp-add").length) grid.innerHTML = ADD_TILE;
          chain = chain.then(function () { return pageItems(grid, set, 0); });
        }
        for (n = 0; n < sets.length; n++) section(sets[n]);
        return chain.then(function () { if (mine === serial) loading = false; });
      }).catch(fail);
    }

    panel.onclick = function (event) {
      var n = event.target || event.srcElement, a;
      while (n && n !== panel) {
        if (n.getAttribute && (n.getAttribute("data-e") || n.getAttribute("data-tab") || n.getAttribute("data-sid") || n.getAttribute("data-act"))) break;
        n = n.parentNode;
      }
      if (!n || n === panel) return;
      if ((a = n.getAttribute("data-tab"))) setTab(a);
      else if ((a = n.getAttribute("data-sid"))) { if (st) st.send(Number(a)); }
      else if ((a = n.getAttribute("data-act"))) { if (a === "erase") erasePrev(); else if (st) st.importOpen(); }
      else insert(n.getAttribute("data-e"));
    };
    // на компьютере нажатие по панели не должно забирать фокус у поля ввода
    panel.onmousedown = button.onmousedown = function (event) { if (event.preventDefault) event.preventDefault(); };

    button.onclick = function () {
      if (open && touch) { setOpen(false); try { input.focus(); } catch (e) {} return; }   // «клавиатура»: панель уходит, поле получает фокус
      if (!open && touch) { remember(); try { input.blur(); } catch (e2) {} }              // клавиатура уступает место панели
      setOpen(!open);
    };
    // на телефоне при касании поля поднимается клавиатура — панель прячем, иначе она окажется под ней
    input.addEventListener("focus", function () { if (touch && open) setOpen(false); }, false);

    window.AvorerEmoji = {
      height: function () { return open ? panelH : 0; },
      layout: function (composerHeight) { panel.style.height = panelH + "px"; panel.style.bottom = composerHeight + "px"; },
      close: function () { setOpen(false); },
      // набор стикеров приходит из app.js после входа; null — выход из аккаунта или стикеры недоступны
      setStickers: function (api) {
        serial++; loading = false; loadedAt = 0; st = api || null; stView.innerHTML = "";
        sw.className = "sp-switch" + (st ? "" : " hidden");
        tab = st ? "s" : "e"; scrollTop.s = scrollTop.e = 0; paintTabs();
        if (open && tab === "s") loadStickers();
      },
      // после импорта из Telegram наборы перечитываются при следующем открытии вкладки
      refreshStickers: function () {
        if (!st) return;
        serial++; loading = false; loadedAt = 0; stView.innerHTML = ""; scrollTop.s = 0;
        if (open && tab === "s") loadStickers();
      },
      // страховка от артефактов отрисовки: подсказка «Сообщение» после смайлов в поле перестраивается заново
      repaint: function () {
        try {
          var hint = input.getAttribute("placeholder") || "Сообщение";
          input.removeAttribute("placeholder");
          void input.offsetWidth;
          input.setAttribute("placeholder", hint);
        } catch (e) {}
      }
    };
    sw.className = "sp-switch hidden";   // пока не знаем, доступны ли стикеры
  } catch (err) { /* смайлы — необязательная функция */ }
}());
