/* Голосовые сообщения AXML: кнопка отправки превращается в микрофон (как в Telegram).
   Удержание — запись, вверх — закрепить запись (замок), влево — отмена, отпустить — отправить.
   В закреплённом виде панель показывает «Отмена» и «Готово». ES5, на устройствах без записи кнопка остаётся обычной. */
(function () {
  "use strict";
  var opts = null, btn = null, vbtn = null, recEl = null, form = null, input = null, panel = null, lockEl = null;
  var micMode = false, rec = null, frame = 0, smooth = [], BARS = 26, MAX_SEC = 300, TAP_MS = 450, WARM_MS = 90000, warm = null, shownSec = -1, upAt = 0;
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
  function mimeExt(mime) { return /mp4|aac/.test(mime) ? "m4a" : /ogg/.test(mime) ? "ogg" : "webm"; }
  function stopTracks(stream) { var t = stream && stream.getTracks ? stream.getTracks() : [], i; for (i = 0; i < t.length; i++) { try { t[i].stop(); } catch (e) {} } }
  function say(message) { try { if (window.AvorerMedia && window.AvorerMedia.notice) window.AvorerMedia.notice(message, 2500); } catch (e) {} }

  function nextFrame(fn) { var r = window.requestAnimationFrame || window.webkitRequestAnimationFrame; return r ? r.call(window, fn) : window.setTimeout(fn, 33); }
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
    warm = { raw: raw, inId: inId(), timer: window.setTimeout(dropWarm, WARM_MS) };
  }

  /* ---------- кнопка: стрелка или микрофон ---------- */
  function composerEmpty() {
    return !!input && !String(input.value || "").replace(/\s+/g, "") && !(window.AvorerMedia && window.AvorerMedia.count());
  }
  function canRecord() { return supported() && opts && (!opts.canRecord || opts.canRecord()); }
  function sepMode() { return !!vbtn && vbtn.offsetWidth > 0; }   // на больших экранах с мышью микрофон — отдельная кнопка рядом с «Отправить»
  function micActive() { return !sepMode() && micMode && !rec && composerEmpty() && canRecord(); }
  function sepActive() { return sepMode() && !rec && composerEmpty() && canRecord(); }
  function refresh() {
    if (!btn) return;
    var mic = !sepMode() && micMode && composerEmpty() && canRecord(), idle;
    if (vbtn) {
      idle = !rec && composerEmpty() && canRecord();
      vbtn.className = "voice-button" + (idle || rec ? "" : " is-off") + (rec && recEl === vbtn ? " send-rec" : "");
      vbtn.setAttribute("aria-disabled", idle || rec ? "false" : "true");
      vbtn.setAttribute("title", idle ? "Записать голосовое сообщение: нажмите, чтобы записывать, или удерживайте" : "Голосовое сообщение нельзя отправить вместе с текстом или файлами");
    }
    btn.className = btn.className.replace(/\s*send-mic/g, "") + (mic ? " send-mic" : "");
    btn.setAttribute("aria-label", mic ? "Записать голосовое сообщение" : "Отправить");
    btn.setAttribute("title", mic ? "Удерживайте, чтобы записать голосовое сообщение" : "");
  }

  /* ---------- панель записи ---------- */
  function build() {
    var bars = "", i, svgLock;
    if (panel) return;
    for (i = 0; i < BARS; i++) bars += "<i></i>";
    panel = document.createElement("div");
    panel.id = "voicePanel"; panel.className = "voice-panel hidden";
    panel.innerHTML = '<span class="vp-dot"></span><span id="vpTime" class="vp-time">0:00</span><span id="vpEq" class="vp-eq">' + bars + '</span>' +
      '<span id="vpHint" class="vp-hint">‹ Влево — отмена</span>' +
      '<span id="vpBtns" class="vp-btns"><button type="button" class="vp-cancel" data-act="cancel">Отмена</button><button type="button" class="vp-done" data-act="done">Готово</button></span>';
    form.appendChild(panel);
    svgLock = '<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path id="vlShackle" d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
    lockEl = document.createElement("div");
    lockEl.id = "voiceLock"; lockEl.className = "voice-lock hidden";
    lockEl.innerHTML = svgLock + '<span id="vlHint" class="vl-hint">Вверх</span>';
    form.appendChild(lockEl);
    panel.onclick = function (e) {
      var n = e.target, act = "";
      while (n && n !== panel) { if (n.getAttribute && n.getAttribute("data-act")) { act = n.getAttribute("data-act"); break; } n = n.parentNode; }
      if (!rec || !rec.locked) return;
      if (act === "cancel") finish(false); else if (act === "done") finish(true);
    };
    lockEl.onmousedown = lockEl.ontouchstart = onUnlockStart;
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
    build();
    panel.className = "voice-panel" + (rec && rec.locked ? " locked" : "");
    lockEl.className = "voice-lock" + (rec && rec.locked ? " locked" : "");
    (recEl || btn).className = (recEl || btn).className.replace(/\s*send-rec/g, "") + " send-rec";
    form.className = form.className.replace(/\s*rec-(locked|on)/g, "") + " rec-on" + (rec && rec.locked ? " rec-locked" : "");
    el("vpHint").className = "vp-hint";
    if (el("vlHint")) el("vlHint").innerHTML = rec && rec.locked ? "Вниз — снять" : "Вверх";
  }
  function hideUi() {
    if (panel) panel.className = "voice-panel hidden";
    if (lockEl) lockEl.className = "voice-lock hidden";
    if (form) form.className = form.className.replace(/\s*rec-(locked|on)/g, "");
    if (btn) { btn.className = btn.className.replace(/\s*send-rec/g, ""); btn.style.webkitTransform = btn.style.transform = ""; }
    if (vbtn) { vbtn.style.webkitTransform = vbtn.style.transform = ""; }
    recEl = null;
    refresh();
  }

  /* ---------- запись ---------- */
  function start() {
    var token = {};
    if (rec || !canRecord()) return;
    rec = { token: token, start: new Date().getTime(), locked: false, released: false, chunks: [], ready: false };
    smooth = []; shownSec = -1;
    showUi(); stopFrame(frame); loop();
    acquire().then(function (raw) {
      var mime, recorder, proc, stream, Ctor, ctx, src;
      if (!rec || rec.token !== token) { release(raw); return; }
      mime = pickMime();
      proc = A() ? A().processStream(raw) : { stream: raw, stop: function () {} };
      stream = proc.stream;
      try { recorder = mime ? new window.MediaRecorder(stream, { mimeType: mime }) : new window.MediaRecorder(stream); }
      catch (e) { release(raw); proc.stop(); say("Не удалось начать запись."); abort(); return; }
      rec.raw = raw; rec.proc = proc; rec.stream = stream; rec.recorder = recorder; rec.mime = recorder.mimeType || mime || "audio/webm";
      Ctor = window.AudioContext || window.webkitAudioContext;
      if (Ctor) {
        try {
          ctx = new Ctor(); src = ctx.createMediaStreamSource(raw); rec.analyser = ctx.createAnalyser(); rec.analyser.fftSize = 512; rec.analyser.smoothingTimeConstant = 0.6;
          src.connect(rec.analyser); rec.freq = new Uint8Array(rec.analyser.frequencyBinCount); rec.ctx = ctx;
          if (ctx.state === "suspended" && ctx.resume) ctx.resume();
        } catch (e2) { rec.analyser = null; }
      }
      recorder.ondataavailable = function (e) { if (e.data && e.data.size) rec && rec.chunks.push(e.data); };
      rec.start = new Date().getTime();
      recorder.start(500);
      rec.ready = true;
      if (rec.released && !rec.locked) finish(rec.pendingSend);   // палец уже отпустили, пока браузер спрашивал доступ
    }, function (err) {
      abort();
      say(err && (err.name === "NotAllowedError" || err.name === "SecurityError") ? (isIOS() ? "Нет доступа к микрофону. Разрешите его: «аА» в адресной строке → Настройки веб-сайта → Микрофон." : "Нет доступа к микрофону. Разрешите его в настройках.") : "Микрофон не найден или занят другим приложением.");
    });
  }
  function abort() {
    var r = rec; rec = null;
    stopFrame(frame);
    if (r) { release(r.raw); if (r.proc) r.proc.stop(); try { if (r.ctx) r.ctx.close(); } catch (e) {} }
    hideUi();
  }
  function finish(send) {
    var r = rec, sec;
    if (!r) return;
    if (!r.ready) { r.released = true; r.pendingSend = send; if (!send) abort(); return; }
    rec = null;
    stopFrame(frame);
    sec = Math.round((new Date().getTime() - r.start) / 1000);
    hideUi();
    if (send && (new Date().getTime() - r.start) < 700) { send = false; say("Удерживайте кнопку, чтобы записать голосовое сообщение"); }
    r.recorder.onstop = function () {
      var blob, file, name, ext;
      release(r.raw); if (r.stream !== r.raw) stopTracks(r.stream); if (r.proc) r.proc.stop(); try { if (r.ctx) r.ctx.close(); } catch (e) {}
      if (!send || !r.chunks.length) return;
      ext = mimeExt(r.mime); name = "voice_" + Math.max(1, sec) + "." + ext;
      blob = new window.Blob(r.chunks, { type: r.mime });
      try { file = new window.File([blob], name, { type: r.mime }); } catch (e) { file = blob; try { file.name = name; } catch (x) {} }
      if (window.AvorerMedia && window.AvorerMedia.addVoice(file) && opts.submit) opts.submit();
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
    if (drag.mode === "button") {
      dx = Math.min(0, dx); dy = Math.min(0, dy);
      drag.el.style.webkitTransform = drag.el.style.transform = "translate(" + Math.max(dx, -CANCEL_PX - 20) + "px," + Math.max(dy, -LOCK_PX - 20) + "px)";
      hint = el("vpHint");
      if (hint) {
        hint.className = "vp-hint" + (dx < -CANCEL_PX * 0.6 ? " warn" : "");
        hint.innerHTML = dx < -CANCEL_PX * 0.6 ? "Отпустите — отмена" : "‹ Влево — отмена";
      }
      if (-dx > CANCEL_PX) { endDrag(); finish(false); return; }
      if (-dy > LOCK_PX) {
        var el0 = drag.el; rec.locked = true; endDrag(); el0.style.webkitTransform = el0.style.transform = ""; showUi();
      }
    } else if (drag.mode === "unlock") {
      if (dy > 40) { rec.locked = false; drag.mode = "pull"; showUi(); }
    }
  }
  function endDrag() {
    drag = null;
    document.removeEventListener("mousemove", onMove, false); document.removeEventListener("mouseup", onUp, false);
    document.removeEventListener("touchmove", onMove, false); document.removeEventListener("touchend", onUp, false); document.removeEventListener("touchcancel", onUp, false);
  }
  function onUp(e) {
    var mode = drag && drag.mode, t0 = drag && drag.t0, sep = drag && drag.sep;
    if (!drag) return;
    upAt = new Date().getTime();
    endDrag();
    if (!rec) return;
    // короткое касание: запись не нужна, кнопка возвращается к «Отправить»
    if (mode === "button" && !rec.locked && e.type !== "touchcancel" && t0 && new Date().getTime() - t0 < TAP_MS) {
      if (sep) { rec.locked = true; vbtn.style.webkitTransform = vbtn.style.transform = ""; showUi(); return; }   // отдельная кнопка: щелчок включает запись, дальше «Отмена» / «Готово»
      abort(); micMode = false; refresh(); return;
    }
    if (mode === "button" || mode === "pull") { if (!rec.locked) finish(e.type !== "touchcancel"); }
  }
  // снять замок: нажать на значок замка и потянуть вниз, дальше запись идёт, пока палец на экране
  function onUnlockStart(e) {
    var p;
    if (!rec || !rec.locked) return;
    e.preventDefault();
    p = point(e);
    drag = { x: p.x, y: p.y, mode: "unlock", moved: false };
    document.addEventListener("mousemove", onMove, false); document.addEventListener("mouseup", onUp, false);
    document.addEventListener("touchmove", onMove, false); document.addEventListener("touchend", onUp, false); document.addEventListener("touchcancel", onUp, false);
  }
  // короткое нажатие на стрелку при пустом поле: включаем режим микрофона
  function onClick(e) {
    if (rec || new Date().getTime() - upAt < 500) { e.preventDefault(); return; }   // «click» после отпускания мыши — не новое нажатие
    if (!composerEmpty() || !canRecord()) return;
    e.preventDefault();
    micMode = true; refresh();
    say("Теперь кнопка записывает голос: удерживайте её");
  }

  window.AvorerVoice = {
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
          if (e.detail === 0 && sepActive()) { recEl = vbtn; start(); if (rec) { rec.locked = true; showUi(); } }   // с клавиатуры (Enter / пробел)
        }, false);
      }
      window.addEventListener("resize", refresh, false);
      document.addEventListener("visibilitychange", function () { if (document.hidden) dropWarm(); }, false);
      if (input) input.addEventListener("input", refresh, false);
      refresh();
    },
    refresh: refresh,
    cancel: function () { if (rec) { drag && endDrag(); abort(); } },
    recording: function () { return !!rec; }
  };
}());
