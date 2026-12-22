/* Окно «Отправить как файл» (как в Telegram): список выбранных файлов, группировка, подпись со смайлом.
   Кнопки: «Добавить», «Отмена», «Отправить». ES5. */
(function () {
  "use strict";
  var layer = null, files = [], group = true, picker = null;
  var EMOJI = ["😀", "😁", "😂", "🙂", "😉", "😍", "😘", "😎", "🤔", "😢", "😡", "👍", "👎", "👏", "🙏", "👌", "🔥", "❤️", "🎉", "💯", "😭", "🤝", "👀", "🤗"];

  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function size(n) {
    n = Number(n) || 0;
    if (n >= 1048576) return (n / 1048576).toFixed(1).replace(".", ",") + " МБ";
    return Math.max(1, Math.round(n / 1024)) + " КБ";
  }
  function ext(name) { var m = /\.([A-Za-z0-9]{1,12})$/.exec(String(name || "")); return m ? m[1].slice(0, 4).toUpperCase() : "FILE"; }
  function shortName(name) { name = String(name || "файл"); return name.length > 34 ? name.slice(0, 20) + "…" + name.slice(-12) : name; }
  function close() { if (layer && layer.parentNode) layer.parentNode.removeChild(layer); layer = null; files = []; picker = null; }
  function limits() { return { max: window.AvorerMedia ? window.AvorerMedia.fileLimit() : 100 * 1048576, count: window.AvorerMedia ? window.AvorerMedia.fileCount() : 10 }; }
  function add(list) {
    var lim = limits(), i, f, skipped = 0;
    for (i = 0; i < list.length; i++) {
      f = list[i];
      if (!f || !f.size) { skipped += 1; continue; }
      if (f.size > lim.max) { skipped += 1; continue; }
      files.push(f);
    }
    if (skipped && window.AvorerMedia) window.AvorerMedia.notice("Часть файлов пропущена: они пустые или больше 100 МБ", 4000);
    if (!files.length) { close(); return; }
    paint();
  }
  function paint() {
    var rows = "", i, many = files.length > 1, caption = layer && layer.querySelector("#fsCaption") ? layer.querySelector("#fsCaption").value : "";
    for (i = 0; i < files.length; i++) {
      rows += '<div class="fs-row"><span class="fs-ico">' + esc(ext(files[i].name)) + '</span><span class="fs-info"><span class="fs-name">' + esc(shortName(files[i].name)) +
        '</span><span class="fs-size">' + size(files[i].size) + '</span></span><button type="button" class="fs-x" data-rm="' + i + '" aria-label="Убрать файл">×</button></div>';
    }
    layer.querySelector(".fs-card").innerHTML = '<div class="fs-title">' + (many ? "Выбрано " + files.length + " " + plural(files.length) : "Отправить как файл") + '</div>' +
      '<div class="fs-list">' + rows + '</div>' +
      (many ? '<label class="fs-group"><input id="fsGroup" type="checkbox"' + (group ? " checked" : "") + '><span class="fs-box"></span><span>Группировать</span></label>' : '') +
      '<div class="fs-cap"><label class="fs-cap-label" for="fsCaption">Подпись</label><div class="fs-cap-row"><input id="fsCaption" class="fs-input" type="text" maxlength="1000" autocomplete="off"><button id="fsEmoji" class="fs-emoji" type="button" aria-label="Смайлы">☺</button></div></div>' +
      '<div class="fs-actions"><button id="fsAdd" type="button" class="fs-btn">Добавить</button><span class="fs-spacer"></span><button id="fsSend" type="button" class="fs-btn fs-send">Отправить</button><button id="fsCancel" type="button" class="fs-btn fs-cancel">Отмена</button></div>';
    layer.querySelector("#fsCaption").value = caption;
    bind();
  }
  function plural(n) { var a = n % 10, b = n % 100; return a === 1 && b !== 11 ? "файл" : a >= 2 && a <= 4 && (b < 10 || b >= 20) ? "файла" : "файлов"; }
  function emojiPicker() {
    var html = "", i, box;
    if (picker) { picker.parentNode.removeChild(picker); picker = null; return; }
    for (i = 0; i < EMOJI.length; i++) html += '<button type="button" class="fs-em" data-e="' + EMOJI[i] + '">' + EMOJI[i] + '</button>';
    box = document.createElement("div"); box.className = "fs-picker"; box.innerHTML = html;
    layer.querySelector(".fs-cap").appendChild(box); picker = box;
    box.onclick = function (e) {
      var t = e.target, input = layer.querySelector("#fsCaption"), v, pos;
      if (!t.getAttribute || !t.getAttribute("data-e")) return;
      v = input.value; pos = typeof input.selectionStart === "number" ? input.selectionStart : v.length;
      input.value = v.slice(0, pos) + t.getAttribute("data-e") + v.slice(pos);
      try { input.focus(); input.selectionStart = input.selectionEnd = pos + t.getAttribute("data-e").length; } catch (x) {}
    };
  }
  function bind() {
    var q = function (s) { return layer.querySelector(s); }, rm = layer.getElementsByClassName("fs-x"), i;
    for (i = 0; i < rm.length; i++) rm[i].onclick = function () { files.splice(Number(this.getAttribute("data-rm")), 1); picker = null; if (!files.length) close(); else paint(); };
    if (q("#fsGroup")) q("#fsGroup").onchange = function () { group = this.checked; };
    q("#fsEmoji").onclick = emojiPicker;
    q("#fsCancel").onclick = close;
    q("#fsAdd").onclick = function () { var inp = document.createElement("input"); inp.type = "file"; inp.multiple = true; inp.onchange = function () { add(inp.files); }; inp.click(); };
    q("#fsSend").onclick = function () {
      var caption = q("#fsCaption").value.replace(/^\s+|\s+$/g, ""), list = files.slice();
      close();
      window.AvorerMedia.sendFiles(list, caption, group);
    };
    q("#fsCaption").onkeydown = function (e) { if (e.keyCode === 13) { e.preventDefault(); q("#fsSend").onclick(); } else if (e.keyCode === 27) close(); };
  }
  window.AvorerFileSend = {
    open: function (list) {
      var i, copy = [];
      close();
      for (i = 0; i < list.length; i++) copy.push(list[i]);
      files = []; group = true;
      layer = document.createElement("div");
      layer.className = "modal-layer fs-layer";
      layer.innerHTML = '<div class="modal-card fs-card"></div>';
      layer.onclick = function (e) { if (e.target === layer) close(); };
      document.body.appendChild(layer);
      add(copy);
    },
    close: close
  };
}());
