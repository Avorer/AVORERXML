/* Голосовые сообщения AXML: кнопка отправки превращается в микрофон (как в Telegram).
   Удержание — запись, вверх — закрепить запись (замок), влево — отмена, отпустить — отправить.
   В закреплённом виде панель показывает «Отмена» и «Готово». ES5, на устройствах без записи кнопка остаётся обычной. */
(function () {
  "use strict";
  var opts = null, btn = null, vbtn = null, recEl = null, form = null, input = null, panel = null;
  var HINT = "‹ <span class=\"vp-w\">Влево — </span>отмена", micMode = false, rec = null, frame = 0, smooth = [], BARS = 26, MAX_SEC = 300, TAP_MS = 450, UI_MS = 260, WARM_MS = 90000, WARM_IOS_MS = 1800000, warm = null, shownSec = -1, upAt = 0, sepCache = null, lastKey = "", shared = null;
  var LOCK_PX = 70, CANCEL_PX = 110;

  function el(id) { return document.getElementById(id); }
  function A() { return window.AvorerAudio; }
  function supported() {
    var n = window.navigator;
    return !!(window.MediaRecorder && n && n.mediaDevices && n.mediaDevices.getUserMedia && window.Blob);
  }
  function clock(sec) { sec = Math.max(0, Math.round(sec || 0)); return Math.floor(sec / 60) + ":" + (sec % 60 < 10 ? "0" : "") + (sec % 60); }
  function pickMime() {
    var list = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"], i;
    if (!window.MediaRecorder.isTypeSupported) return "";
    for (i = 0; i < list.length; i++) { try { if (window.MediaRecorder.isTypeSupported(list[i])) return list[i]; } catch (e) {} }
    return "";
  }
  // WebM/Opus (Windows, Android, Linux) старые iPhone не воспроизводят, поэтому такая запись перед отправкой превращается в WAV 16 кГц моно:
  // он играет везде, вплоть до iOS 9. Запись в MP4/AAC (iPhone, Mac) уходит как есть.
  var WAV_RATE = 16000;
  function wavFromBuffer(buf) {
    var sr = buf.sampleRate, rate = sr < WAV_RATE ? sr : WAV_RATE, ratio = sr / rate, len = buf.length, chs = buf.numberOfChannels, data = [], n = Math.floor(len / ratio), out, view, i, j, k, from, to, sum, count, v, c;
    for (c = 0; c < chs; c++) data.push(buf.getChannelData(c));
    out = new ArrayBuffer(44 + n * 2); view = new DataView(out);
    function str(at, t) { var q; for (q = 0; q < t.length; q++) view.setUint8(at + q, t.charCodeAt(q)); }
    str(0, "RIFF"); view.setUint32(4, 36 + n * 2, true); str(8, "WAVE"); str(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); str(36, "data"); view.setUint32(40, n * 2, true);
    for (j = 0; j < n; j++) {
      from = Math.floor(j * ratio); to = Math.min(len, Math.max(from + 1, Math.floor((j + 1) * ratio))); sum = 0; count = 0;
      for (i = from; i < to; i++) { for (k = 0; k < chs; k++) sum += data[k][i]; count += chs; }
      v = count ? sum / count : 0; v = v > 1 ? 1 : v < -1 ? -1 : v;
      view.setInt16(44 + j * 2, v < 0 ? v * 32768 : v * 32767, true);
    }
    return new window.Blob([out], { type: "audio/wav" });
  }
  function toWav(blob, cb) {
    var ctx = sharedCtx(), reader, done = false;
    function fin(b) { if (!done) { done = true; cb(b); } }
    if (!ctx || !window.FileReader) { fin(null); return; }
    window.setTimeout(function () { fin(null); }, 20000);
    try {
      reader = new window.FileReader();
      reader.onerror = function () { fin(null); };
      reader.onload = function () {
        try {
          var p = ctx.decodeAudioData(reader.result, function (buf) { try { fin(wavFromBuffer(buf)); } catch (e) { fin(null); } }, function () { fin(null); });
          if (p && p.catch) p.catch(function () { fin(null); });
        } catch (e2) { fin(null); }
      };
      reader.readAsArrayBuffer(blob);
    } catch (e3) { fin(null); }
  }
  function mimeExt(mime) { return /mp4|aac/.test(mime) ? "m4a" : /ogg/.test(mime) ? "ogg" : "webm"; }
  function stopTracks(stream) { var t = stream && stream.getTracks ? stream.getTracks() : [], i; for (i = 0; i < t.length; i++) { try { t[i].stop(); } catch (e) {} } }
  function say(message) { try { if (window.AvorerMedia && window.AvorerMedia.notice) window.AvorerMedia.notice(message, 2500); } catch (e) {} }

  function nextFrame(fn) { var r = window.requestAnimationFrame || window.webkitRequestAnimationFrame; return r ? r.call(window, fn) : window.setTimeout(fn, 33); }
  // один AudioContext на всё приложение: создание контекста при каждой записи — самое тяжёлое на iPhone
  function sharedCtx() {
    var C = window.AudioContext || window.webkitAudioContext;
    if (!shared && C) { try { shared = new C(); } catch (e) { shared = null; } }
    if (shared && shared.state === "suspended" && shared.resume) { try { var pr = shared.resume(); if (pr && pr.catch) pr.catch(function () {}); } catch (e2) {} }
    return shared;
  }
  function stopFrame(id) { var c = window.cancelAnimationFrame || window.webkitCancelAnimationFrame; try { if (c) c.call(window, id); else window.clearTimeout(id); } catch (e) {} }
  function isIOS() {
    var n = window.navigator || {};
    return /iPad|iPhone|iPod/.test(n.userAgent || "") || (n.platform === "MacIntel" && n.maxTouchPoints > 1);
  }
  function hintOnce() {
    var key = "avorerxml.micHint";
    if (!isIOS()) return;
    try { if (window.localStorage.getItem(key)) return; window.localStorage.setItem(key, "1"); } catch (e) { return; }
    try { if (window.AvorerMedia && window.AvorerMedia.notice) window.AvorerMedia.notice("Чтобы Safari не спрашивал микрофон каждый раз: «аА» в адресной строке → Настройки веб-сайта → Микрофон → Разрешить.", 12000); } catch (e2) {}
  }
  /* Микрофон держим «тёплым» 90 секунд после записи (дорожка выключена, звук не пишется): следующая запись
     не вызывает нового запроса доступа. Потом и при сворачивании вкладки он освобождается. */
  function dropWarm() {
    if (!warm) return;
    window.clearTimeout(warm.timer); stopTracks(warm.raw); warm = null;
  }
  function setTracks(stream, on) { var t = stream && stream.getTracks ? stream.getTracks() : [], i; for (i = 0; i < t.length; i++) { try { t[i].enabled = on; } catch (e) {} } }
  function live(stream) { var t = stream && stream.getTracks ? stream.getTracks() : [], i; if (!t.length) return false; for (i = 0; i < t.length; i++) if (t[i].readyState === "ended") return false; return true; }
  function inId() { return A() && A().config ? A().config().inId : ""; }
  function acquire() {
    var raw;
    if (warm && warm.inId === inId() && live(warm.raw)) {
      raw = warm.raw; window.clearTimeout(warm.timer); warm = null; setTracks(raw, true);
      return Promise.resolve(raw);
    }
    dropWarm();
    return (A() ? A().openMic() : window.navigator.mediaDevices.getUserMedia({ audio: true })).then(function (stream) { hintOnce(); return stream; });
  }
  function release(raw) {
    if (!raw) return;
    dropWarm();
    if (!live(raw)) { stopTracks(raw); return; }
    setTracks(raw, false);
    warm = { raw: raw, inId: inId(), timer: window.setTimeout(dropWarm, isIOS() ? WARM_IOS_MS : WARM_MS) };
  }

  /* ---------- кнопка: стрелка или микрофон ---------- */
  function composerEmpty() {
    return !!input && !String(input.value || "").replace(/\s+/g, "") && !(window.AvorerMedia && window.AvorerMedia.count());
  }
  function canRecord() { return supported() && opts && (!opts.canRecord || opts.canRecord()); }
  // на больших экранах с мышью микрофон — отдельная кнопка рядом с «Отправить»; ширину не читаем на каждый ввод буквы, только после resize
  function sepMode() {
    if (sepCache === null) {
      try { sepCache = !!vbtn && vbtn.style.display !== "none" && !!window.matchMedia && window.matchMedia("(min-width: 700px) and (hover: hover) and (pointer: fine)").matches; } catch (e) { sepCache = false; }
    }
    return sepCache;
  }
  function micActive() { return !sepMode() && micMode && !rec && composerEmpty() && canRecord(); }
  function sepActive() { return sepMode() && !rec && composerEmpty() && canRecord(); }
  function refresh() {
    if (!btn) return;
    var empty = composerEmpty() && canRecord(), mic = !sepMode() && micMode && empty, idle = !rec && empty, key, cls;
    key = (mic ? "m" : "s") + (idle ? "i" : "n") + (rec ? "r" + (recEl === vbtn ? "v" : "b") : "");
    if (key === lastKey) return;   // ничего не поменялось: DOM не трогаем (иначе каждая буква вызывает пересчёт стилей)
    lastKey = key;
    if (vbtn) {
      cls = "voice-button" + (idle || rec ? "" : " is-off") + (rec && recEl === vbtn ? " send-rec" : "");
      if (vbtn.className !== cls) vbtn.className = cls;
      vbtn.setAttribute("aria-disabled", idle || rec ? "false" : "true");
      vbtn.setAttribute("title", idle ? "Записать голосовое сообщение: удерживайте кнопку" : "Голосовое сообщение нельзя отправить вместе с текстом или файлами");
    }
    btn.className = btn.className.replace(/\s*send-mic/g, "") + (mic ? " send-mic" : "");
    btn.setAttribute("aria-label", mic ? "Записать голосовое сообщение" : "Отправить");
    btn.setAttribute("title", mic ? "Удерживайте, чтобы записать голосовое сообщение" : "");
  }

  /* ---------- панель записи ---------- */
  function build() {
    var bars = "", i;
    if (panel) return;
    for (i = 0; i < BARS; i++) bars += "<i></i>";
    panel = document.createElement("div");
    panel.id = "voicePanel"; panel.className = "voice-panel hidden";
    panel.innerHTML = '<span class="vp-dot"></span><span id="vpTime" class="vp-time">0:00</span><span id="vpEq" class="vp-eq">' + bars + '</span>' +
      '<span id="vpHint" class="vp-hint">' + HINT + '</span>';
    form.appendChild(panel);
  }
  // эквалайзер: полосы спектра, сглаживание по кадрам (быстрый подъём, плавный спад), масштаб через transform
  function paint() {
    var t, i, j, nodes, an, data, lo, hi, sum, target, cur, sec, scale;
    if (!rec) return;
    t = (new Date().getTime() - rec.start) / 1000;
    sec = Math.floor(t);
    if (sec !== shownSec && el("vpTime")) { shownSec = sec; el("vpTime").innerHTML = clock(t); }
    nodes = el("vpEq") ? el("vpEq").children : [];
    an = rec.analyser;
    if (an) { data = rec.freq; an.getByteFrequencyData(data); }
    for (i = 0; i < nodes.length; i++) {
      target = 0;
      if (data) {
        lo = 2 + Math.floor(i * 56 / nodes.length); hi = 2 + Math.floor((i + 1) * 56 / nodes.length); sum = 0;
        for (j = lo; j < hi; j++) sum += data[j];
        target = Math.min(1, Math.pow(sum / Math.max(1, hi - lo) / 255, 0.85) * 1.7);
      }
      cur = smooth[i] || 0;
      cur += (target - cur) * (target > cur ? 0.55 : 0.14);
      smooth[i] = cur;
      scale = "scaleY(" + (0.12 + cur * 0.88).toFixed(3) + ")";
      nodes[i].style.webkitTransform = scale; nodes[i].style.transform = scale;
    }
    if (t >= MAX_SEC) finish(true);
  }
  function loop() {
    if (!rec) return;
    paint();
    frame = nextFrame(loop);
  }
  function showUi() {
    var field, fr, mr;
    build();
    // панель встаёт ровно на поле ввода: то же место и тот же размер (замеряем до того, как поле скроется)
    field = form.getElementsByClassName("composer-field")[0];
    if (field && form.className.indexOf("rec-on") < 0) {
      fr = field.getBoundingClientRect(); mr = form.getBoundingClientRect();
      if (fr.width > 40) {
        panel.style.left = Math.round(fr.left - mr.left) + "px"; panel.style.top = Math.round(fr.top - mr.top) + "px";
        panel.style.width = Math.round(fr.width) + "px"; panel.style.height = Math.round(fr.height) + "px"; panel.style.lineHeight = Math.max(20, Math.round(fr.height) - 2) + "px"; panel.style.right = "auto"; panel.style.bottom = "auto";
      }
    }
    panel.className = "voice-panel";
    (recEl || btn).className = (recEl || btn).className.replace(/\s*send-rec/g, "") + " send-rec";
    if (form.className.indexOf("rec-on") < 0) form.className += " rec-on";
    el("vpHint").className = "vp-hint";
  }
  // после записи фокус не должен оставаться на кнопке (в Android он рисуется цветной рамкой)
  function blurButtons() {
    var a = document.activeElement;
    try { if (a && a.blur && a !== input && /^(BUTTON|A)$/.test(a.tagName)) a.blur(); } catch (e) {}
  }
  function hideUi() {
    if (panel) panel.className = "voice-panel hidden";
    if (form) form.className = form.className.replace(/\s*rec-on/g, "");
    if (btn) { btn.className = btn.className.replace(/\s*send-rec/g, ""); btn.style.webkitTransform = btn.style.transform = ""; }
    if (vbtn) { vbtn.style.webkitTransform = vbtn.style.transform = ""; }
    recEl = null;
    lastKey = "";
    blurButtons();
    refresh();
  }

  /* ---------- запись ---------- */
  function start() {
    var token = {};
    if (rec || !canRecord()) return;
    rec = { token: token, start: new Date().getTime(), released: false, chunks: [], ready: false };
    smooth = []; shownSec = -1;
    // панель записи показываем, только когда кнопку уже держат: короткое касание (переключение режима) не должно её мигать
    rec.uiTimer = window.setTimeout(function () { if (rec && rec.token === token && !rec.released) { rec.uiShown = true; showUi(); if (rec.ready) notifyRecording(true); } }, UI_MS);
    stopFrame(frame); loop();
    acquire().then(function (raw) {
      var mime, recorder, proc, stream, ctx, src;
      if (!rec || rec.token !== token) { release(raw); return; }
      mime = pickMime();
      proc = A() ? A().processStream(raw) : { stream: raw, stop: function () {} };
      stream = proc.stream;
      try { recorder = mime ? new window.MediaRecorder(stream, { mimeType: mime }) : new window.MediaRecorder(stream); }
      catch (e) { release(raw); proc.stop(); say("Не удалось начать запись."); abort(); return; }
      rec.raw = raw; rec.proc = proc; rec.stream = stream; rec.recorder = recorder; rec.mime = recorder.mimeType || mime || "audio/webm";
      ctx = sharedCtx();
      if (ctx) {
        try {
          src = ctx.createMediaStreamSource(raw); rec.src = src; rec.analyser = ctx.createAnalyser(); rec.analyser.fftSize = 512; rec.analyser.smoothingTimeConstant = 0.6;
          src.connect(rec.analyser); rec.freq = new Uint8Array(rec.analyser.frequencyBinCount);
        } catch (e2) { rec.analyser = null; }
      }
      recorder.ondataavailable = function (e) { if (e.data && e.data.size) rec && rec.chunks.push(e.data); };
      rec.start = new Date().getTime();
      recorder.start(500);
      rec.ready = true;
      if (rec.uiShown) notifyRecording(true);   // собеседникам «записывает» показываем только при настоящей записи, не при коротком касании
      if (rec.released) finish(rec.pendingSend);   // палец уже отпустили, пока браузер спрашивал доступ
    }, function (err) {
      abort();
      say(err && (err.name === "NotAllowedError" || err.name === "SecurityError") ? (isIOS() ? "Нет доступа к микрофону. Разрешите его: «аА» в адресной строке → Настройки веб-сайта → Микрофон." : "Нет доступа к микрофону. Разрешите его в настройках.") : "Микрофон не найден или занят другим приложением.");
    });
  }
  // «записывает голосовое сообщение» для остальных участников чата: отметка раз в 4 с, при отмене или отправке — «stop»
  var recTimer = 0, recNotified = false;
  function notifyRecording(on) {
    window.clearInterval(recTimer); recTimer = 0;
    if (!opts || !opts.onRecording) return;
    if (on) {
      recNotified = true; opts.onRecording("voice");
      recTimer = window.setInterval(function () { if (rec && rec.ready) opts.onRecording("voice"); else notifyRecording(false); }, 4000);
    } else if (recNotified) { recNotified = false; opts.onRecording("stop"); }
  }
  function abort() {
    var r = rec; rec = null;
    if (r) window.clearTimeout(r.uiTimer);
    notifyRecording(false);
    stopFrame(frame);
    if (r) { release(r.raw); if (r.proc) r.proc.stop(); try { if (r.src) r.src.disconnect(); } catch (e) {} }
    hideUi();
  }
  function finish(send) {
    var r = rec, sec;
    if (!r) return;
    if (!r.ready) { r.released = true; r.pendingSend = send; if (!send) abort(); return; }
    rec = null;
    window.clearTimeout(r.uiTimer);
    notifyRecording(false);
    stopFrame(frame);
    sec = Math.round((new Date().getTime() - r.start) / 1000);
    hideUi();
    if (send && (new Date().getTime() - r.start) < 700) { send = false; say("Удерживайте кнопку, чтобы записать голосовое сообщение"); }
    r.recorder.onstop = function () {
      var blob;
      release(r.raw); if (r.stream !== r.raw) stopTracks(r.stream); if (r.proc) r.proc.stop(); try { if (r.src) r.src.disconnect(); } catch (e) {}
      if (!send || !r.chunks.length) return;
      blob = new window.Blob(r.chunks, { type: r.mime });
      function ship(body, ext, type) {
        var file, name = "voice_" + Math.max(1, sec) + "." + ext;
        try { file = new window.File([body], name, { type: type }); } catch (e) { file = body; try { file.name = name; } catch (x) {} }
        if (window.AvorerMedia && window.AvorerMedia.addVoice(file) && opts.submit) opts.submit();
      }
      if (/mp4|aac/.test(r.mime)) { ship(blob, "m4a", r.mime); return; }
      toWav(blob, function (wav) { if (wav) ship(wav, "wav", "audio/wav"); else ship(blob, mimeExt(r.mime), r.mime); });
    };
    try { if (r.recorder.state !== "inactive") r.recorder.stop(); else r.recorder.onstop(); } catch (e) { r.recorder.onstop(); }
  }

  /* ---------- жесты на кнопке ---------- */
  var drag = null;
  function point(e) {
    var t = e.touches && e.touches.length ? e.touches[0] : e.changedTouches && e.changedTouches.length ? e.changedTouches[0] : e;
    return { x: t.clientX, y: t.clientY };
  }
  function onDown(e) {
    var p;
    var sep = e.currentTarget === vbtn;
    if (e.type === "mousedown" && e.button) return;
    if (!(sep ? sepActive() : micActive())) return;
    e.preventDefault();   // без этого после касания придёт «click» и форма отправится
    p = point(e);
    sharedCtx();   // контекст создаём внутри касания: потом он уже готов и запись стартует без задержки
    recEl = sep ? vbtn : btn;
    drag = { x: p.x, y: p.y, mode: "button", moved: false, t0: new Date().getTime(), sep: sep, el: recEl };
    start();
    document.addEventListener("mousemove", onMove, false); document.addEventListener("mouseup", onUp, false);
    document.addEventListener("touchmove", onMove, false); document.addEventListener("touchend", onUp, false); document.addEventListener("touchcancel", onUp, false);
  }
  function onMove(e) {
    var p, dx, dy, hint;
    if (!drag || !rec) return;
    p = point(e); dx = p.x - drag.x; dy = p.y - drag.y;
    if (e.cancelable && e.type === "touchmove") e.preventDefault();
    dx = Math.min(0, dx);
    drag.el.style.webkitTransform = drag.el.style.transform = "translateX(" + Math.max(dx, -CANCEL_PX - 20) + "px)";
    hint = el("vpHint");
    if (hint) {
      hint.className = "vp-hint" + (dx < -CANCEL_PX * 0.6 ? " warn" : "");
      hint.innerHTML = dx < -CANCEL_PX * 0.6 ? "Отпустите — отмена" : HINT;
    }
    if (-dx > CANCEL_PX) { endDrag(); finish(false); }
  }
  function endDrag() {
    drag = null;
    document.removeEventListener("mousemove", onMove, false); document.removeEventListener("mouseup", onUp, false);
    document.removeEventListener("touchmove", onMove, false); document.removeEventListener("touchend", onUp, false); document.removeEventListener("touchcancel", onUp, false);
  }
  function onUp(e) {
    var t0 = drag && drag.t0, sep = drag && drag.sep;
    if (!drag) return;
    upAt = new Date().getTime();
    endDrag();
    if (!rec) return;
    // короткое касание: запись не нужна. Кнопка-стрелка возвращается к «Отправить», отдельная кнопка подсказывает, что её надо удерживать
    if (e.type !== "touchcancel" && t0 && new Date().getTime() - t0 < TAP_MS) {
      abort();
      if (sep) say("Удерживайте кнопку, чтобы записать голосовое сообщение"); else { micMode = false; refresh(); }
      return;
    }
    finish(e.type !== "touchcancel");
  }
  // короткое нажатие на стрелку при пустом поле: включаем режим микрофона
  function onClick(e) {
    if (rec || new Date().getTime() - upAt < 500) { e.preventDefault(); return; }   // «click» после отпускания мыши — не новое нажатие
    if (!composerEmpty() || !canRecord()) return;
    e.preventDefault();
    micMode = true; refresh();
    say("Теперь кнопка записывает голос: удерживайте её");
  }

  // состояние доступа к микрофону для окна настроек: granted | prompt | denied | unknown
  function micState(cb) {
    var n = window.navigator;
    try {
      if (n.permissions && n.permissions.query) { n.permissions.query({ name: "microphone" }).then(function (r) { cb(r.state || "unknown"); }, function () { cb("unknown"); }); return; }
    } catch (e) {}
    cb("unknown");
  }
  // запросить доступ сейчас (в ответ на нажатие в настройках) и не терять его: микрофон остаётся «тёплым»
  function requestMic(cb) {
    acquire().then(function (raw) { release(raw); cb(true); }, function () { cb(false); });
  }

  window.AvorerVoice = {
    micState: micState, requestMic: requestMic, isIOS: isIOS,
    supported: supported,
    init: function (o) {
      opts = o; btn = o.button; form = o.form; input = o.input;
      if (el("voiceButton") && !supported()) el("voiceButton").style.display = "none";
      if (!btn || !form || !supported()) return;
      btn.addEventListener("mousedown", onDown, false);
      btn.addEventListener("touchstart", onDown, false);
      btn.addEventListener("click", onClick, false);
      vbtn = el("voiceButton");
      if (vbtn) {
        vbtn.addEventListener("mousedown", onDown, false);
        vbtn.addEventListener("touchstart", onDown, false);
        vbtn.addEventListener("click", function (e) {
          e.preventDefault();
          if (e.detail === 0 && sepActive()) say("Удерживайте кнопку мыши на значке микрофона, чтобы записать голосовое сообщение");   // Enter / пробел
        }, false);
      }
      window.addEventListener("resize", function () { sepCache = null; lastKey = ""; refresh(); }, false);
      document.addEventListener("visibilitychange", function () { if (document.hidden) dropWarm(); }, false);
      if (input) input.addEventListener("input", refresh, false);
      refresh();
    },
    refresh: refresh,
    cancel: function () { if (rec) { drag && endDrag(); abort(); } },
    recording: function () { return !!rec; }
  };
}());
