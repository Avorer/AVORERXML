/* Панель смайлов для AVORERXML. Только клиент: смайл — обычный Unicode-текст, сервер не меняется.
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
      { icon: "😀", items:
        "😀 😁 😂 😃 😄 😅 😆 😉 😊 😋 😎 😍 😘 😗 😙 😚 😇 😐 😑 😶 😏 😣 😥 😮 😯 😪 😫 😴 😌 😛 😜 😝 😒 😓 😔 😕 😲 😷 😖 😞 😟 😤 😢 😭 😦 😧 😨 😩 😬 😰 😱 😳 😵 😡 😠 😈 👿 💀 👻 👽 💩 🙈 🙉 🙊 😺 😸 😹 😻 😼 😽 🙀 😿 😾 ☺" + V },
      { icon: "👍", items:
        "👍 👎 👌 ✌" + V + " ✊ ✋ 👊 👏 🙌 👐 🙏 👋 💪 👈 👉 👆 👇 ☝" + V + " 🙋 🙆 🙅 🙇 🙍 🙎 💁 💃 👯 👀 👂 👃 👄 👅 👶 👦 👧 👨 👩 👴 👵 👮 👷 👸 🎅" },
      { icon: "❤" + V, items:
        "❤" + V + " 💔 💕 💖 💗 💘 💙 💚 💛 💜 💝 💞 💟 💋 💯 💢 💥 💫 💤 💦 💨 ✨ ⭐ 🌟 🔥 🎉 🎊 🎁 ✅ ❌ ❓ ❗ ⚠" + V + " ➕ ➖ ✔" + V + " ⭕ 🔔 🔞 ♻" + V + " ➡" + V + " ⬅" + V + " ⬆" + V + " ⬇" + V },
      { icon: "🐶", items:
        "🐶 🐱 🐭 🐹 🐰 🐻 🐼 🐨 🐯 🐮 🐷 🐸 🐵 🐔 🐧 🐦 🐤 🐺 🐴 🐝 🐛 🐌 🐞 🐜 🐢 🐍 🐙 🐠 🐟 🐬 🐳 🐘 🌹 🌸 🌻 🌷 🌱 🌴 🍀 🍁 🌈 ☀" + V + " ⛅ ☁" + V + " ☔ ⚡ ❄" + V + " 🌙 🌍" },
      { icon: "🍕", items:
        "🍎 🍊 🍋 🍌 🍉 🍇 🍓 🍒 🍑 🍍 🍅 🍞 🍕 🍔 🍟 🍗 🍖 🍝 🍣 🍦 🍩 🍪 🍫 🍰 🎂 🍭 ☕ 🍵 🍺 🍻 🍷 🍸 ⚽ 🏀 🏈 ⚾ 🎾 🎮 🎯 🎵 🎶 🎤 🎧 🎬 🚗 🚕 🚌 ✈" + V + " 🚀 🏠 🏫 📱 ☎" + V + " 💻 📷 📺 💡 🔑 🔒 📌 📎 ✏" + V + " 📚 💰 ⏰ ⌚" }
    ];
    var PANEL_H = 232, TAB_H = 42, MAX_LEN = 2000;
    var touch = ("ontouchstart" in window) || (window.navigator.maxTouchPoints > 0);
    var open = false, group = 0, sel = { s: null, e: null };

    function make(tag, cls) { var n = document.createElement(tag); if (cls) n.className = cls; return n; }

    // кнопка рядом с «Отправить»
    var button = make("button", "icon-button emoji-button");
    button.type = "button";
    button.setAttribute("aria-label", "Смайлы");
    button.innerHTML = '<svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.2"/><path d="M8 14.2c1 1.4 2.4 2.1 4 2.1s3-.7 4-2.1"/><circle cx="9" cy="9.7" r=".6" fill="currentColor"/><circle cx="15" cy="9.7" r=".6" fill="currentColor"/></svg>';
    // кнопка живёт внутри поля ввода, у его правого края: поле и кнопка остаются рядом при любой ширине экрана
    var field = input.parentNode;                      // .composer-field из index.html, там же скрепка
    field.appendChild(button);

    // сама панель: вкладки + прокручиваемая сетка
    var panel = make("div", "emoji-panel hidden");
    var tabs = make("div", "emoji-tabs"), grid = make("div", "emoji-grid"), cells = make("div", "emoji-cells");
    grid.appendChild(cells); panel.appendChild(tabs); panel.appendChild(grid);
    form.parentNode.appendChild(panel);

    var tabNodes = [], i;
    for (i = 0; i < GROUPS.length; i++) {
      var tab = make("button", "emoji-tab" + (i === 0 ? " active" : ""));
      tab.type = "button"; tab.setAttribute("data-group", String(i)); tab.appendChild(document.createTextNode(GROUPS[i].icon));
      tabs.appendChild(tab); tabNodes.push(tab);
    }
    function fill(n) {
      var list = GROUPS[n].items.split(" "), html = "", k;
      for (k = 0; k < list.length; k++) if (list[k]) html += '<button type="button" class="emoji-cell" data-e="' + list[k] + '">' + list[k] + "</button>";
      cells.innerHTML = html; grid.scrollTop = 0; group = n;
      for (k = 0; k < tabNodes.length; k++) tabNodes[k].className = "emoji-tab" + (k === n ? " active" : "");
    }
    fill(0);

    function remember() { try { sel.s = input.selectionStart; sel.e = input.selectionEnd; } catch (e) {} }
    var tracked = ["keyup", "mouseup", "touchend", "select", "input", "click", "blur"];
    for (i = 0; i < tracked.length; i++) input.addEventListener(tracked[i], remember, false);

    function relayout() { if (typeof input.oninput === "function") input.oninput(); }
    function setOpen(on) {
      if (on === open) return;
      open = on;
      panel.className = "emoji-panel" + (on ? "" : " hidden");
      button.className = "icon-button emoji-button" + (on ? " active" : "");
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

    panel.onclick = function (event) {
      var n = event.target || event.srcElement;
      while (n && n !== panel && !(n.getAttribute && (n.getAttribute("data-e") || n.getAttribute("data-group")))) n = n.parentNode;
      if (!n || n === panel) return;
      var g = n.getAttribute("data-group");
      if (g !== null) fill(parseInt(g, 10)); else insert(n.getAttribute("data-e"));
    };
    // на компьютере нажатие по панели не должно забирать фокус у поля ввода
    panel.onmousedown = button.onmousedown = function (event) { if (event.preventDefault) event.preventDefault(); };

    button.onclick = function () {
      if (!open && touch) { remember(); try { input.blur(); } catch (e) {} }   // клавиатура уступает место панели
      setOpen(!open);
    };
    // на телефоне при касании поля поднимается клавиатура — панель прячем, иначе она окажется под ней
    input.addEventListener("focus", function () { if (touch && open) setOpen(false); }, false);

    window.AvorerEmoji = {
      height: function () { return open ? PANEL_H : 0; },
      layout: function (composerHeight) { panel.style.height = PANEL_H + "px"; panel.style.bottom = composerHeight + "px"; grid.style.top = TAB_H + "px"; },
      close: function () { setOpen(false); },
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
  } catch (err) { /* смайлы — необязательная функция */ }
}());
