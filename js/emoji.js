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
    var MAX_LEN = 2000, panelH = 300, RECENT_MAX = 19;
    var touch = ("ontouchstart" in window) || (window.navigator.maxTouchPoints > 0);
    var hoverMq = window.matchMedia ? window.matchMedia("(hover: hover) and (pointer: fine)") : null;
    var chatPanel = form.parentNode, shell = chatPanel.parentNode;
    // mode: phone — панель под полем ввода; pop — всплывающее окно по наведению (ПК); side — колонка справа со сдвигом чата (ПК)
    var mode = "phone", open = false, tab = "e", sel = { s: null, e: null }, st = null, scrollTop = { s: 0, e: 0 };
    var loadedAt = 0, loading = false, serial = 0, hoverTimer = null, scrollTimer = null;
    var sections = [], active = -1, jumpUntil = 0, recent = [], byId = {}, recentGrid = null;

    function make(tag, cls) { var n = document.createElement(tag); if (cls) n.className = cls; return n; }
    function svg(path, size) { size = size || 26; return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + path + "</svg>"; }
    function desktop() { return !!(hoverMq && hoverMq.matches) && (window.innerWidth || 0) >= 900; }
    var SMILE = svg('<circle cx="12" cy="12" r="9.2"/><path d="M8 14.2c1 1.4 2.4 2.1 4 2.1s3-.7 4-2.1"/><circle cx="9" cy="9.7" r=".6" fill="currentColor"/><circle cx="15" cy="9.7" r=".6" fill="currentColor"/>');
    var KEYS = svg('<rect x="2.5" y="5.5" width="19" height="13" rx="2.5"/><path d="M6 9.5h.01M9.5 9.5h.01M13 9.5h.01M16.5 9.5h.01M6 13h.01M18 13h.01M9 15.5h6"/>');
    var BACK = svg('<path d="M21 5H9l-6 7 6 7h12a1 1 0 001-1V6a1 1 0 00-1-1z"/><path d="M17 9.5l-5 5M12 9.5l5 5"/>');
    var CLOCK = svg('<circle cx="12" cy="12" r="10"/><path d="M12 6.500v5.500l4 2.400"/>', 24);
    var GEAR = svg('<circle cx="12" cy="12" r="3"/><path d="M19.400 15a1.650 1.650 0 00.330 1.820l.060.060a2 2 0 11-2.830 2.830l-.060-.060a1.650 1.650 0 00-1.820-.330 1.650 1.650 0 00-1 1.510V21a2 2 0 11-4 0v-.090A1.650 1.650 0 009 19.400a1.650 1.650 0 00-1.820.330l-.060.060a2 2 0 11-2.830-2.830l.060-.060a1.650 1.650 0 00.330-1.820 1.650 1.650 0 00-1.510-1H3a2 2 0 110-4h.090A1.650 1.650 0 004.600 9a1.650 1.650 0 00-.330-1.820l-.060-.060a2 2 0 112.830-2.830l.060.060a1.650 1.650 0 001.820.330H9a1.650 1.650 0 001-1.510V3a2 2 0 114 0v.090a1.650 1.650 0 001 1.510 1.650 1.650 0 001.820-.330l.060-.060a2 2 0 112.830 2.830l-.060.060a1.650 1.650 0 00-.330 1.820V9a1.650 1.650 0 001.510 1H21a2 2 0 110 4h-.090a1.650 1.650 0 00-1.510 1z"/>', 24);

    // кнопка внутри поля ввода, у его правого края; при открытой панели на телефоне превращается в «клавиатуру»
    var button = make("button", "icon-button emoji-button");
    button.type = "button";
    button.setAttribute("aria-label", "Смайлы и стикеры");
    button.innerHTML = SMILE;
    var field = input.parentNode;                      // .composer-field из index.html, там же скрепка
    field.appendChild(button);

    // панель: вкладки (ПК, сверху), полоса паков (телефон — сверху, ПК — снизу), две прокручиваемые вкладки, «пилюля» и «стереть» (телефон)
    var panel = make("div", "emoji-panel mode-phone tab-e hidden");
    var stView = make("div", "sp-view sp-stickers"), emView = make("div", "sp-view sp-emoji");
    var tabs = make("div", "sp-tabs"), bar = make("div", "sp-bar"), barIn = make("div", "sp-bar-in");
    var sw = make("div", "sp-switch"), pill = make("div", "sp-pill"), erase = make("button", "sp-erase"), segs = [];
    function seg(parent, cls, t, label) {
      var b = make("button", cls); b.type = "button"; b.setAttribute("data-tab", t); b.appendChild(document.createTextNode(label));
      parent.appendChild(b); segs.push(b); return b;
    }
    seg(tabs, "sp-tab", "e", "Эмодзи"); seg(tabs, "sp-tab", "s", "Стикеры");
    seg(pill, "sp-seg", "s", "Стикеры"); seg(pill, "sp-seg", "e", "Эмодзи");
    sw.appendChild(pill);
    erase.type = "button"; erase.setAttribute("aria-label", "Стереть"); erase.setAttribute("data-act", "erase"); erase.innerHTML = BACK;
    var gear = make("button", "sp-bi sp-gear"); gear.type = "button"; gear.setAttribute("aria-label", "Управление стикерами"); gear.setAttribute("data-act", "manage"); gear.innerHTML = GEAR;
    bar.appendChild(gear); bar.appendChild(barIn);                // шестерёнка закреплена слева и не прокручивается вместе с паками
    panel.appendChild(tabs); panel.appendChild(stView); panel.appendChild(emView); panel.appendChild(bar); panel.appendChild(sw); panel.appendChild(erase);
    chatPanel.appendChild(panel);
    if (window.AvorerStickers && window.AvorerStickers.watch) { window.AvorerStickers.watch(stView); window.AvorerStickers.watch(barIn); }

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
    function refit() { try { window.dispatchEvent(new Event("resize")); } catch (e) {} }   // чат при сдвиге пересчитывает ширину
    function setBody(on) { chatPanel.style.right = on ? "300px" : ""; }   // боковая колонка сдвигает чат (без классов на body: их читает переключатель тем)
    function paint() {
      var visible = open;
      panel.className = "emoji-panel mode-" + mode + " tab-" + tab + (st ? " has-st" : "") + (visible ? "" : " hidden");
      for (var n = 0; n < segs.length; n++) {
        var on = segs[n].getAttribute("data-tab") === tab;
        segs[n].className = segs[n].className.replace(/\s*\bon\b/, "") + (on ? " on" : "");
      }
      button.className = "icon-button emoji-button" + (visible && mode !== "pop" ? " active" : "");
      button.innerHTML = visible && mode === "phone" && touch ? KEYS : SMILE;
      (tab === "s" ? stView : emView).scrollTop = scrollTop[tab];
    }
    function place(newMode) {                              // панель живёт либо в чате, либо рядом с ним (боковая колонка)
      mode = newMode;
      var parent = mode === "side" ? shell : chatPanel;
      if (panel.parentNode !== parent) parent.appendChild(panel);
      panel.style.height = ""; panel.style.bottom = "";
      setBody(open && mode === "side");
    }
    function setTab(t) {
      if (t === tab) return;
      scrollTop[tab] = (tab === "s" ? stView : emView).scrollTop;
      tab = t; paint();
      if (tab === "s") loadStickers();
    }
    function show(newMode) {
      if (hoverTimer) { window.clearTimeout(hoverTimer); hoverTimer = null; }
      var was = open;
      open = true; place(newMode);
      if (newMode === "phone") panelH = Math.max(240, Math.min(340, Math.round((window.innerHeight || 600) * 0.42)));
      paint();
      if (tab === "s") loadStickers();
      relayout();
      if (!was || newMode === "side") refit();
    }
    function hide() {
      if (!open) return;
      var wasSide = mode === "side";
      scrollTop[tab] = (tab === "s" ? stView : emView).scrollTop;
      open = false; setBody(false); paint(); relayout();
      if (wasSide) refit();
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
        var m = /(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S])\uFE0F?$/.exec(v.slice(0, s));
        if (!m) return;
        s -= m[0].length;
      }
      input.value = v.slice(0, s) + v.slice(e);
      sel.s = sel.e = s;
      if (!touch) { try { input.focus(); } catch (x) {} }
      try { input.setSelectionRange(s, s); } catch (x2) {}
      relayout();
    }

    // ---- вкладка «Стикеры»: «Недавние», затем наборы по порядку; полоса паков для быстрого перехода ----
    // плитка вместо первого стикера: открывает окно привязки Telegram и добавления набора
    var ADD_TILE = '<button type="button" class="sp-tile sp-add" data-act="import" aria-label="Добавить стикерпак"><span class="sp-add-in">' +
      svg('<path d="M12 5v14M5 12h14"/>', 26).replace('stroke-width="1.8"', 'stroke-width="2.2"') +
      '<span>Добавить стикерпак</span></span></button>';
    function note(text) { return '<div class="sp-note">' + text + "</div>"; }
    function tileHtml(item) {
      byId[item.id] = item;
      return '<button type="button" class="sp-tile" data-sid="' + Number(item.id) + '" aria-label="Отправить стикер">' + st.html(item, true) + "</button>";
    }
    function renderRecent() {
      if (!recentGrid) return;
      var out = ADD_TILE, n;
      for (n = 0; n < recent.length && n < RECENT_MAX; n++) out += tileHtml(recent[n]);
      recentGrid.innerHTML = out;
    }
    function pushRecent(id) {                              // отправленный стикер сразу встаёт первым в «Недавних»
      var item = byId[id], next = [], n;
      if (!item) return;
      next.push(item);
      for (n = 0; n < recent.length; n++) if (recent[n].id !== id) next.push(recent[n]);
      recent = next.slice(0, RECENT_MAX);
      renderRecent();
    }
    function setGear(on) { bar.className = bar.className.replace(/\s*\bhas-gear\b/, "") + (on ? " has-gear" : ""); }
    function barItem(label, inner, jump) {
      var b = make("button", "sp-bi"); b.type = "button"; b.setAttribute("aria-label", label);
      b.setAttribute(jump === "manage" ? "data-act" : "data-jump", jump); b.innerHTML = inner;
      barIn.appendChild(b); return b;
    }
    function markActive(index) {
      if (index === active) return;
      active = index;
      var items = barIn.getElementsByClassName("sp-bi"), n, target = null;
      for (n = 0; n < items.length; n++) {
        var on = items[n].getAttribute("data-jump") === String(index);
        items[n].className = items[n].className.replace(/\s*\bon\b/, "") + (on ? " on" : "");
        if (on) target = items[n];
      }
      if (target) {                                        // полоса паков прокручивается так, чтобы активный пак был виден
        if (target.offsetLeft < barIn.scrollLeft) barIn.scrollLeft = target.offsetLeft - 8;
        else if (target.offsetLeft + target.offsetWidth > barIn.scrollLeft + barIn.clientWidth) barIn.scrollLeft = target.offsetLeft + target.offsetWidth - barIn.clientWidth + 8;
      }
    }
    function onStickerScroll() {
      if (scrollTimer || (+new Date()) < jumpUntil) return;      // сразу после нажатия на пак подсветка не пересчитывается (последний пак может не доехать до верха)
      scrollTimer = window.setTimeout(function () {
        scrollTimer = null;
        var top = stView.scrollTop + 24, n, found = 0;
        for (n = 0; n < sections.length; n++) if (sections[n].head.offsetTop <= top) found = n;
        markActive(found);
      }, 80);
    }
    stView.addEventListener("scroll", onStickerScroll, false);
    function jump(index) {
      var section = sections[index];
      if (!section) return;
      jumpUntil = (+new Date()) + 600;
      stView.scrollTop = Math.max(0, section.head.offsetTop - 2);
      markActive(index);
    }
    function loadStickers() {
      if (!st || loading || loadedAt) return;
      loading = true; loadedAt = 1;
      var mine = ++serial, sets = [];
      stView.innerHTML = note("Загрузка…"); barIn.innerHTML = ""; sections = []; active = -1; recentGrid = null; recent = [];
      function fail() {
        if (mine !== serial) return;
        loading = false; loadedAt = 0;
        stView.innerHTML = note("Не удалось загрузить стикеры. Откройте вкладку ещё раз.");
      }
      function pageSets(after) {
        return st.library({ after: after }).then(function (r) {
          if (mine !== serial) return;
          for (var n = 0; n < r.items.length; n++) sets.push(r.items[n]);
          if (r.next !== null) return pageSets(r.next);
        });
      }
      function pageItems(grid, thumb, set, after) {
        return st.library({ setId: set.id, after: after }).then(function (r) {
          if (mine !== serial) return;
          var out = "", n;
          for (n = 0; n < r.items.length; n++) out += tileHtml(r.items[n]);
          if (!after && r.items.length) thumb.innerHTML = st.html(r.items[0]);           // первый стикер пака — его значок в полосе
          grid.insertAdjacentHTML("beforeend", out);
          if (r.next !== null) return pageItems(grid, thumb, set, r.next);
        });
      }
      var recentLoad = st.recent ? st.recent().then(function (r) { return r.items; }, function () { return []; }) : Promise.resolve([]);
      Promise.all([pageSets(0), recentLoad]).then(function (done) {
        if (mine !== serial) return;
        recent = done[1] || [];
        stView.innerHTML = "";
        setGear(!!st.manageOpen);
        var n;
        function section(title, key) {
          var head = make("div", "sp-title"), grid = make("div", "sp-tiles");
          head.appendChild(document.createTextNode(title));
          stView.appendChild(head); stView.appendChild(grid);
          sections.push({ head: head, grid: grid, key: key });
          return grid;
        }
        recentGrid = section("Недавние", "r");
        barItem("Недавние", CLOCK, "0");
        renderRecent();
        var chain = Promise.resolve();
        function addSet(set) {
          var grid = section(set.title, set.id), thumb, b = barItem(set.title, '<span class="sp-ph"></span>', String(sections.length - 1));
          thumb = b;
          chain = chain.then(function () { return pageItems(grid, thumb, set, 0); });
        }
        for (n = 0; n < sets.length; n++) addSet(sets[n]);
        markActive(0);
        return chain.then(function () { if (mine === serial) loading = false; });
      }).catch(fail);
    }

    panel.onclick = function (event) {
      var n = event.target || event.srcElement, a;
      while (n && n !== panel) {
        if (n.getAttribute && (n.getAttribute("data-e") || n.getAttribute("data-tab") || n.getAttribute("data-sid") || n.getAttribute("data-act") || n.getAttribute("data-jump") !== null)) break;
        n = n.parentNode;
      }
      if (!n || n === panel) return;
      if ((a = n.getAttribute("data-tab"))) setTab(a);
      else if ((a = n.getAttribute("data-sid"))) { if (st) { st.send(Number(a)); pushRecent(Number(a)); } }
      else if ((a = n.getAttribute("data-jump")) !== null) jump(Number(a));
      else if ((a = n.getAttribute("data-act"))) { if (a === "erase") erasePrev(); else if (a === "manage") { if (st && st.manageOpen) st.manageOpen(); } else if (st) st.importOpen(); }
      else insert(n.getAttribute("data-e"));
    };
    // на компьютере нажатие по панели не должно забирать фокус у поля ввода
    panel.onmousedown = button.onmousedown = function (event) { if (event.preventDefault && event.target.tagName !== "INPUT") event.preventDefault(); };
    // колесо мыши над полосой паков листает её вбок
    bar.addEventListener("wheel", function (event) { if (event.deltaY) { barIn.scrollLeft += event.deltaY; event.preventDefault(); } }, false);

    button.onclick = function () {
      if (desktop()) {                                     // ПК: клик — боковая колонка со сдвигом чата (повторный — закрывает)
        if (open && mode === "side") hide(); else show("side");
        return;
      }
      if (open && touch) { hide(); try { input.focus(); } catch (e) {} return; }   // «клавиатура»: панель уходит, поле получает фокус
      if (!open && touch) { remember(); try { input.blur(); } catch (e2) {} }      // клавиатура уступает место панели
      if (open) hide(); else show("phone");
    };
    // ПК: наведение на значок открывает всплывающее окно без сдвига чата, уход курсора закрывает
    function leave() { if (mode !== "pop" || !open) return; if (hoverTimer) window.clearTimeout(hoverTimer); hoverTimer = window.setTimeout(function () { hoverTimer = null; if (mode === "pop") hide(); }, 350); }
    function enter() { if (hoverTimer) { window.clearTimeout(hoverTimer); hoverTimer = null; } }
    button.addEventListener("mouseenter", function () { if (desktop() && !open) show("pop"); else enter(); }, false);
    button.addEventListener("mouseleave", leave, false);
    panel.addEventListener("mouseenter", enter, false);
    panel.addEventListener("mouseleave", leave, false);
    // телефон: свайп по панели влево/вправо переключает «Стикеры» и «Эмодзи» (полоса паков листается сама)
    var swipe = null;
    panel.addEventListener("touchstart", function (event) {
      var t = event.touches && event.touches[0], n = event.target;
      swipe = null;
      if (!t || mode !== "phone" || !st || event.touches.length !== 1) return;
      while (n && n !== panel) { if (n === bar) return; n = n.parentNode; }
      swipe = { x: t.clientX, y: t.clientY };
    }, false);
    panel.addEventListener("touchend", function (event) {
      var t = event.changedTouches && event.changedTouches[0], dx, dy;
      if (!swipe || !t) return;
      dx = t.clientX - swipe.x; dy = t.clientY - swipe.y; swipe = null;
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 2) return;
      if (dx < 0 && tab === "s") setTab("e");
      else if (dx > 0 && tab === "e") setTab("s");
    }, false);
    panel.addEventListener("touchcancel", function () { swipe = null; }, false);
    // телефон: прокрутка чата или нажатие на него (мимо клавиатуры и панели) убирает панель и клавиатуру
    var chatArea = document.getElementById("messageArea");
    function dismiss() {
      if (!touch || desktop()) return;
      if (open && mode === "phone") hide();
      try { if (document.activeElement === input) input.blur(); } catch (e3) {}
    }
    if (chatArea) { chatArea.addEventListener("touchmove", dismiss, false); chatArea.addEventListener("click", dismiss, false); }
    // на телефоне при касании поля поднимается клавиатура — панель прячем, иначе она окажется под ней
    input.addEventListener("focus", function () { if (touch && open && mode === "phone") hide(); }, false);

    window.AvorerEmoji = {
      height: function () { return open && mode === "phone" ? panelH : 0; },
      layout: function (composerHeight) {
        if (mode === "phone") { panel.style.height = panelH + "px"; panel.style.bottom = composerHeight + "px"; }
        else if (mode === "pop") { panel.style.height = ""; panel.style.bottom = (composerHeight + 8) + "px"; }
      },
      close: function () { if (mode !== "side") hide(); },   // боковая колонка остаётся открытой, пока её не закроют значком
      // набор стикеров приходит из app.js после входа; null — выход из аккаунта или стикеры недоступны
      setStickers: function (api) {
        serial++; loading = false; loadedAt = 0; st = api || null; setGear(false); stView.innerHTML = ""; barIn.innerHTML = ""; sections = []; recent = []; recentGrid = null;
        tab = st ? "s" : "e"; scrollTop.s = scrollTop.e = 0; paint();
        if (open && tab === "s") loadStickers();
      },
      // после импорта из Telegram, смены порядка или удаления наборы перечитываются при следующем открытии вкладки
      refreshStickers: function () {
        if (!st) return;
        serial++; loading = false; loadedAt = 0; stView.innerHTML = ""; barIn.innerHTML = ""; sections = []; recentGrid = null; scrollTop.s = 0;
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
    paint();
  } catch (err) { /* смайлы — необязательная функция */ }
}());
