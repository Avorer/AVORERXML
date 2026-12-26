/* Фото и видео в сообщениях AXML.
   Выбор файлов, предпросмотр, загрузка по HTTP (XMLHttpRequest), показ вложений, просмотр фото и видеоплеер.
   Файлы идут не через WebSocket: сначала POST /media/upload, потом сообщение «send» с attachmentIds (это делает app.js).
   ES5 без библиотек и без обязательных современных API: должно работать в Safari на iOS 9 (iPad 2/3).
   Если чего-то нет (canvas, URL.createObjectURL, XHR upload.onprogress), мессенджер продолжает работать, просто без этой мелочи. */
(function () {
  "use strict";

  var IMAGE_MAX = 20 * 1024 * 1024, VIDEO_MAX = 90 * 1024 * 1024, FILE_MAX = 100 * 1024 * 1024, FILES_MAX = 10;
  var STRIP_H = 76;                 // высота полосы предпросмотра над полем ввода (учитывается в app.js → fitInput)
  var TILE_SIDE = 640, STRIP_SIDE = 128, THUMB_LONG = 1280;
  var PARALLEL = 2;                 // одновременных загрузок фото в ленту: старые устройства не тянут больше
  try { if ((navigator.hardwareConcurrency || 0) >= 4) PARALLEL = 4; } catch (e) {}   // современные телефоны и компьютеры (iPad 2 этого свойства не знает) качают быстрее
  var KEEP_MAX = PARALLEL > 2 ? 200 : 60, keep = {}, keepOrder = [];
  var POSTER_MAX = PARALLEL > 2 ? 60 : 20, posters = {}, posterOrder = [], POSTER_SIDE = 480;   // кадры видео по id: тоже переживают смену чата   // готовые превью по id переживают смену чата: повторный вход показывает фото сразу
  var IMAGE_TYPES = { "image/jpeg": 1, "image/png": 1, "image/webp": 1 };
  var VIDEO_TYPES = { "video/mp4": 1, "video/webm": 1, "video/quicktime": 1 };   // quicktime — видео .mov с iPhone и Mac
  var URLS = window.URL || window.webkitURL;

  var options = null;
  var items = [];                   // файлы, выбранные для следующего сообщения
  var job = null;                   // идущая отправка: { items, attached, released }
  var seq = 0, epoch = 0;           // epoch растёт при смене чата: запоздавшие ответы отбрасываются
  var cache = {}, queue = [], active = 0, running = [];
  var thumbQueue = [], thumbBusy = false, scanTimer = null, vsize = {}, previews = [], dimSaveTimer = null;   // vsize — размеры видео по id (из метаданных)
  var NATIVE_ANCHOR = false;   // браузер сам удерживает позицию при смене высоты выше экрана (Chrome/Firefox) — вручную тогда не дёргаем прокрутку
  try { NATIVE_ANCHOR = "overflowAnchor" in document.documentElement.style; } catch (e) {}
  var PREVIEW_MAX = 6;   // сколько превью видео держим живыми одновременно
  var ONE_MAX_W = 340, ONE_MAX_H = 420, ONE_MIN_W = 200;   // размер одиночного фото в чате: пропорции снимка сохраняются
  var viewer = null, viewerState = null, viewToken = 0;

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function hasClass(node, name) { return !!node && node.nodeType === 1 && typeof node.className === "string" && (" " + node.className + " ").indexOf(" " + name + " ") >= 0; }
  function up(node, name, stop) {
    while (node && node !== stop) { if (hasClass(node, name)) return node; node = node.parentNode; }
    return null;
  }
  function fail(message, code) { var e = new Error(message); if (code) e.code = code; return e; }
  function api(path) { return options.api.replace(/^ws/, "http").replace(/\/ws\/?$/, "") + path; }
  function fmtSize(n) {
    n = Number(n) || 0;
    if (n >= 1048576) return (n / 1048576).toFixed(1).replace(".", ",") + " МБ";
    return Math.max(1, Math.round(n / 1024)) + " КБ";
  }
  function shortName(name) {
    name = String(name || "файл");
    return name.length > 28 ? name.slice(0, 25) + "…" : name;
  }
  function canView() { return !!(window.Blob && URLS && URLS.createObjectURL); }
  function makeUrl(blob) { try { return URLS.createObjectURL(blob); } catch (e) { return ""; } }
  function freeUrl(url) { try { if (url && URLS && URLS.revokeObjectURL) URLS.revokeObjectURL(url); } catch (e) {} }

  // тип файла: сначала по MIME, а если браузер его не сообщил — по расширению
  function kindOf(file) {
    var type = String(file.type || "").toLowerCase(), name = String(file.name || "");
    if (IMAGE_TYPES.hasOwnProperty(type)) return "image";
    if (VIDEO_TYPES.hasOwnProperty(type)) return "video";
    if (!type) {
      if (/\.(jpe?g|png|webp)$/i.test(name)) return "image";
      if (/\.(mp4|webm|mov)$/i.test(name)) return "video";
    }
    return null;
  }

  /* ---------- HTTP ---------- */
  // Всё через XMLHttpRequest: он есть и в iOS 9. Авторизация — заголовок Bearer, как у аватарок.
  // cfg: { responseType, body, contentType, timeout, progress(frac), done(status, response, text) }
  // В приложении для компьютера (window.AvorerLocalCache) файлы сначала берутся с диска, и только потом с сервера
  function http(method, path, cfg) {
    var L = window.AvorerLocalCache || window.AvorerDeviceCache, match = L && method === "GET" && cfg.responseType === "blob" ? /^\/media\/file\/(\d+)$/.exec(path) : null, inner = null, cancelled = false, net;
    if (!match) return httpNet(method, path, cfg);
    net = { responseType: cfg.responseType, timeout: cfg.timeout, done: function (status, body, text) {
      if (status === 200 && body) { try { if (fileNames[match[1]]) L.put("f" + match[1], body, "files", fileNames[match[1]]); else L.put("f" + match[1], body); } catch (e) {} }
      cfg.done(status, body, text);
    } };
    try {
      L.get("f" + match[1], function (blob) {
        if (cancelled) { cfg.done(0, null, ""); return; }
        if (blob) { cfg.done(200, blob, ""); return; }
        inner = httpNet(method, path, net);
      });
    } catch (e) { return httpNet(method, path, cfg); }
    return { isUpload: false, abort: function () { cancelled = true; if (inner) inner.abort(); } };
  }
  function httpNet(method, path, cfg) {
    var x, finished = false, timer = null, handle;
    if (!window.XMLHttpRequest) { window.setTimeout(function () { cfg.done(0, null, ""); }, 0); return null; }
    x = new XMLHttpRequest();
    function end() {
      if (finished) return;
      finished = true; window.clearTimeout(timer);
      var body = null, text = "";
      try { if (cfg.responseType) body = x.response; else text = x.responseText; } catch (e) {}
      remember(handle, false);
      cfg.done(x.status, body, text);
    }
    handle = { isUpload: !!cfg.isUpload, abort: function () { try { x.abort(); } catch (e) { end(); } } };
    try {
      x.open(method, api(path));
      x.setRequestHeader("Authorization", "Bearer " + options.token());
      if (cfg.contentType) x.setRequestHeader("Content-Type", cfg.contentType);
      if (cfg.headers) { for (var hk in cfg.headers) if (cfg.headers.hasOwnProperty(hk)) x.setRequestHeader(hk, cfg.headers[hk]); }
      if (cfg.responseType) x.responseType = cfg.responseType;
    } catch (e) { window.setTimeout(function () { finished = true; cfg.done(0, null, ""); }, 0); return null; }
    x.onload = x.onerror = x.onabort = x.ontimeout = end;
    if (cfg.progress && x.upload) {
      // нет события — просто не показываем проценты
      try { x.upload.onprogress = function (event) { if (event && event.lengthComputable && event.total) cfg.progress(event.loaded / event.total); }; } catch (e2) {}
    }
    // свой таймер вместо xhr.timeout: так работает везде
    if (cfg.timeout) timer = window.setTimeout(function () { try { x.abort(); } catch (e) { end(); } }, cfg.timeout);
    remember(handle, true);
    try { x.send(cfg.body || null); } catch (e3) { window.setTimeout(end, 0); }
    return handle;
  }
  function remember(handle, add) {
    var i;
    if (add) { running.push(handle); return; }
    for (i = 0; i < running.length; i++) if (running[i] === handle) { running.splice(i, 1); return; }
  }

  /* ---------- уменьшенные копии ---------- */
  // Декодируем по одной картинке за раз и сразу отпускаем память: полноразмерные снимки тяжёлые для iPad 2.
  function makeThumb(url, side, cb) { thumbQueue.push({ url: url, side: side, cb: cb }); nextThumb(); }
  function nextThumb() {
    if (thumbBusy || !thumbQueue.length) return;
    var task = thumbQueue.shift(), img = new Image(), settled = false;
    thumbBusy = true;
    function finish(data, bad, nw, nh) {
      if (settled) return;
      settled = true; img.onload = img.onerror = null; thumbBusy = false;
      try { task.cb(data, bad, nw, nh); } catch (e) {}
      nextThumb();
    }
    img.onload = function () {
      var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height, scale, canvas, ctx, data = "";
      if (!w || !h) { finish("", true); return; }
      scale = Math.min(1, task.side / Math.min(w, h), THUMB_LONG / Math.max(w, h));
      try {
        canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(w * scale)); canvas.height = Math.max(1, Math.round(h * scale));
        ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);   // у PNG с прозрачностью фон не должен стать чёрным
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        data = canvas.toDataURL("image/jpeg", 0.78);
        canvas.width = canvas.height = 1;
        if (data.indexOf("data:image") !== 0) data = "";
      } catch (e) { data = ""; }
      finish(data, false, w, h);
    };
    img.onerror = function () { finish("", true); };
    img.src = task.url;
  }

  /* ---------- выбор файлов и предпросмотр ---------- */
  function busy() { return !!job && job.attached; }
  function stripHeight() { return items.length ? STRIP_H : 0; }
  function relayout() { try { options.layout(); } catch (e) {} }

  function onPick() {
    var input = this;
    setMenu(false);
    // пункт «Файл»: что бы ни выбрали, уходит как файл без сжатия; окно «Отправить как файл» спрашивает подпись и группировку
    if (input.id === "attachFileInput" && window.AvorerFileSend && input.files && input.files.length) window.AvorerFileSend.open(input.files);
    else addFiles(input.files, input.id === "attachFileInput");
    clearInput(input);
  }
  // Ctrl+V / «Вставить» в поле ввода: фото и видео из буфера (скриншот, скопированный файл) добавляются во вложения; обычный текст вставляется как раньше
  function onPaste(event) {
    var data = event.clipboardData, files = [], i, file, hasText = false;
    if (!data) return;
    if (data.items && data.items.length) {
      for (i = 0; i < data.items.length; i++) {
        if (data.items[i].kind === "file") { try { file = data.items[i].getAsFile(); } catch (e) { file = null; } if (file && kindOf(file)) files.push(file); }
        else if (data.items[i].type === "text/plain") hasText = true;
      }
    } else if (data.files && data.files.length) {
      for (i = 0; i < data.files.length; i++) if (kindOf(data.files[i])) files.push(data.files[i]);
    }
    if (!files.length || hasText) return;   // с текстом (например, из Word) вставляется текст
    if (event.preventDefault) event.preventDefault();
    addFiles(files);
  }
  function addFiles(files, asFile) {
    var problems = [], added = 0, i, file, kind, limit, item;
    if (!files || !files.length || busy()) return;
    for (i = 0; i < files.length; i++) {
      file = files[i];
      if (items.length >= FILES_MAX) { problems.push("В одном сообщении можно отправить не больше " + FILES_MAX + " файлов."); break; }
      kind = asFile ? "file" : kindOf(file);
      if (!kind) { problems.push("«" + shortName(file.name) + "»: формат не поддерживается. Подходят фото JPEG, PNG, WebP и видео MP4, MOV, WebM."); continue; }
      if (!file.size) { problems.push("«" + shortName(file.name) + "»: файл пустой."); continue; }
      limit = kind === "image" ? IMAGE_MAX : kind === "file" ? FILE_MAX : VIDEO_MAX;
      if (file.size > limit) { problems.push("«" + shortName(file.name) + "»: " + (kind === "image" ? "фото больше 20 МБ." : kind === "file" ? "файл больше 100 МБ." : "видео больше 90 МБ.")); continue; }
      item = { uid: ++seq, file: file, kind: kind, thumb: "", mediaId: 0, error: "", percent: 0, state: "", freed: false };
      items.push(item); added += 1;
      if (kind === "image") startItemThumb(item);
    }
    if (added) renderStrip();
    if (problems.length) { try { options.notify(problems.join(" ")); } catch (e) {} }
  }
  // отправка набора файлов из окна «Отправить как файл»: группой по 10 в одном сообщении или по одному; подпись у последнего сообщения
  function sendFiles(list, caption, group) {
    var files = [], i, batches = [], step = group ? FILES_MAX : 1, input = el("messageInput"), n = 0;
    for (i = 0; i < list.length; i++) files.push(list[i]);
    for (i = 0; i < files.length; i += step) batches.push(files.slice(i, i + step));
    function wait(done) {
      var tries = 0, timer = window.setInterval(function () {
        tries += 1;
        if (!busy() && !items.length) { window.clearInterval(timer); done(true); }
        else if (!busy() && items.length && tries > 3) { window.clearInterval(timer); done(false); }   // отправка не удалась: файлы остаются в ленте
      }, 250);
    }
    function next() {
      if (n >= batches.length) return;
      var batch = batches[n++];
      addFiles(batch, true);
      if (!items.length) return;
      if (input) input.value = n === batches.length ? caption : "";
      try { options.submit(); } catch (e) { return; }
      wait(function (ok) { if (ok) next(); });
    }
    if (busy() || items.length) { try { options.notify("Сначала дождитесь отправки или уберите выбранные файлы."); } catch (e) {} return; }
    next();
  }
  function clearInput(input) { try { input.value = ""; } catch (e) {} }   // чтобы тот же файл можно было выбрать ещё раз
  function startItemThumb(item) {
    var url;
    if (!window.Image || !document.createElement("canvas").getContext) return;
    url = makeUrl(item.file);
    if (!url) return;
    makeThumb(url, STRIP_SIDE, function (data) {
      freeUrl(url);
      if (item.freed) return;
      item.thumb = data; paintItemThumb(item);
    });
  }
  function paintItemThumb(item) {
    var node = el("att-u" + item.uid), thumb;
    if (!node || !item.thumb) return;
    thumb = node.getElementsByClassName("attach-thumb")[0];
    if (thumb) thumb.style.backgroundImage = 'url("' + item.thumb + '")';
  }
  function itemHtml(item) {
    return '<div class="attach-item' + (item.kind === "video" ? ' video' : item.kind === "file" ? ' file' : '') + '" id="att-u' + item.uid + '">' +
      '<div class="attach-thumb">' + (item.kind === "file" ? (isVoice(item.file.name) ? '<span class="attach-ext">ГС</span><span class="attach-fname">' + clock(voiceSeconds(item.file.name)) + '</span>' : '<span class="attach-ext">' + esc(extLabel(item.file.name)) + '</span><span class="attach-fname">' + esc(shortName(item.file.name)) + '</span>') : '') + '</div>' +
      '<span class="attach-size">' + fmtSize(item.file.size) + '</span>' +
      '<span class="attach-state"></span>' +
      '<button type="button" class="attach-remove" data-remove="' + item.uid + '" aria-label="Убрать файл">×</button></div>';
  }
  function paintItemState(item) {
    var node = el("att-u" + item.uid), mark, label = "", cls = "attach-item" + (item.kind === "video" ? " video" : item.kind === "file" ? " file" : "");
    if (!node) return;
    if (item.error) { cls += " failed"; label = "!"; }
    else if (item.state === "uploading") { cls += " uploading"; label = item.percent ? item.percent + "%" : "…"; }
    else if (item.mediaId && busy()) { cls += " uploaded"; label = "✓"; }
    node.className = cls;
    node.title = item.error || "";
    mark = node.getElementsByClassName("attach-state")[0];
    if (mark) mark.textContent = label;
  }
  function renderStrip() {
    var box = el("attachStrip"), markup = "", i;
    if (!box) return;
    if (!items.length) { box.innerHTML = ""; box.className = "attach-strip hidden"; }
    else {
      for (i = 0; i < items.length; i++) markup += itemHtml(items[i]);
      box.innerHTML = markup;
      box.className = "attach-strip";
      for (i = 0; i < items.length; i++) { paintItemThumb(items[i]); paintItemState(items[i]); }
      box.scrollLeft = box.scrollWidth;
    }
    setBusy(busy());
    relayout();
  }
  /* ---------- меню скрепки ---------- */
  var INPUTS = ["attachPhotoInput", "attachVideoInput", "attachFileInput"];   // по одному полю выбора на пункт меню
  var menuOpen = false;
  function setMenu(on) {
    var menu = el("attachMenu"), button = el("attachButton");
    if (!menu || !button) return;
    menuOpen = !!on;
    // Глобальный touchstart на iOS включает :active у всех элементов, и список чатов начинает подсвечиваться при прокрутке.
    // Поэтому слушаем нажатия мимо меню только пока оно открыто.
    document.removeEventListener("touchstart", onOutside, false);
    document.removeEventListener("mousedown", onOutside, false);
    if (menuOpen) { document.addEventListener("touchstart", onOutside, false); document.addEventListener("mousedown", onOutside, false); }
    menu.className = "attach-menu" + (menuOpen ? "" : " hidden");
    button.setAttribute("aria-expanded", menuOpen ? "true" : "false");
    button.className = "attach-button" + (menuOpen ? " active" : "") + (busy() ? " attach-disabled" : "");
  }
  // нажатие мимо меню закрывает его; touchstart нужен для iOS 9, где click по пустому месту не всплывает до document
  function onOutside(event) {
    var node = event.target;
    if (!menuOpen) return;
    while (node) { if (node.id === "attachMenu" || node.id === "attachButton") return; node = node.parentNode; }
    setMenu(false);
  }

  function setBusy(on) {
    var input, i, box = el("attachStrip"), button = el("attachButton");
    for (i = 0; i < INPUTS.length; i++) { input = el(INPUTS[i]); if (input) input.disabled = !!on; }
    if (button) button.disabled = !!on;
    if (on) setMenu(false);
    if (button) button.className = "attach-button" + (menuOpen ? " active" : "") + (on ? " attach-disabled" : "");
    if (box) box.className = box.className.replace(/\s*attach-busy/g, "") + (on && items.length ? " attach-busy" : "");
  }
  function onStripClick(event) {
    var node = event.target, uid = null, i;
    while (node && node !== this) { if (node.getAttribute && node.getAttribute("data-remove")) { uid = Number(node.getAttribute("data-remove")); break; } node = node.parentNode; }
    if (uid === null || busy()) return;
    for (i = 0; i < items.length; i++) if (items[i].uid === uid) { items[i].freed = true; items.splice(i, 1); break; }
    renderStrip();
  }
  function freeItems(list) { var i; for (i = 0; i < list.length; i++) list[i].freed = true; }

  /* ---------- загрузка ---------- */
  function uploadError(item, status, text) {
    var data = null, e;
    try { data = JSON.parse(text); } catch (x) {}
    if (status === 401) return fail("Сессия завершена. Войдите снова.", "auth");
    if (status === 0) return fail("Не удалось загрузить «" + shortName(item.file.name) + "». Проверьте соединение и повторите.");
    if (data && data.error) { e = fail("«" + shortName(item.file.name) + "»: " + data.error); return e; }
    if (status === 413) return fail(item.kind === "image" ? "Фото должно быть не больше 20 МБ." : item.kind === "file" ? "Файл должен быть не больше 100 МБ." : "Видео должно быть не больше 90 МБ.");
    if (status === 503) return fail("Хранилище файлов на сервере пока недоступно.");
    if (status === 404 || status === 405) return fail(item.kind === "file" ? "Сервер пока не поддерживает отправку файлов." : "Сервер пока не поддерживает отправку фото и видео.");
    return fail("Сервер отклонил «" + shortName(item.file.name) + "» (код " + status + ").");
  }
  function uploadOne(item, mine, cb) {
    item.state = "uploading"; item.percent = 0; item.error = "";
    if (mine.attached) paintItemState(item);
    prepareBody(item, function () { sendOne(item, mine, cb); });
  }
  // Крупные снимки с телефона (5-10 МБ, 4000+ пикселей) перед отправкой уменьшаем до 2560 px по длинной стороне: так они грузятся в разы быстрее
  // и у получателей. Только JPEG и только там, где браузер сам применяет поворот EXIF при рисовании на canvas (иначе снимок мог бы лечь набок);
  // при любой неудаче уходит оригинал.
  var SEND_LONG = 2560, SEND_MIN_BYTES = 1500000;
  function canResize() {
    try {
      var c = document.createElement("canvas");
      return typeof c.toBlob === "function" && !!(window.CSS && CSS.supports && CSS.supports("image-orientation", "from-image"));
    } catch (e) { return false; }
  }
  function prepareBody(item, cb) {
    var file = item.file, url, img, done = false;
    function finish(blob) {
      if (done) return;
      done = true; img.onload = img.onerror = null; freeUrl(url);
      if (blob && blob.size && blob.size < file.size * 0.85) item.body = blob;
      cb();
    }
    if (item.body || item.kind !== "image" || String(file.type).toLowerCase() !== "image/jpeg" || file.size < SEND_MIN_BYTES || !canResize()) { cb(); return; }
    url = makeUrl(file);
    if (!url) { cb(); return; }
    img = new Image();
    img.onload = function () {
      var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height, scale, canvas, ctx;
      if (!w || !h) { finish(null); return; }
      scale = Math.min(1, SEND_LONG / Math.max(w, h));
      try {
        canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(w * scale)); canvas.height = Math.max(1, Math.round(h * scale));
        ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(function (blob) { canvas.width = canvas.height = 1; finish(blob); }, "image/jpeg", 0.86);
      } catch (e) { finish(null); }
    };
    img.onerror = function () { finish(null); };
    window.setTimeout(function () { finish(null); }, 20000);
    img.src = url;
  }
  function sendOne(item, mine, cb) {
    http("POST", "/media/upload?type=" + item.kind + (item.kind === "file" ? "&name=" + encodeURIComponent(item.file.name || "file") : ""), {
      body: item.body || item.file, contentType: "application/octet-stream", timeout: 15 * 60000, isUpload: true,
      progress: function (frac) {
        var p = Math.min(99, Math.round(frac * 100));
        if (p !== item.percent) { item.percent = p; if (mine.attached) paintItemState(item); }
      },
      done: function (status, body, text) {
        var data = null;
        try { data = JSON.parse(text); } catch (x) {}
        item.state = "";
        if (status === 201 && data && data.ok && Number(data.mediaId) > 0) { item.mediaId = Number(data.mediaId); cb(null); return; }
        var problem = uploadError(item, status, text);
        item.error = problem.message;
        cb(problem);
      }
    });
  }
  // Загружает все выбранные файлы по очереди. Уже загруженные при повторе не отправляются заново.
  // cb(err, ids, release): после ответа на «send» app.js вызывает release(true|false).
  function upload(cb) {
    var mine, index = 0;
    if (busy()) { cb(fail("Файлы ещё отправляются.")); return; }
    mine = job = { items: items, attached: true, released: false };
    function release(ok) {
      if (mine.released) return;
      mine.released = true;
      if (job === mine) job = null;
      if (ok || !mine.attached) {
        freeItems(mine.items);
        if (mine.attached) items = [];
      }
      if (mine.attached) renderStrip();
    }
    renderStrip();
    function next() {
      var item, ids = [], i;
      while (index < mine.items.length && mine.items[index].mediaId) index += 1;
      if (index >= mine.items.length) {
        for (i = 0; i < mine.items.length; i++) ids.push(mine.items[i].mediaId);
        cb(null, ids, release);
        return;
      }
      item = mine.items[index];
      uploadOne(item, mine, function (err) {
        if (mine.attached) paintItemState(item);
        if (err) { release(false); cb(err); return; }
        if (mine.attached) paintItemState(item);
        index += 1; next();
      });
    }
    next();
  }

  /* ---------- вложения в сообщении ---------- */
  // has — есть фото или видео (плитки), hasFiles — есть файлы и документы (карточки)
  function countKind(m, files) {
    var list = m && m.attachments, i, n = 0;
    for (i = 0; list && i < list.length; i++) if (list[i] && ((list[i].mediaType === "file") === files) && Number(list[i].id) > 0) n += 1;
    return n;
  }
  function has(m) { return countKind(m, false) > 0; }
  function hasFiles(m) { return countKind(m, true) > 0; }
  var fileNames = {}, fileBusy = {};
  function extOf(name) { var m = /\.([A-Za-z0-9]{1,12})$/.exec(String(name || "")); return m ? m[1].toLowerCase() : ""; }
  function extLabel(name) { var e = extOf(name); return e ? e.slice(0, 4).toUpperCase() : "FILE"; }
  /* ---------- голосовые сообщения ----------
     гс — обычный файл с именем voice_<секунды>.<webm|ogg|m4a>, отдельного типа на сервере нет.
     Запись и кнопка с жестами — в js/voice.js; здесь плеер и добавление записанного файла в сообщение. */
  var sharedAudio = null, voiceRate = 1, vq = null;
  var suppressClickUntil = 0, player = null, WAVE_BARS = 34, playedVoices = {};
  try { playedVoices = JSON.parse(window.localStorage.getItem("avorerxml-voice-played") || "{}") || {}; } catch (e) { playedVoices = {}; }
  function isVoice(name) { return /^voice_\d+\.[a-z0-9]+$/i.test(String(name || "")); }
  function voiceSeconds(name) { var r = /^voice_(\d+)\./i.exec(String(name || "")); return r ? Number(r[1]) : 0; }
  function clock(sec) { sec = Math.max(0, Math.round(sec || 0)); return Math.floor(sec / 60) + ":" + (sec % 60 < 10 ? "0" : "") + (sec % 60); }
  function markPlayed(id) { playedVoices[id] = 1; try { window.localStorage.setItem("avorerxml-voice-played", JSON.stringify(playedVoices)); } catch (e) {} }
  // запись, сделанная кнопкой с микрофоном: кладём в сообщение как единственное вложение
  function addVoice(file) {
    var item;
    if (!file || !file.size || items.length || busy()) return false;
    item = { uid: ++seq, file: file, kind: "file", thumb: "", mediaId: 0, error: "", percent: 0, state: "", freed: false };
    items.push(item); renderStrip();
    return true;
  }
  // «волна» без анализа файла: высоты столбиков получаем из номера вложения, у одного гс они всегда одинаковые
  function waveHtml(id) {
    var seed = (Number(id) * 2654435761) % 4294967296, out = "", i, h;
    for (i = 0; i < WAVE_BARS; i++) {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      h = 22 + Math.round((seed / 4294967296) * 78);
      if (i % 9 === 0) h = Math.max(18, h - 30);
      out += '<i style="height:' + h + '%"></i>';
    }
    return out;
  }
  function nextFrame(fn) { var r = window.requestAnimationFrame || window.webkitRequestAnimationFrame; return r ? r.call(window, fn) : window.setTimeout(fn, 33); }
  function stopPlayer(keepBar) {
    var p = player, node;
    if (!p) { if (!keepBar) hideBar(); return; }
    player = null;
    if (!keepBar) hideBar();
    try { p.audio.pause(); } catch (e) {}
    freeUrl(p.url); if (p.url2) freeUrl(p.url2);
    node = p.node;
    if (node) { node.className = "att-voice" + (node.getAttribute("data-new") === "1" ? " fresh" : ""); setVoiceFill(node, 0); setVoiceTime(node, 0); }
  }
  function setVoiceFill(node, ratio) {
    var wave = node.getElementsByClassName("att-voice-wave")[0], bars, i, pos, lit, part, key;
    if (!wave) return;
    bars = wave.children; pos = Math.max(0, Math.min(1, ratio)) * bars.length; lit = Math.floor(pos); part = pos - lit;
    key = lit + ":" + Math.round(part * 8);
    if (wave.getAttribute("data-fill") === key) return;   // ничего не изменилось: не трогаем DOM
    wave.setAttribute("data-fill", key);
    for (i = 0; i < bars.length; i++) {
      bars[i].className = i < lit ? "on" : "";
      bars[i].style.opacity = i === lit && part > 0 ? String(0.35 + 0.65 * part) : "";
      if (i === lit && part > 0) bars[i].className = "on";
    }
  }
  function setVoiceTime(node, played) {
    var t = node.getElementsByClassName("att-voice-time")[0], total = Number(node.getAttribute("data-sec")) || 0;
    if (t) t.innerHTML = clock(played > 0 ? played : total);
  }
  // WAV из расшифрованного звука: для случаев, когда сам элемент audio не принял файл
  function decodeToWav(blob, ok, fail) {
    var C = window.AudioContext || window.webkitAudioContext, reader, ctx;
    if (!C || !window.FileReader || !blob) { fail(); return; }
    reader = new window.FileReader();
    reader.onerror = function () { fail(); };
    reader.onload = function () {
      var done = false;
      function good(buf) {
        var n, rate, ch, data, view, i, c, v, o, wav;
        if (done) return; done = true;
        try { ctx.close(); } catch (e) {}
        n = buf.length; rate = buf.sampleRate; ch = buf.numberOfChannels;
        data = new window.ArrayBuffer(44 + n * 2); view = new window.DataView(data);
        function str(at, t) { var k; for (k = 0; k < t.length; k++) view.setUint8(at + k, t.charCodeAt(k)); }
        str(0, "RIFF"); view.setUint32(4, 36 + n * 2, true); str(8, "WAVE"); str(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
        view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
        str(36, "data"); view.setUint32(40, n * 2, true);
        o = 44;
        for (i = 0; i < n; i++) {
          v = 0; for (c = 0; c < ch; c++) v += buf.getChannelData(c)[i];
          v = Math.max(-1, Math.min(1, v / ch));
          view.setInt16(o, v < 0 ? v * 32768 : v * 32767, true); o += 2;
        }
        wav = makeUrl(new window.Blob([data], { type: "audio/wav" }));
        ok(wav);
      }
      function bad() { if (done) return; done = true; try { ctx.close(); } catch (e) {} fail(); }
      try {
        ctx = new C();
        var p = ctx.decodeAudioData(reader.result, good, bad);
        if (p && p.then) p.then(good, bad);
      } catch (e2) { bad(); }
    };
    reader.readAsArrayBuffer(blob);
  }
  // play() может отказать по безобидным причинам: не считаем это ошибкой и не рвём воспроизведение
  function onPlayRejected(err, mine, node, audio) {
    var name = err && err.name ? err.name : "";
    if (player !== mine) return;
    if (name === "NotSupportedError") return;   // формат не принят: дальше сработает onerror и запасной путь через WAV
    if (name === "AbortError") {                // запрос прервала смена источника или пауза: пробуем ещё раз
      if (!mine.retried) { mine.retried = true; window.setTimeout(function () { if (player === mine) { try { var p2 = audio.play(); if (p2 && p2.catch) p2.catch(function (e2) { onPlayRejected(e2, mine, node, audio); }); } catch (e3) {} } }, 120); }
      return;
    }
    if (name === "NotAllowedError") {           // браузер требует нового касания: оставляем звук загруженным, следующее нажатие запустит его
      node.className = "att-voice paused";
      return;
    }
    stopPlayer(); say("Не удалось воспроизвести голосовое сообщение" + (name ? " (" + name + ")" : ""));
  }
  // тип звука по первым байтам: имя файла может не совпадать с содержимым
  function sniffAudio(blob, fallback, done) {
    var reader, finished = false;
    function end(m) { if (!finished) { finished = true; done(m || fallback); } }
    if (!window.FileReader || !blob || !blob.slice) { end(); return; }
    try {
      reader = new window.FileReader();
      reader.onerror = function () { end(); };
      reader.onload = function () {
        var b = new Uint8Array(reader.result), str = function (from, len) { var t = "", i; for (i = from; i < from + len && i < b.length; i++) t += String.fromCharCode(b[i]); return t; };
        if (b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3) end("audio/webm");
        else if (str(0, 4) === "OggS") end("audio/ogg");
        else if (str(4, 4) === "ftyp") end("audio/mp4");
        else if (str(0, 4) === "RIFF" && str(8, 4) === "WAVE") end("audio/wav");
        else if (str(0, 3) === "ID3" || (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0)) end("audio/mpeg");
        else end();
      };
      reader.readAsArrayBuffer(blob.slice(0, 16));
      window.setTimeout(function () { end(); }, 1500);
    } catch (e) { end(); }
  }
  // WebM/Ogg старые iPhone открыть не могут вообще — говорим об этом прямо, а не просто «код 4»
  function failText(p, code) {
    if (p && /webm|ogg/.test(p.real || "") && /iPhone|iPad|iPod/.test(window.navigator.userAgent || "")) return "Этот iPhone не воспроизводит такой формат (WebM). Обновите iOS; новые голосовые уже отправляются в понятном ему формате";
    return "Не удалось воспроизвести голосовое сообщение (код " + code + ")";
  }
  function loadVoice(node, startRatio) {
    var id = Number(node.getAttribute("data-voice")), name = fileNames[id] || "voice_0.webm", mime, mine;
    mime = /m4a$/i.test(name) ? "audio/mp4" : /wav$/i.test(name) ? "audio/wav" : /ogg$/i.test(name) ? "audio/ogg" : "audio/webm";
    stopPlayer(true);
    node.className = "att-voice loading";
    mine = player = { node: node, audio: null, url: "" };
    showBar(node);
    http("GET", "/media/file/" + id, { responseType: "blob", timeout: 120000, done: function (status, body) {
      if (player !== mine) return;
      if (status === 401) { stopPlayer(); try { options.onAuth(); } catch (e) {} return; }
      if (status !== 200 || !body) { stopPlayer(); say("Не удалось загрузить голосовое сообщение"); return; }
      mine.body = body;
      sniffAudio(body, mime, function (realMime) { if (player !== mine) return; begin(realMime); });
    } });
    function begin(realMime) {
      mine.real = realMime;
      var audio, total = Number(node.getAttribute("data-sec")) || 0, body = mine.body;
      mine.url = makeUrl(new window.Blob([body], { type: realMime }));
      // один и тот же элемент для всех голосовых: iOS разрешает следующему без нажатия, только если звук уже был запущен пальцем
      audio = sharedAudio || (sharedAudio = new window.Audio()); mine.audio = audio;
      if (window.AvorerAudio) window.AvorerAudio.prepare(audio);
      audio.onended = function () {
        var next;
        if (player !== mine) return;
        // по очереди: следующее голосовое ниже по чату (в том числе пришедшее во время прослушивания)
        next = neighbour(node, 1);
        if (next) loadVoice(next, 0); else stopPlayer();
      };
      audio.onerror = function () {
        var code = audio.error && audio.error.code ? audio.error.code : 0;
        if (player !== mine) return;
        // запасной путь: браузер не смог открыть файл сам — расшифровываем звук и проигрываем как WAV
        if (!mine.wav) { mine.wav = true; decodeToWav(mine.body, function (wavUrl) { if (player !== mine) { freeUrl(wavUrl); return; } mine.url2 = wavUrl; audio.src = wavUrl; try { var pr2 = audio.play(); if (pr2 && pr2.catch) pr2.catch(function () {}); } catch (e3) {} }, function () { if (player === mine) { stopPlayer(); say(failText(mine, code)); } }); return; }
        stopPlayer(); say(failText(mine, code));
      };
      audio.ontimeupdate = function () {
        var d = audio.duration && isFinite(audio.duration) ? audio.duration : total;
        if (d && player === mine && !mine.seeking) { setVoiceFill(node, audio.currentTime / d); setVoiceTime(node, audio.currentTime); }
      };
      // плавный ход: опрашиваем время каждый кадр, а не раз в четверть секунды, как timeupdate
      (function tick() {
        var d;
        if (player !== mine || !mine.audio) return;
        d = audio.duration && isFinite(audio.duration) ? audio.duration : total;
        if (d && !audio.paused && !mine.seeking) { setVoiceFill(node, audio.currentTime / d); setVoiceTime(node, audio.currentTime); }
        paintBar();
        nextFrame(tick);
      }());
      audio.onloadedmetadata = function () {
        var d = audio.duration && isFinite(audio.duration) ? audio.duration : total;
        if (startRatio > 0 && d) { try { audio.currentTime = d * startRatio; } catch (e) {} }
      };
      audio.src = mine.url;
      try { audio.defaultPlaybackRate = voiceRate; audio.playbackRate = voiceRate; } catch (e3) {}
      if (node.getAttribute("data-mine") !== "1") {
        markPlayed(id); node.setAttribute("data-new", "0");
        if (options && options.onPlayed && Number(node.getAttribute("data-msg")) > 0) { try { options.onPlayed(Number(node.getAttribute("data-msg"))); } catch (e0) {} }
      }
      node.className = "att-voice playing";
      try { var pr = audio.play(); if (pr && pr.catch) pr.catch(function (err) { onPlayRejected(err, mine, node, audio); }); } catch (e2) { stopPlayer(); }
    }
  }
  /* ---------- узкая панель плеера под шапкой чата: очередь голосовых сверху вниз ---------- */
  var MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
  var ICON_PLAY = '<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="currentColor"><path d="M7 5v14l12-7z"/></svg>';
  var ICON_PAUSE = '<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';
  function voiceNodes() {
    var box = document.getElementById("messages");
    return box ? Array.prototype.slice.call(box.querySelectorAll(".att-voice")) : [];
  }
  function neighbour(node, dir) {
    var list = voiceNodes(), i = list.indexOf(node);
    return i < 0 ? null : list[i + dir] || null;
  }
  function barInit() {
    var root;
    if (vq) return vq;
    root = document.getElementById("voiceQueue");
    if (!root) return null;
    vq = { root: root, panel: document.getElementById("chatPanel"), area: document.getElementById("messageArea"), prev: document.getElementById("vqPrev"),
      play: document.getElementById("vqPlay"), next: document.getElementById("vqNext"), title: document.getElementById("vqTitle"), time: document.getElementById("vqTime"),
      close: document.getElementById("vqClose"), on: false, node: null, paused: null, timeText: "", hasNext: null, frames: 0 };
    vq.prev.onclick = function () {
      var before;
      if (!player) return;
      // как везде: первое нажатие начинает текущее заново, второе подряд переключает на предыдущее
      if (player.audio && player.audio.currentTime > 1.5) { try { player.audio.currentTime = 0; } catch (e) {} paintBar(true); return; }
      before = neighbour(player.node, -1);
      if (before) loadVoice(before, 0); else if (player.audio) { try { player.audio.currentTime = 0; } catch (e2) {} }
    };
    vq.next.onclick = function () {
      var after;
      if (!player) return;
      after = neighbour(player.node, 1);
      if (after) loadVoice(after, 0);   // последнего нет: стрелка серая и ничего не делает
    };
    vq.play.onclick = function () { if (player) { toggleVoice(player.node); paintBar(true); } };
    vq.close.onclick = function () { stopPlayer(); };
    return vq;
  }
  function whenText(ts) {
    var d = new Date(Number(ts)), now = new Date();
    if (isNaN(d.getTime())) return "";
    return d.getDate() + " " + MONTHS[d.getMonth()] + (d.getFullYear() !== now.getFullYear() ? " " + d.getFullYear() : "") + " в " + d.getHours() + ":" + (d.getMinutes() < 10 ? "0" : "") + d.getMinutes();
  }
  function barLayout(on) {
    var b = barInit(), area, from;
    if (!b || b.on === on) return;
    b.on = on; area = b.area;
    from = area ? area.scrollHeight - area.scrollTop - area.clientHeight : 0;   // чтобы низ чата не уезжал под панель
    b.root.className = on ? "vq" : "vq hidden";
    b.panel.className = b.panel.className.replace(/\s*\bhas-vq\b/g, "") + (on ? " has-vq" : "");
    if (area) area.scrollTop = Math.max(0, area.scrollHeight - area.clientHeight - from);
  }
  function showBar(node) {
    var b = barInit(), mineNode;
    if (!b) return;
    barLayout(true);
    mineNode = node.getAttribute("data-mine") === "1";
    b.title.innerHTML = '<b>' + (mineNode ? "Вы" : esc(node.getAttribute("data-from") || "")) + '</b> ' + esc(whenText(node.getAttribute("data-ts")));
    b.node = node; b.paused = null; b.timeText = ""; b.hasNext = null; b.frames = 0;
    paintBar(true);
  }
  function hideBar() {
    var b = vq;
    if (!b || !b.on) return;
    barLayout(false);
    b.node = null;
  }
  function paintBar(force) {
    var b = vq, paused, t, text, hn;
    if (!b || !b.on || !player) return;
    paused = !!(player.audio && player.audio.paused);
    if (force || b.paused !== paused) {
      b.paused = paused;
      b.play.innerHTML = paused ? ICON_PLAY : ICON_PAUSE;
      b.play.setAttribute("aria-label", paused ? "Продолжить" : "Пауза");
    }
    t = player.audio ? Math.floor(player.audio.currentTime || 0) : 0;
    text = Math.floor(t / 60) + ":" + (t % 60 < 10 ? "0" : "") + (t % 60);
    if (b.timeText !== text) { b.timeText = text; b.time.textContent = text; }
    if (force || b.frames % 45 === 0) {
      hn = !!neighbour(player.node, 1);
      if (b.hasNext !== hn) { b.hasNext = hn; b.next.className = hn ? "vq-btn" : "vq-btn is-off"; }
    }
    b.frames += 1;
  }
  function toggleVoice(node) {
    var same = player && player.node === node;
    if (same && player.audio) {
      if (player.audio.paused) { player.audio.play(); node.className = "att-voice playing"; } else { player.audio.pause(); node.className = "att-voice paused"; }
      paintBar(true);
      return;
    }
    if (same) return;   // ещё грузится
    loadVoice(node, 0);
  }
  // перемотка: нажатие и перетаскивание по «волне»
  function seekRatio(wave, event) {
    var rect = wave.getBoundingClientRect(), x = event.touches && event.touches.length ? event.touches[0].clientX : event.changedTouches && event.changedTouches.length ? event.changedTouches[0].clientX : event.clientX;
    return Math.max(0, Math.min(1, (x - rect.left) / Math.max(1, rect.width)));
  }
  function startSeek(event) {
    var wave = up(event.target, "att-voice-wave", this), node = wave && up(wave, "att-voice", this), same, move, end, ratio, total;
    if (!wave || !node) return;
    same = player && player.node === node && player.audio;
    total = Number(node.getAttribute("data-sec")) || 0;
    if (same) player.seeking = true;
    ratio = seekRatio(wave, event);
    setVoiceFill(node, ratio);
    if (event.preventDefault && event.type === "touchstart") { /* прокрутку списка не блокируем: двигаем только по горизонтали */ }
    move = function (e) { ratio = seekRatio(wave, e); setVoiceFill(node, ratio); var d = same && player && player.audio && player.audio.duration && isFinite(player.audio.duration) ? player.audio.duration : total; setVoiceTime(node, d * ratio); };
    end = function () {
      document.removeEventListener("mousemove", move, false); document.removeEventListener("mouseup", end, false);
      document.removeEventListener("touchmove", move, false); document.removeEventListener("touchend", end, false); document.removeEventListener("touchcancel", end, false);
      if (player && player.node === node && player.audio) {
        player.seeking = false;
        var d = player.audio.duration && isFinite(player.audio.duration) ? player.audio.duration : total;
        try { player.audio.currentTime = d * ratio; } catch (e) {}
        if (player.audio.paused) { player.audio.play(); node.className = "att-voice playing"; }
      } else loadVoice(node, ratio); suppressClickUntil = new Date().getTime() + 400;
    };
    document.addEventListener("mousemove", move, false); document.addEventListener("mouseup", end, false);
    document.addEventListener("touchmove", move, false); document.addEventListener("touchend", end, false); document.addEventListener("touchcancel", end, false);
    suppressClickUntil = new Date().getTime() + 600;
  }
  /* ---------- файлы в чате: автозагрузка, кружок прогресса, пауза, открытие ----------
     Файл качается частями по 512 КБ (заголовок Range), поэтому паузу можно поставить и продолжить с того же места. */
  var fdl = {}, CHUNK = 524288, AUTO_MAX = 25 * 1024 * 1024, RING = 125.66, fileActive = 0, fileWaiting = [];
  function fmtPair(loaded, total) {
    if (total >= 1048576) return (loaded / 1048576).toFixed(1).replace(".", ",") + " / " + (total / 1048576).toFixed(1).replace(".", ",") + " МБ";
    return Math.round(loaded / 1024) + " / " + Math.max(1, Math.round(total / 1024)) + " КБ";
  }
  function fileEntry(id, total) {
    if (!fdl[id]) fdl[id] = { id: id, total: Number(total) || 0, loaded: 0, chunks: [], status: "idle", blob: null, path: "", req: null, started: false };
    if (total && !fdl[id].total) fdl[id].total = Number(total);
    return fdl[id];
  }
  function fileState(id) { return fdl[id] ? fdl[id].status : "idle"; }
  function paintFile(id) {
    var e = fdl[id], nodes = document.querySelectorAll('.att-file[data-file="' + id + '"]'), i, node, size, ring, ratio;
    if (!e) return;
    ratio = e.total ? Math.min(1, e.loaded / e.total) : 0;
    for (i = 0; i < nodes.length; i++) {
      node = nodes[i];
      node.className = "att-file is-" + e.status;
      size = node.getElementsByClassName("att-file-size")[0];
      if (size) size.innerHTML = e.status === "loading" || e.status === "paused" ? fmtPair(e.loaded, e.total) : fmtSize(e.total);
      ring = node.getElementsByClassName("afi-prog")[0];
      if (ring) ring.setAttribute("stroke-dashoffset", String(RING * (1 - Math.max(0.06, ratio))));
    }
  }
  function finishFile(e, blob) {
    var L = window.AvorerLocalCache;
    e.blob = blob; e.chunks = []; e.status = "done"; e.loaded = e.total = e.total || blob.size; e.req = null;
    if (L && L.put && !e.cached) { try { L.put("f" + e.id, blob, "files", fileNames[e.id] || "file"); } catch (x) {} }
    fileActive -= 1; paintFile(e.id); nextFile();
  }
  function nextFile() {
    var id;
    while (fileActive < 2 && fileWaiting.length) { id = fileWaiting.shift(); if (fdl[id] && fdl[id].status === "loading" && !fdl[id].req) pumpFile(fdl[id]); }
  }
  function pumpFile(e) {
    var to;
    if (e.status !== "loading" || e.req) return;
    fileActive += 1;
    chunkFile(e);
  }
  function chunkFile(e) {
    var from = e.loaded, to = e.total ? Math.min(e.total, from + CHUNK) - 1 : from + CHUNK - 1;
    e.req = http("GET", "/media/file/" + e.id, { responseType: "blob", timeout: 60000, headers: { Range: "bytes=" + from + "-" + to }, done: function (status, body) {
      e.req = null;
      if (e.status !== "loading") { fileActive -= 1; nextFile(); return; }   // пауза: частичный ответ отбрасываем
      if (status === 401) { fileActive -= 1; e.status = "paused"; paintFile(e.id); try { options.onAuth(); } catch (x) {} return; }
      if (status === 200 && body) { e.cached = body.size > 0 && from === 0 && !e.chunks.length && !!window.AvorerLocalCache; finishFile(e, body); return; }
      if (status === 206 && body) {
        e.chunks.push(body); e.loaded += body.size; paintFile(e.id);
        if (!e.total || e.loaded < e.total) { if (!body.size) { fileActive -= 1; e.status = "paused"; paintFile(e.id); return; } chunkFile(e); return; }
        finishFile(e, new window.Blob(e.chunks, { type: "application/octet-stream" }));
        return;
      }
      if (status === 416 && e.loaded) { finishFile(e, new window.Blob(e.chunks, { type: "application/octet-stream" })); return; }
      fileActive -= 1; e.status = "paused"; paintFile(e.id);
      say(status === 404 ? "Файл недоступен." : "Не удалось скачать файл. Нажмите на него, чтобы продолжить.");
      nextFile();
    } });
  }
  function startFile(id, total) {
    var e = fileEntry(id, total);
    if (e.status === "done" || e.status === "loading") return;
    e.status = "loading"; e.started = true; paintFile(id);
    if (fileActive < 2) pumpFile(e); else fileWaiting.push(id);
  }
  function pauseFile(id) {
    var e = fdl[id];
    if (!e || e.status !== "loading") return;
    e.status = "paused"; paintFile(id);
    if (e.req) { try { e.req.abort(); } catch (x) {} }
  }
  function openFileById(id) {
    var e = fdl[id], L = window.AvorerLocalCache, name = fileNames[id] || "file", url;
    if (!e || !e.blob) return;
    if (L && L.request) {
      if (e.path) { L.request("avorerxml-local-open-file", { path: e.path }); return; }
      L.save(e.blob, name, function (ok, where) {
        if (!ok) { say("Не удалось сохранить файл"); return; }
        e.path = where; say("Сохранено: " + where, 6000);
        L.request("avorerxml-local-open-file", { path: where });
      });
      return;
    }
    url = makeUrl(e.blob);
    saveFile(e.blob, name, url, function () { freeUrl(url); });
  }
  // нажатие на карточку: скачать, поставить на паузу, продолжить или открыть
  function fileAction(id, total) {
    var st = fileState(id);
    if (st === "done") openFileById(id);
    else if (st === "loading") pauseFile(id);
    else startFile(id, total);
  }
  function scanFiles(area, rect) {
    var nodes = area.getElementsByClassName("att-file"), i, node, box, id, e, total;
    for (i = 0; i < nodes.length; i++) {
      node = nodes[i]; id = Number(node.getAttribute("data-file")); total = Number(node.getAttribute("data-size")) || 0;
      e = fileEntry(id, total);
      if (e.status !== "idle" || e.started) { if (node.className.indexOf("is-" + e.status) < 0) paintFile(id); continue; }
      box = node.getBoundingClientRect();
      if (box.bottom < rect.top - PREFETCH || box.top > rect.bottom + PREFETCH) continue;
      if (e.total && e.total <= AUTO_MAX) startFile(id, total);
    }
  }
  // карточки файлов: значок с расширением, имя и размер; нажатие скачивает файл
  // прослушанное раньше (или когда связи не было) отправляем автору заново: иначе у него точка не погаснет
  var syncedPlays = {};
  function syncPlayed(messageId) {
    if (!(messageId > 0) || syncedPlays[messageId]) return;
    syncedPlays[messageId] = 1;
    window.setTimeout(function () { try { if (options && options.onPlayed) options.onPlayed(messageId); } catch (e) {} }, 700);
  }
  function filesHtml(m, mine, myLogin) {
    var list = m && m.attachments, i, a, id, name, out = "", fresh, by = m && m.voiceListenedBy || [], k, heard = false;
    for (k = 0; k < by.length; k++) if (String(by[k]).toLowerCase() === String(myLogin || "").toLowerCase()) heard = true;
    for (i = 0; list && i < list.length; i++) {
      a = list[i] || {}; id = Number(a.id);
      if (a.mediaType !== "file" || !(id > 0)) continue;
      name = String(a.name || "Файл"); fileNames[id] = name;
      if (isVoice(name)) {
        // у своего сообщения точка горит, пока его не прослушает кто-то другой; у чужого — пока не прослушаю я
        fresh = mine ? !by.length : !(playedVoices[id] || heard);
        if (!mine && !heard && playedVoices[id]) syncPlayed(Number(m.id));
        out += '<div class="att-voice' + (fresh ? ' fresh' : '') + '" data-voice="' + id + '" data-from="' + esc(m.from || "") + '" data-ts="' + (Number(m.time) || 0) + '" data-msg="' + Number(m.id) + '" data-mine="' + (mine ? 1 : 0) + '" data-new="' + (fresh ? 1 : 0) + '" data-sec="' + voiceSeconds(name) + '" role="button" tabindex="0" aria-label="Голосовое сообщение">' +
          '<span class="att-voice-btn"></span><span class="att-voice-main"><span class="att-voice-wave">' + waveHtml(id) + '</span>' +
          '<span class="att-voice-meta"><span class="att-voice-time">' + clock(voiceSeconds(name)) + '</span>, ' + fmtSize(a.sizeBytes) + '<i class="att-voice-dot"></i></span></span></div>';
        continue;
      }
      var fe = fileEntry(id, a.sizeBytes);
      out += '<div class="att-file is-' + fe.status + '" data-file="' + id + '" data-size="' + (Number(a.sizeBytes) || 0) + '" role="button" tabindex="0" aria-label="Файл ' + esc(name) + '">' +
        '<span class="att-file-icon"><span class="afi-ext">' + esc(extLabel(name)) + '</span>' +
        '<svg class="afi-ring" viewBox="0 0 44 44" aria-hidden="true" focusable="false"><circle class="afi-track" cx="22" cy="22" r="20"/><circle class="afi-prog" cx="22" cy="22" r="20" stroke-dasharray="125.66" stroke-dashoffset="' + (RING * (1 - Math.max(0.06, fe.total ? fe.loaded / fe.total : 0))) + '"/></svg>' +
        '<span class="afi-glyph afi-down"></span><span class="afi-glyph afi-pause"></span></span>' +
        '<span class="att-file-text"><span class="att-file-name">' + esc(name) + '</span><span class="att-file-size">' + (fe.status === "loading" || fe.status === "paused" ? fmtPair(fe.loaded, fe.total) : fmtSize(a.sizeBytes)) + '</span></span></div>';
    }
    return out;
  }
  function html(m) {
    var list = m && m.attachments, i, a, id, images = "", videos = "", count = 0, vcount = 0, out = "", last = null, fit = null, d, vsz, vwidth = 0, style;
    if (!list || !list.length) return "";
    for (i = 0; i < list.length; i++) {
      a = list[i] || {}; id = Number(a.id);
      if (!(id > 0)) continue;
      if (a.mediaType === "file") continue;
      if (a.mediaType === "video") {
        d = dimOf(a); vsz = d ? oneSize(d.w, d.h) : null;
        if (vsz && vsz.w > vwidth) vwidth = vsz.w;
        vcount += 1;
        videos += '<div class="att-tile att-video" data-media="' + id + '" data-state="idle"' + (vsz ? ' data-fit="1" style="padding-top:' + vsz.pad + '%"' : '') + ' role="button" tabindex="0" aria-label="Воспроизвести видео">' +
          '<span class="att-play"></span><span class="att-spin"></span><span class="att-meta">Видео' + (a.sizeBytes ? ' · ' + fmtSize(a.sizeBytes) : '') + '</span><span class="att-note"></span></div>';
      } else {
        // каждое фото — отдельная сетка в своих пропорциях, друг под другом (а не мозаика из квадратов в половину ширины)
        d = dimOf(a); fit = d ? oneSize(d.w, d.h) : null;
        images += '<div class="att-grid att-images att-one"' + (fit ? ' style="width:' + fit.w + 'px"' : '') + '><div class="att-tile att-image" data-media="' + id + '" data-state="idle"' + (fit ? ' style="padding-top:' + fit.pad + '%"' : '') + ' role="button" tabindex="0" aria-label="Открыть фото"><span class="att-spin"></span><span class="att-note"></span></div></div>';
        count += 1; last = a;
      }
    }
    out += images;
    if (videos) out += '<div class="att-grid att-videos"' + (vwidth ? ' style="width:' + vwidth + 'px"' : '') + '>' + videos + '</div>';
    return out;
  }
  // Размер одиночного фото: ширина до ONE_MAX_W, высота до ONE_MAX_H, пропорции снимка сохраняются (без обрезки и рамок)
  // Размеры фото и видео по id запоминаем (в памяти и в localStorage): при повторном входе в чат плитки сразу нужной формы, без прыжков
  var DIM_KEY = "avorerxml-media-dims", DIM_MAX = 800;
  function loadDims() {
    var raw, data, k;
    try { raw = window.localStorage.getItem(DIM_KEY); data = raw ? JSON.parse(raw) : null; } catch (e) { data = null; }
    if (data && typeof data === "object") for (k in data) { if (data.hasOwnProperty(k) && data[k] && data[k][0] > 0 && data[k][1] > 0) vsize[k] = { w: data[k][0], h: data[k][1] }; }
  }
  function setDim(id, w, h) {
    if (!(w > 0 && h > 0)) return;
    vsize[id] = { w: w, h: h };
    if (dimSaveTimer) return;
    dimSaveTimer = window.setTimeout(function () {
      var out = {}, keys = [], k, i;
      dimSaveTimer = null;
      for (k in vsize) if (vsize.hasOwnProperty(k)) keys.push(k);
      keys = keys.slice(-DIM_MAX);
      for (i = 0; i < keys.length; i++) out[keys[i]] = [vsize[keys[i]].w, vsize[keys[i]].h];
      try { window.localStorage.setItem(DIM_KEY, JSON.stringify(out)); } catch (e) {}
    }, 1500);
  }
  function dimOf(a) {
    var id = Number(a && a.id), w = Number(a && a.width), h = Number(a && a.height);
    if (w > 0 && h > 0) return { w: w, h: h };
    return vsize[id] || null;
  }
  // Размер снимка из первых байт файла (JPEG с поворотом EXIF, PNG, WebP, GIF) — чтобы плитка была нужной формы ещё до загрузки фото
  function imageSize(buf) {
    var b = new Uint8Array(buf), n = b.length, i, m, len, w, h, o, le, orient = 1, k, cnt, ifd, e;
    function r16(at, little) { return little ? b[at] | (b[at + 1] << 8) : (b[at] << 8) | b[at + 1]; }
    function r32(at, little) { return little ? (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0 : ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0; }
    if (n > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { w: r32(16), h: r32(20) };
    if (n > 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return { w: r16(6, true), h: r16(8, true) };
    if (n > 30 && b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45) {
      if (b[12] === 0x56 && b[13] === 0x50 && b[14] === 0x38 && b[15] === 0x58) return { w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
      if (b[15] === 0x4c) return { w: 1 + (((b[22] & 0x3f) << 8) | b[21]), h: 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)) };
      if (b[15] === 0x20) return { w: (b[26] | (b[27] << 8)) & 0x3fff, h: (b[28] | (b[29] << 8)) & 0x3fff };
      return null;
    }
    if (n < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
    i = 2;
    while (i + 9 < n) {
      if (b[i] !== 0xff) { i++; continue; }
      m = b[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      len = (b[i + 2] << 8) | b[i + 3];
      if (m === 0xe1 && len >= 14 && b[i + 4] === 0x45 && b[i + 5] === 0x78 && b[i + 6] === 0x69 && b[i + 7] === 0x66) {
        o = i + 10; le = b[o] === 0x49;
        if (o + 12 < n) {
          ifd = o + r32(o + 4, le);
          if (ifd + 2 < n) { cnt = r16(ifd, le); for (k = 0; k < cnt && ifd + 2 + 12 * k + 10 < n; k++) { e = ifd + 2 + 12 * k; if (r16(e, le) === 0x0112) { orient = r16(e + 8, le); break; } } }
        }
      }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        h = (b[i + 5] << 8) | b[i + 6]; w = (b[i + 7] << 8) | b[i + 8];
        return orient >= 5 && orient <= 8 ? { w: h, h: w } : { w: w, h: h };
      }
      i += 2 + len;
    }
    return null;
  }
  var probeQueue = [], probing = {}, probeFailed = {}, probeActive = 0, PROBE_PARALLEL = 3, PROBE_BYTES = 65536;
  function applyDims(id) {
    var area = el("messageArea"), nodes, i, tile, d = vsize[id];
    if (!area || !d) return;
    nodes = area.getElementsByClassName("att-image");
    for (i = 0; i < nodes.length; i++) {
      tile = nodes[i];
      if (Number(tile.getAttribute("data-media")) === id && hasClass(tile.parentNode, "att-one")) applySize(tile.parentNode, tile, oneSize(d.w, d.h));
    }
  }
  function probePump() {
    while (probeActive < PROBE_PARALLEL && probeQueue.length) probeStart(probeQueue.shift());
  }
  function probeStart(id) {
    var ep = epoch;
    probeActive += 1;
    http("GET", "/media/file/" + id, { responseType: "arraybuffer", headers: { Range: "bytes=0-" + (PROBE_BYTES - 1) }, timeout: 20000, done: function (status, body) {
      var size = null;
      probeActive -= 1; delete probing[id];
      if ((status === 206 || status === 200) && body) { try { size = imageSize(body); } catch (e) { size = null; } }
      if (size && size.w > 0 && size.h > 0 && size.w < 20000 && size.h < 20000) { setDim(id, size.w, size.h); if (ep === epoch) applyDims(id); }
      else probeFailed[id] = true;
      probePump();
    } });
  }
  function wantDims(id) {
    if (vsize[id] || probing[id] || probeFailed[id] || (cache[id] && cache[id].w)) return;
    probing[id] = true; probeQueue.push(id); probePump();
  }
  function oneSize(nw, nh) {
    var ratio = nh / nw, w = Math.min(ONE_MAX_W, Math.max(nw, ONE_MIN_W)), h = w * ratio;
    if (h > ONE_MAX_H) { h = ONE_MAX_H; w = h / ratio; }
    return { w: Math.round(w), pad: Math.round(ratio * 10000) / 100 };
  }
  function applySize(grid, tile, size) {
    var area = el("messageArea"), bubble = up(grid, "message", area), width = size.w, before, rect, gone, bubbleRect;
    if (hasClass(grid, "att-videos") && parseInt(grid.style.width, 10) > width) width = parseInt(grid.style.width, 10);   // в одной сетке несколько видео: берём самое широкое
    // пузырь не шире фото/видео: длинная подпись не растягивает его и не оставляет пустоты справа
    if (bubble && (hasClass(grid, "att-one") || hasClass(grid, "att-videos"))) {
      var grids = bubble.getElementsByClassName("att-grid"), g, gw, widest = width;
      for (g = 0; g < grids.length; g++) { if (grids[g] === grid) continue; gw = parseInt(grids[g].style.width, 10); if (gw > widest) widest = gw; }   // несколько вложений: пузырь по самому широкому
      bubble.style.maxWidth = Math.min(widest, Math.floor((bubble.parentNode.clientWidth || widest) * 0.88)) + "px";
    }
    if (grid.style.width === width + "px" && tile.style.paddingTop === size.pad + "%") return;
    bubbleRect = bubble ? bubble.getBoundingClientRect() : null;
    before = bubbleRect ? bubbleRect.height : 0;
    rect = area ? area.getBoundingClientRect() : null;
    gone = !!bubbleRect && bubbleRect.bottom <= rect.top;   // сообщение выше видимой области
    var atBottom = !!area && area.scrollHeight - area.scrollTop - area.clientHeight < 140;
    grid.style.width = width + "px"; tile.style.paddingTop = size.pad + "%";
    if (!area) return;
    if (atBottom) area.scrollTop = area.scrollHeight;                                  // чат внизу — остаёмся внизу
    else if (gone && bubble && !NATIVE_ANCHOR) area.scrollTop += bubble.getBoundingClientRect().height - before;   // выше экрана — компенсируем, чтобы картинка под глазами не уезжала
  }
  function fitOne(tile, e) {
    var grid = tile.parentNode;
    if (!hasClass(grid, "att-one") || !e.w || !e.h) return;
    applySize(grid, tile, oneSize(e.w, e.h));
  }
  // Видео: размер известен только из метаданных. Подгружаем их заранее (без самого ролика), чтобы плитка сразу была нужных пропорций
  function fitVideo(tile, w, h) {
    var grid = tile.parentNode;
    if (!(w > 0 && h > 0) || !grid) return;
    applySize(grid, tile, oneSize(w, h));
  }
  // Превью видео: тот же скрытый от касаний <video> показывает первый кадр (preload=metadata + #t=0.1 для iOS).
  // Держим не больше PREVIEW_MAX штук рядом с экраном — старые убираем, чтобы не копить память на iPad 2.
  function dropPreview(video) {
    var at = previews.indexOf(video);
    if (at >= 0) previews.splice(at, 1);
    video.onloadedmetadata = video.onerror = null;
    try { video.removeAttribute("src"); video.load(); } catch (e) {}
    if (video.parentNode) video.parentNode.removeChild(video);
  }
  function keepPoster(id, data) {
    if (!posters[id]) { posterOrder.push(id); if (posterOrder.length > POSTER_MAX) delete posters[posterOrder.shift()]; }
    posters[id] = data;
  }
  function applyPoster(tile, data) {
    tile.style.backgroundImage = 'url("' + data + '")';
    tile.setAttribute("data-probe", "done");
  }
  // Первый кадр ролика — в картинку: так превью видео не нужно грузить заново, а <video> с декодером освобождается сразу.
  // Работает, если браузер дал рисовать кадр на canvas (нужен CORS) и кадр не пустой; иначе остаётся живое превью, как раньше.
  function capturePoster(id, v, tile, ep) {
    var w = v.videoWidth, h = v.videoHeight, scale, canvas, ctx, probe, px, i, bright = false, data = "";
    if (!w || !h || ep !== epoch) return;
    scale = Math.min(1, POSTER_SIDE / Math.max(w, h));
    try {
      canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(w * scale)); canvas.height = Math.max(1, Math.round(h * scale));
      ctx = canvas.getContext("2d");
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
      probe = document.createElement("canvas"); probe.width = probe.height = 8;
      probe.getContext("2d").drawImage(canvas, 0, 0, 8, 8);
      px = probe.getContext("2d").getImageData(0, 0, 8, 8).data;
      for (i = 0; i < px.length; i += 4) if (px[i] > 14 || px[i + 1] > 14 || px[i + 2] > 14) { bright = true; break; }
      if (bright) data = canvas.toDataURL("image/jpeg", 0.7);
      canvas.width = canvas.height = 1;
    } catch (e) { data = ""; }
    if (data.indexOf("data:image") !== 0) return;
    keepPoster(id, data);
    if (document.body.contains(tile) && tile.getAttribute("data-state") !== "playing" && v.parentNode === tile) { applyPoster(tile, data); dropPreview(v); }
  }
  // В приложении для Windows (WebView2) причину сбоя превью пишем в журнал приложения; в браузере ничего не делает.
  function hostLog(id, v, url) {
    var host = window.chrome && window.chrome.webview, info;
    if (!host || !host.postMessage) return;
    try {
      info = "превью видео " + id + " не открылось: код " + (v && v.error ? v.error.code : "-") + (v && v.error && v.error.message ? " (" + v.error.message + ")" : "") +
        ", readyState " + (v ? v.readyState : "-") + ", networkState " + (v ? v.networkState : "-") +
        (url ? ", " + String(url).split("?")[0] : ", без адреса") +
        ", h264=" + (v && v.canPlayType ? v.canPlayType('video/mp4; codecs="avc1.42E01E"') : "?") +
        ", hevc=" + (v && v.canPlayType ? v.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') : "?");
      host.postMessage({ type: "avorerxml-log", message: info });
    } catch (e) {}
  }
  function probeVideo(tile) {
    var id = Number(tile.getAttribute("data-media")), ep = epoch, v, timer, done = false, known = vsize[id], cors = PARALLEL > 2, url0 = "";   // кадр для кэша снимаем только на современных устройствах
    if (known) fitVideo(tile, known.w, known.h);
    if (known && posters[id]) { applyPoster(tile, posters[id]); return; }   // кадр уже есть с прошлого захода в чат
    if (tile.getElementsByClassName("att-preview").length) return;
    tile.setAttribute("data-probe", "wait");
    function finish(ok) {
      if (done) return;
      done = true; window.clearTimeout(timer);
      if (ep !== epoch || !document.body.contains(tile) || tile.getAttribute("data-state") === "playing") { if (v) dropPreview(v); return; }
      if (ok && v.videoWidth > 0 && v.videoHeight > 0) {
        setDim(id, v.videoWidth, v.videoHeight);
        fitVideo(tile, v.videoWidth, v.videoHeight);
        tile.setAttribute("data-probe", "done");
      } else {
        hostLog(id, v, url0);
        if (v) dropPreview(v);
        tile.setAttribute("data-probe", known ? "done" : "");
        if (!known) { fitVideo(tile, 16, 9); tile.removeAttribute("data-probe"); retryLater(tile); }   // размер так и не узнали: пузырь хотя бы по ширине плитки, без пустоты справа
      }
    }
    fetchAccess(id, function (err, url) {
      url0 = url;
      if (err || ep !== epoch) { finish(false); return; }
      try {
        v = document.createElement("video");
        v.className = "att-preview";
        v.setAttribute("muted", "muted"); v.muted = true;
        v.setAttribute("playsinline", ""); v.setAttribute("webkit-playsinline", "");
        v.setAttribute("preload", "metadata");
        v.onloadedmetadata = function () { finish(true); };
        v.onerror = function () {
          if (cors) { cors = false; try { v.removeAttribute("crossorigin"); v.src = url + "#t=0.1"; } catch (e) { finish(false); } return; }   // CORS не получился — как раньше, без кадра в кэш
          finish(false);
        };
        if (cors) { try { v.crossOrigin = "anonymous"; } catch (e) { cors = false; } }
        if (cors && v.addEventListener) v.addEventListener("loadeddata", function () { if (cors && done) capturePoster(id, v, tile, ep); }, false);
        timer = window.setTimeout(function () { finish(false); }, 15000);
        tile.insertBefore(v, tile.firstChild);
        previews.push(v);
        v.src = url + "#t=0.1";
      } catch (e) { finish(false); }
    });
  }
  function setNote(tile, message) {
    var node = tile.getElementsByClassName("att-note")[0];
    if (node) node.textContent = message || "";
  }
  function paintTile(tile, e) {
    fitOne(tile, e);
    tile.style.backgroundImage = 'url("' + (e.thumb || e.url) + '")';
    tile.setAttribute("data-state", "ready"); setNote(tile, "");
  }
  function markError(tile, message) {
    tile.setAttribute("data-state", "error"); setNote(tile, message + " Нажмите, чтобы повторить.");
  }

  // Фото запрашиваются с заголовком авторизации, поэтому <img src> не подходит: берём blob и показываем через объектный URL.
  // e = { url, thumb, thumbDone, bad, loading, urlWait, thumbWait }
  function keepThumb(id, e) {
    if (!e.thumb || e.bad) return;
    if (!keep[id]) { keepOrder.push(id); if (keepOrder.length > KEEP_MAX) delete keep[keepOrder.shift()]; }
    keep[id] = { thumb: e.thumb, w: e.w, h: e.h };
  }
  function wantImage(id, needThumb, cb) {
    var e = cache[id];
    if (!e && needThumb && keep[id]) {
      e = cache[id] = { url: "", thumb: keep[id].thumb, thumbDone: true, bad: false, loading: false, urlWait: [], thumbWait: [], w: keep[id].w, h: keep[id].h };
      cb(null, e); return;
    }
    if (e && (needThumb ? e.thumbDone : e.url)) { cb(null, e); return; }
    if (!e) e = cache[id] = { url: "", thumb: "", thumbDone: false, bad: false, loading: false, urlWait: [], thumbWait: [] };
    (needThumb ? e.thumbWait : e.urlWait).push(cb);
    if (!e.loading && !e.url) { e.loading = true; queue.push(id); pump(); }
    else if (e.url && needThumb && !e.thumbing) startThumb(id, e);
  }
  function pump() { while (active < PARALLEL && queue.length) startLoad(queue.shift()); }
  function loadError(status) {
    if (status === 401) return fail("Сессия завершена. Войдите снова.", "auth");
    if (status === 404) return fail("Файл недоступен.");
    if (status === 0) return fail("Не удалось загрузить файл.");
    return fail("Сервер не отдал файл (код " + status + ").");
  }
  function startLoad(id) {
    var ep = epoch;
    active += 1;
    http("GET", "/media/file/" + id, { responseType: "blob", timeout: 120000, done: function (status, blob) {
      var e, k, waits;
      active -= 1;
      if (ep === epoch && cache[id]) {
        e = cache[id]; e.loading = false;
        if (status === 200 && blob && canView() && (e.url = makeUrl(blob))) {
          waits = e.urlWait; e.urlWait = [];
          for (k = 0; k < waits.length; k++) waits[k](null, e);
          if (e.thumbWait.length) startThumb(id, e);
        } else {
          var error = status === 200 ? fail("Фото нельзя показать в этом браузере.") : loadError(status);
          waits = e.urlWait.concat(e.thumbWait); delete cache[id];
          for (k = 0; k < waits.length; k++) waits[k](error);
          if (error.code === "auth") { try { options.onAuth(); } catch (x) {} }
        }
      }
      pump();
    } });
  }
  function startThumb(id, e) {
    var ep = epoch;
    e.thumbing = true;
    makeThumb(e.url, TILE_SIDE, function (data, bad, nw, nh) {
      var waits, k;
      if (ep !== epoch || cache[id] !== e) return;
      if (nw && nh) { e.w = nw; e.h = nh; setDim(id, nw, nh); }
      e.thumb = data; e.bad = !!bad; e.thumbDone = true; e.thumbing = false;
      keepThumb(id, e);
      waits = e.thumbWait; e.thumbWait = [];
      for (k = 0; k < waits.length; k++) waits[k](null, e);
    });
  }

  // Подгружаем только то, что рядом с видимой областью: у сервера нет миниатюр, а файлы бывают до 20 МБ.
  var PREFETCH = 1800;   // за сколько пикселей до видимой области начинаем грузить фото и превью видео
  function scan() {
    var area = el("messageArea"), nodes, rect, i, tile, box, id, state, list = [], vlist = [];
    scanTimer = null;
    if (!area || !options) return;
    rect = area.getBoundingClientRect();
    scanFiles(area, rect);
    // видео: размеры из кэша применяем сразу, превью держим только рядом с экраном, ближние — первыми
    nodes = area.getElementsByClassName("att-video");
    for (i = 0; i < nodes.length; i++) {
      tile = nodes[i]; id = Number(tile.getAttribute("data-media")); box = tile.getBoundingClientRect();
      if (vsize[id]) fitVideo(tile, vsize[id].w, vsize[id].h);
      if (box.bottom < rect.top - PREFETCH || box.top > rect.bottom + PREFETCH) {
        var far = tile.getElementsByClassName("att-preview");
        if (far.length && tile.getAttribute("data-state") !== "playing") { dropPreview(far[0]); tile.removeAttribute("data-probe"); }
        continue;
      }
      if (tile.getAttribute("data-probe") || tile.getAttribute("data-state") === "playing") continue;
      vlist.push({ tile: tile, dist: Math.max(rect.top - box.bottom, box.top - rect.bottom, 0) });
    }
    vlist.sort(function (a, b) { return a.dist - b.dist; });
    for (i = 0; i < vlist.length && previews.length < PREVIEW_MAX; i++) probeVideo(vlist[i].tile);
    nodes = area.getElementsByClassName("att-image");
    for (i = 0; i < nodes.length; i++) {
      tile = nodes[i]; state = tile.getAttribute("data-state");
      if (state === "ready" || state === "loading" || state === "error") continue;
      id = Number(tile.getAttribute("data-media")); box = tile.getBoundingClientRect();
      if (!(cache[id] && cache[id].thumbDone) && (box.bottom < rect.top - PREFETCH || box.top > rect.bottom + PREFETCH)) continue;
      list.push({ tile: tile, id: id, dist: Math.max(rect.top - box.bottom, box.top - rect.bottom, 0) });
    }
    // размеры всех одиночных фото без известной формы читаем заранее (первые байты файла), до загрузки самих картинок
    var dimNodes = area.getElementsByClassName("att-image"), dimList = [];
    for (i = 0; i < dimNodes.length; i++) {
      tile = dimNodes[i];
      if (!hasClass(tile.parentNode, "att-one") || vsize[Number(tile.getAttribute("data-media"))]) continue;
      box = tile.getBoundingClientRect();
      dimList.push({ id: Number(tile.getAttribute("data-media")), dist: Math.max(rect.top - box.bottom, box.top - rect.bottom, 0) });
    }
    dimList.sort(function (a, b) { return a.dist - b.dist; });
    for (i = 0; i < dimList.length; i++) wantDims(dimList[i].id);
    list.sort(function (a, b) { return a.dist - b.dist; });   // сначала ближние к экрану
    for (i = 0; i < list.length; i++) {
      tile = list[i].tile;
      if (!canView()) { tile.setAttribute("data-state", "error"); setNote(tile, "Фото нельзя показать в этом браузере."); continue; }
      tile.setAttribute("data-state", "loading"); setNote(tile, "");   // вместо текста — кружок загрузки
      wantImage(list[i].id, true, bindTile(tile));
    }
  }
  // сеть на телефоне бывает неровной: первая неудача при входе в чат не должна оставлять пустую плитку до повторного входа
  function retryLater(tile) {
    var n = Number(tile.getAttribute("data-retry")) || 0;
    if (n >= 3) return false;
    tile.setAttribute("data-retry", String(n + 1));
    scanSoon(1500 * (n + 1));
    return true;
  }
  function bindTile(tile) {
    return function (err, e) {
      if (!document.body.contains(tile)) return;
      if (err && err.code !== "auth" && retryLater(tile)) { tile.setAttribute("data-state", "idle"); setNote(tile, ""); return; }
      if (err) markError(tile, err.message);
      else if (e.bad && !e.thumb) markError(tile, "Не удалось показать фото.");
      else paintTile(tile, e);
    };
  }
  function scanSoon(delay) {
    if (scanTimer) return;
    scanTimer = window.setTimeout(scan, typeof delay === "number" ? delay : 60);
  }

  /* ---------- просмотр фото ---------- */
  function ensureViewer() {
    var box;
    if (viewer) return viewer;
    box = document.createElement("div");
    box.id = "attViewer"; box.className = "att-viewer hidden" + (desktopViewer ? "" : " att-viewer-touch");
    box.setAttribute("role", "dialog"); box.setAttribute("aria-label", "Просмотр фото");
    box.innerHTML = '<div class="att-viewer-stage"><img class="att-viewer-img" alt=""><div class="att-viewer-note"></div></div>' +
      '<button type="button" class="att-viewer-nav att-viewer-prev" data-act="prev" aria-label="Предыдущее фото"></button>' +
      '<button type="button" class="att-viewer-nav att-viewer-next" data-act="next" aria-label="Следующее фото"></button>' +
      '<button type="button" class="att-viewer-close" data-act="close" aria-label="Закрыть"></button>' +
      '<button type="button" class="att-viewer-save" data-act="save" aria-label="Скачать фото" title="Сохранить на устройство"></button>' +
      (canCopyImage() ? '<button type="button" class="att-viewer-copy" data-act="copy" aria-label="Копировать фото" title="Копировать фото"></button>' : '') +
      '<div class="att-viewer-toast hidden"></div>' +
      '<div class="att-viewer-count"></div>';
    box.onclick = function (event) {
      var node = event.target, act = "";
      while (node && node !== box) { act = node.getAttribute ? node.getAttribute("data-act") : ""; if (act) break; node = node.parentNode; }
      if (!act && new Date().getTime() - swipedAt < 400) return;   // click после свайпа не должен закрывать просмотр
      if (act === "prev") { step(-1); return; }
      if (act === "next") { step(1); return; }
      if (act === "save") { if (viewerState) download([{ id: viewerState.ids[viewerState.index], mediaType: "image" }]); return; }
      if (act === "copy") { if (viewerState) copyImage(viewerState.ids[viewerState.index]); return; }
      closeViewer();
    };
    bindSwipe(box);
    document.body.appendChild(box);
    viewer = box;
    return box;
  }
  // Листание свайпом: пальцем на сенсорном экране, зажатой мышью на компьютере. Touch-события есть и в iOS 9.
  var SWIPE_MIN = 40, swipedAt = 0, wheelAt = 0, desktopViewer = false;
  function shift(img, x) { img.style.webkitTransform = img.style.transform = x ? "translate(" + x + "px, 0)" : ""; }
  function bindSwipe(box) {
    var drag = null, img = box.getElementsByClassName("att-viewer-img")[0];
    function start(x, y) { drag = viewerState && viewerState.ids.length > 1 ? { x: x, y: y, dx: 0, dy: 0 } : null; }
    function move(x, y) {
      if (!drag) return;
      drag.dx = x - drag.x; drag.dy = y - drag.y;
      shift(img, Math.abs(drag.dx) > Math.abs(drag.dy) ? drag.dx : 0);   // фото едет за пальцем
    }
    function end() {
      var d = drag;
      drag = null; shift(img, 0);
      if (!d || (Math.abs(d.dx) < 10 && Math.abs(d.dy) < 10)) return;    // обычное нажатие
      swipedAt = new Date().getTime();
      if (Math.abs(d.dx) >= SWIPE_MIN && Math.abs(d.dx) > Math.abs(d.dy)) step(d.dx < 0 ? 1 : -1);
    }
    function cancel() { drag = null; shift(img, 0); }
    box.addEventListener("touchstart", function (e) {
      if (e.touches.length === 1) start(e.touches[0].clientX, e.touches[0].clientY); else cancel();
    }, false);
    box.addEventListener("touchmove", function (e) {
      e.preventDefault();                                                // чтобы не прокручивалась страница под просмотром
      if (e.touches.length === 1) move(e.touches[0].clientX, e.touches[0].clientY);
    }, false);
    box.addEventListener("touchend", end, false);
    box.addEventListener("touchcancel", cancel, false);
    if (desktopViewer) {
      box.addEventListener("mousedown", function (e) {
        if (e.button) return;
        e.preventDefault();                                                // не даём браузеру «потащить» саму картинку
        start(e.clientX, e.clientY);
      }, false);
      box.addEventListener("mousemove", function (e) { move(e.clientX, e.clientY); }, false);
      box.addEventListener("mouseup", end, false);
      box.addEventListener("mouseleave", cancel, false);
      box.addEventListener("wheel", onViewerWheel, false);
      box.addEventListener("mousewheel", onViewerWheel, false);
      box.addEventListener("DOMMouseScroll", onViewerWheel, false);
    }
  }
  function openViewer(ids, index) {
    var box = ensureViewer();
    viewerState = { ids: ids, index: index };
    box.className = "att-viewer" + (desktopViewer ? "" : " att-viewer-touch");
    showImage();
  }
  function showImage() {
    var st = viewerState, box = viewer, id, img, note, count, token;
    if (!st || !box) return;
    id = st.ids[st.index]; token = ++viewToken;
    img = box.getElementsByClassName("att-viewer-img")[0];
    note = box.getElementsByClassName("att-viewer-note")[0];
    count = box.getElementsByClassName("att-viewer-count")[0];
    count.textContent = st.ids.length > 1 ? (st.index + 1) + " / " + st.ids.length : "";
    img.style.visibility = "hidden"; img.removeAttribute("src"); note.textContent = "Загрузка…";
    wantImage(id, false, function (err, e) {
      if (token !== viewToken || !viewerState) return;
      if (err) { note.textContent = err.message; return; }
      img.onload = function () { if (token === viewToken) { note.textContent = ""; img.style.visibility = "visible"; } };
      img.onerror = function () { if (token === viewToken) note.textContent = "Не удалось показать фото."; };
      img.src = e.url;
    });
  }
  function step(delta) {
    var st = viewerState;
    if (!st || st.ids.length < 2) return;
    st.index = (st.index + delta + st.ids.length) % st.ids.length;
    showImage();
  }
  function onViewerWheel(event) {
    var delta = 0, now = new Date().getTime();
    if (!viewerState || viewerState.ids.length < 2) return;
    if (typeof event.deltaY === "number" && event.deltaY) delta = event.deltaY;
    else if (typeof event.deltaX === "number" && event.deltaX) delta = event.deltaX;
    else if (typeof event.wheelDelta === "number") delta = -event.wheelDelta;
    else if (typeof event.detail === "number") delta = event.detail;
    if (!delta) return;
    if (event.preventDefault) event.preventDefault();
    if (now - wheelAt < 220) return;
    wheelAt = now;
    step(delta > 0 ? 1 : -1);
  }
  function closeViewer() {
    var img;
    if (!viewer) return;
    viewToken += 1; viewerState = null;
    viewer.className = "att-viewer hidden";
    img = viewer.getElementsByClassName("att-viewer-img")[0];
    if (img) { img.onload = img.onerror = null; img.removeAttribute("src"); }
  }

  /* ---------- копирование открытого фото ---------- */
  var viewerToastTimer = 0;
  function viewerToast(message) {
    var node = viewer && viewer.getElementsByClassName("att-viewer-toast")[0];
    if (!node) return;
    node.textContent = message; node.className = "att-viewer-toast";
    window.clearTimeout(viewerToastTimer);
    viewerToastTimer = window.setTimeout(function () { node.className = "att-viewer-toast hidden"; }, 1800);
  }
  function hostCopy() { return !!(window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function" && window.AvorerDesktopHost); }
  function canCopyImage() {
    try { return hostCopy() || !!(navigator.clipboard && navigator.clipboard.write && window.ClipboardItem); } catch (e) { return false; }
  }
  // буфер обмена принимает только PNG: остальные форматы переводим через canvas
  function toPng(blob, cb) {
    var URLAPI = window.URL || window.webkitURL, url, img;
    if (blob.type === "image/png") { cb(blob); return; }
    if (!URLAPI) { cb(null); return; }
    url = URLAPI.createObjectURL(blob); img = new Image();
    img.onload = function () {
      var canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      try { canvas.getContext("2d").drawImage(img, 0, 0); canvas.toBlob(function (png) { URLAPI.revokeObjectURL(url); cb(png); }, "image/png"); }
      catch (e) { URLAPI.revokeObjectURL(url); cb(null); }
    };
    img.onerror = function () { URLAPI.revokeObjectURL(url); cb(null); };
    img.src = url;
  }
  function copyImage(id, toast) {
    var tell = toast || viewerToast;
    wantImage(id, false, function (err, e) {
      if (err) { tell("Не удалось скопировать фото."); return; }
      blobOf(e.url, function (blob) {
        if (!blob) { tell("Не удалось скопировать фото."); return; }
        toPng(blob, function (png) {
          var reader;
          if (!png) { tell("Не удалось скопировать фото."); return; }
          if (hostCopy()) {   // приложение для компьютера кладёт картинку в буфер сама: надёжнее, чем разрешения браузера
            reader = new FileReader();
            reader.onload = function () { try { window.chrome.webview.postMessage({ type: "avorerxml-copy-image", dataUrl: String(reader.result) }); tell("Фото скопировано"); } catch (x) { tell("Не удалось скопировать фото."); } };
            reader.onerror = function () { tell("Не удалось скопировать фото."); };
            reader.readAsDataURL(png);
            return;
          }
          try {
            navigator.clipboard.write([new window.ClipboardItem({ "image/png": png })]).then(function () { tell("Фото скопировано"); }, function () { tell("Не удалось скопировать фото."); });
          } catch (x) { tell("Не удалось скопировать фото."); }
        });
      });
    });
  }

  /* ---------- скачивание ---------- */
  var EXT = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif", "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov" };
  function saveBlob(url, name) {
    var a = document.createElement("a");
    if ("download" in a) {
      a.href = url; a.download = name; a.style.display = "none";
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
    } else window.open(url, "_blank");   // iOS 9 не умеет скачивать: открываем файл, дальше «Сохранить» из меню браузера
  }
  // Телефон: меню «Поделиться» с пунктом «Сохранить изображение/видео» — единственный способ положить файл в галерею из браузера.
  // Если нажатие уже «просрочено» (файл грузился долго), показываем кнопку «Сохранить в галерею»: её нажатие даёт новое разрешение.
  function canShareFiles(file) {
    try { return !desktopViewer && !!window.File && !!navigator.share && !!navigator.canShare && navigator.canShare({ files: [file] }); } catch (e) { return false; }
  }
  function shareFile(file, done) {
    var box, button, close;
    function attempt() {
      return navigator.share({ files: [file] });
    }
    attempt().then(function () { done(true); }, function (err) {
      if (err && err.name === "AbortError") { done(true); return; }   // человек закрыл меню — это не ошибка
      box = document.createElement("div"); box.className = "save-sheet";
      box.innerHTML = '<div class="save-sheet-card"><div class="save-sheet-text">Файл готов. Нажмите кнопку и выберите «Сохранить» — он попадёт в галерею.</div><button type="button" class="save-sheet-go">Сохранить в галерею</button><button type="button" class="save-sheet-cancel">Отмена</button></div>';
      button = box.getElementsByClassName("save-sheet-go")[0]; close = box.getElementsByClassName("save-sheet-cancel")[0];
      function gone() { if (box.parentNode) box.parentNode.removeChild(box); }
      button.onclick = function () { attempt().then(gone, gone); };
      close.onclick = gone;
      document.body.appendChild(box);
      done(true);
    });
  }
  function saveFile(blob, name, url, revoke) {
    var file = null, done = function () {};
    try { file = new File([blob], name, { type: blob.type || "" }); } catch (e) { file = null; }
    if (window.AvorerLocalCache && window.AvorerLocalCache.save) {   // компьютер: сразу в папку для сохранения
      window.AvorerLocalCache.save(blob, name, function (ok, where) {
        if (ok) { say("Сохранено: " + where, 6000); if (revoke) revoke(); } else saveBlob(url, name);
      });
      return;
    }
    if (file && canShareFiles(file)) { shareFile(file, done); return; }
    saveBlob(url, name);
    if (revoke) window.setTimeout(function () { try { revoke(); } catch (e) {} }, 120000);
  }
  function say(text, ms) { try { if (options.info) options.info(text, ms); } catch (e) {} }
  function blobOf(url, cb) {
    var x;
    try { x = new XMLHttpRequest(); x.open("GET", url); x.responseType = "blob"; x.onload = function () { cb(x.status === 200 ? x.response : null); }; x.onerror = function () { cb(null); }; x.send(); } catch (e) { cb(null); }
  }
  function downloadOne(att, done) {
    var id = Number(att.id), isVideo = att.mediaType === "video", ep = epoch;
    function name(mime) { return (isVideo ? "video-" : "photo-") + id + (EXT[mime] || EXT[att.mimeType] || (isVideo ? ".mp4" : ".jpg")); }
    if (att.mediaType === "file") { downloadFileById(id, att.name || fileNames[id] || "file", done); return; }
    if (!isVideo) {
      wantImage(id, false, function (err, e) {
        if (err) { done(err); return; }
        blobOf(e.url, function (blob) { if (blob) saveFile(blob, name(blob.type), e.url, null); else saveBlob(e.url, name("")); done(null); });
      });
      return;
    }
    say("Скачивание видео…", 120000);   // висит, пока файл не сохранится
    http("GET", "/media/file/" + id, { responseType: "blob", timeout: 600000, done: function (status, body) {
      var URLAPI = window.URL || window.webkitURL, url;
      if (status === 401) { try { options.onAuth(); } catch (e) {} done(fail("Сессия завершена. Войдите снова.", "auth")); return; }
      if (status !== 200 || !body || !URLAPI) { done(fail(status === 404 ? "Видео недоступно." : "Не удалось скачать видео.")); return; }
      url = URLAPI.createObjectURL(body);
      saveFile(body, name(body.type), url, function () { URLAPI.revokeObjectURL(url); });
      done(null);
    } });
  }
  // файл или документ: качаем целиком и сохраняем под настоящим именем (на компьютере — в папку для сохранения)
  function downloadFileById(id, name, done) {
    if (fileBusy[id]) { done(null); return; }
    fileBusy[id] = true;
    say("Скачивание файла…", 120000);
    http("GET", "/media/file/" + id, { responseType: "blob", timeout: 15 * 60000, done: function (status, body) {
      var URLAPI = window.URL || window.webkitURL, url;
      fileBusy[id] = false;
      if (status === 401) { try { options.onAuth(); } catch (e) {} done(fail("Сессия завершена. Войдите снова.", "auth")); return; }
      if (status !== 200 || !body || !URLAPI) { done(fail(status === 404 ? "Файл недоступен." : "Не удалось скачать файл.")); return; }
      url = URLAPI.createObjectURL(body);
      saveFile(body, name, url, function () { URLAPI.revokeObjectURL(url); });
      done(null);
    } });
  }
  // list: вложения сообщения [{id, mediaType, mimeType}]; несколько файлов скачиваются по очереди
  function download(list) {
    var i = 0, items = [], k;
    for (k = 0; k < (list || []).length; k++) if (list[k] && (list[k].mediaType === "image" || list[k].mediaType === "video" || list[k].mediaType === "file")) items.push(list[k]);
    if (!items.length) { say("В сообщении нет фото, видео и файлов"); return; }
    say(items.length > 1 ? "Скачивание: " + items.length + " файла" : "Скачивание…");
    (function next() {
      if (i >= items.length) return;
      downloadOne(items[i++], function (err) {
        if (err) { say(err.message || "Не удалось скачать файл"); return; }
        window.setTimeout(next, 300);
      });
    }());
  }

  /* ---------- видео ---------- */
  // Видео не качаем заранее: по нажатию просим временную ссылку и отдаём её обычному <video>, дальше его ведёт сам браузер.
  function fetchAccess(id, cb) {
    var L = window.AvorerLocalCache, URLAPI = window.URL || window.webkitURL;
    // компьютер: видео, которое уже сохранено на диске (после «Скачать»), играет оттуда
    if (L && URLAPI && URLAPI.createObjectURL) {
      try {
        L.get("f" + id, function (blob) {
          if (blob) { cb(null, URLAPI.createObjectURL(blob)); return; }
          fetchAccessNet(id, cb);
          cacheInBackground(id);
        });
        return;
      } catch (e) {}
    }
    fetchAccessNet(id, cb);
  }
  // компьютер: смотрим видео потоком, а параллельно кладём файл в локальный кэш (http сам сохраняет ответ на диск); повторно оно играет с диска
  var bgCaching = {};
  function cacheInBackground(id) {
    if (bgCaching[id]) return;
    bgCaching[id] = true;
    http("GET", "/media/file/" + id, { responseType: "blob", timeout: 900000, done: function () { bgCaching[id] = false; } });
  }
  function fetchAccessNet(id, cb) {
    http("POST", "/media/file/" + id + "/access", { timeout: 30000, done: function (status, body, text) {
      var data = null;
      try { data = JSON.parse(text); } catch (x) {}
      if (status === 401) { try { options.onAuth(); } catch (e) {} cb(fail("Сессия завершена. Войдите снова.", "auth")); return; }
      if (status === 200 && data && data.ok && typeof data.url === "string" && data.url.indexOf("/media/file/") === 0) { cb(null, api(data.url)); return; }
      if (status === 404) { cb(fail("Видео недоступно.")); return; }
      if (status === 0) { cb(fail("Не удалось связаться с сервером.")); return; }
      cb(fail((data && data.error) || "Не удалось открыть видео (код " + status + ")."));
    } });
  }
  function startVideo(tile) {
    var state = tile.getAttribute("data-state"), id = Number(tile.getAttribute("data-media")), ep = epoch;
    if (state === "loading" || state === "playing") return;
    tile.setAttribute("data-state", "loading"); setNote(tile, "");
    fetchAccess(id, function (err, url) {
      var video;
      if (ep !== epoch || !document.body.contains(tile)) return;
      if (err) { tile.setAttribute("data-state", "error"); setNote(tile, err.message + " Нажмите, чтобы повторить."); return; }
      video = document.createElement("video");
      video.className = "att-player";
      video.setAttribute("controls", "controls");
      video.setAttribute("playsinline", ""); video.setAttribute("webkit-playsinline", "");
      video.setAttribute("preload", "metadata");
      video.onerror = function () { recoverVideo(tile, video, id); };
      if (video.addEventListener) {
        video.addEventListener("loadedmetadata", function () { fitVideo(tile, video.videoWidth, video.videoHeight); });
        video.addEventListener("loadeddata", function () {
          var old = tile.getElementsByClassName("att-preview"), n;
          for (n = old.length - 1; n >= 0; n--) dropPreview(old[n]);
        });
      }
      video.src = url;
      tile.appendChild(video);
      tile.setAttribute("data-state", "playing"); setNote(tile, "");
      try { var promise = video.play(); if (promise && promise.catch) promise.catch(function () {}); } catch (e) {}
    });
  }
  // временная ссылка живёт 10 минут: если перемотка упёрлась в просроченную, берём новую и продолжаем с того же места
  function recoverVideo(tile, video, id) {
    var at = video.currentTime || 0, playing = !video.paused, ep = epoch;
    if (video.recovering) { tile.setAttribute("data-state", "error"); setNote(tile, "Не удалось воспроизвести видео."); return; }
    video.recovering = true;
    fetchAccess(id, function (err, url) {
      if (ep !== epoch) return;
      if (err) { setNote(tile, err.message); return; }
      video.onloadedmetadata = function () {
        video.onloadedmetadata = null; video.recovering = false;
        try { if (at) video.currentTime = at; } catch (e) {}
        if (playing) { try { video.play(); } catch (e2) {} }
      };
      video.src = url;
    });
  }

  /* ---------- нажатия в ленте ---------- */
  function onMessagesClick(event) {
    var card = up(event.target, "att-file", this), voice = up(event.target, "att-voice", this), tile, grid, nodes, ids = [], index = 0, i, state, fid;
    if (voice) { if (new Date().getTime() < suppressClickUntil) return; toggleVoice(voice); return; }
    if (card) {
      fid = Number(card.getAttribute("data-file"));
      fileAction(fid, Number(card.getAttribute("data-size")) || 0);
      return;
    }
    tile = up(event.target, "att-tile", this);
    if (!tile || hasClass(event.target, "att-player")) return;
    state = tile.getAttribute("data-state");
    if (hasClass(tile, "att-video")) {
      if (state === "playing" || state === "loading") return;
      startVideo(tile); return;
    }
    if (state === "error") { tile.setAttribute("data-state", "idle"); setNote(tile, ""); scan(); return; }
    if (state !== "ready") return;
    grid = up(tile, "message", this) || up(tile, "att-grid", this);
    nodes = grid ? grid.getElementsByClassName("att-image") : [tile];
    for (i = 0; i < nodes.length; i++) {
      ids.push(Number(nodes[i].getAttribute("data-media")));
      if (nodes[i] === tile) index = i;
    }
    openViewer(ids, index);
  }
  function onMessagesKey(event) {
    var tile = up(event.target, "att-tile", this) || up(event.target, "att-file", this) || up(event.target, "att-voice", this);
    if (tile && (event.keyCode === 13 || event.keyCode === 32)) { event.preventDefault(); onMessagesClick.call(this, event); }
  }

  /* ---------- сброс ---------- */
  // Смена чата или выход: незавершённая отправка продолжается сама (и уйдёт в тот чат, где началась), но с экрана пропадает.
  function reset() {
    var snapshot = running.slice(), i;
    epoch += 1;
    closeViewer();
    setMenu(false);
    if (window.AvorerVoice) window.AvorerVoice.cancel();
    stopPlayer();
    queue = []; thumbQueue = []; probeQueue = [];   // до abort: иначе отмена запроса тут же запускает очередь прошлого чата
    for (i = 0; i < snapshot.length; i++) { if (snapshot[i] && !snapshot[i].isUpload) snapshot[i].abort(); }
    for (i in cache) if (cache.hasOwnProperty(i)) { freeUrl(cache[i].url); }
    cache = {}; queue = []; thumbQueue = []; while (previews.length) dropPreview(previews[0]); probeQueue = []; probing = {};
    if (busy()) { job.attached = false; items = []; }
    else { freeItems(items); items = []; }
    renderStrip();
  }

  function init(opts) {
    var input, i, strip = el("attachStrip"), messages = el("messages"), area = el("messageArea"), button = el("attachButton");
    options = opts;
    // Компьютер = основной указатель мышь. Так стрелки видны и на ноутбуках с сенсорным экраном; в старых браузерах (iOS 9) без этого запроса работает прежняя проверка касаний.
    try { desktopViewer = !!(window.matchMedia && window.matchMedia("(pointer: fine)").matches); } catch (e) { desktopViewer = false; }
    if (!desktopViewer) desktopViewer = !(("ontouchstart" in window) || (window.navigator && window.navigator.maxTouchPoints > 0));
    for (i = 0; i < INPUTS.length; i++) { input = el(INPUTS[i]); if (input) input.onchange = onPick; }
    if (el("messageInput") && el("messageInput").addEventListener) el("messageInput").addEventListener("paste", onPaste, false);
    if (button) {
      // на компьютере нажатие по скрепке не забирает фокус у поля ввода
      button.onmousedown = function (event) { event.preventDefault(); };
      button.onclick = function () {
        if (!menuOpen && window.AvorerEmoji) window.AvorerEmoji.close();
        setMenu(!menuOpen);
      };
    }
    if (strip) strip.onclick = onStripClick;
    if (messages) { messages.addEventListener("mousedown", startSeek, false); messages.addEventListener("touchstart", startSeek, false); }
    if (messages) { messages.addEventListener("click", onMessagesClick, false); messages.addEventListener("keydown", onMessagesKey, false); }
    loadDims();
    if (area) area.addEventListener("scroll", function () { scanSoon(150); }, false);
    window.addEventListener("resize", function () { scanSoon(150); }, false);
    document.addEventListener("keydown", function (event) {
      if (!viewerState) { if (event.keyCode === 27) setMenu(false); return; }
      if (event.keyCode === 27) { closeViewer(); event.preventDefault(); }
      else if (desktopViewer && event.keyCode === 37) { step(-1); event.preventDefault(); }
      else if (desktopViewer && event.keyCode === 39) { step(1); event.preventDefault(); }
    }, false);
  }

  window.AvorerMedia = {
    init: init, html: html, has: has, scanSoon: scanSoon, reset: reset,
    setListened: function (messageId, byMe) {
      var nodes = document.querySelectorAll('.att-voice[data-msg="' + Number(messageId) + '"]'), i, id;
      for (i = 0; i < nodes.length; i++) {
        id = Number(nodes[i].getAttribute("data-voice"));
        // чужое прослушивание гасит точку только у моего сообщения, моё — только у входящего
        if ((nodes[i].getAttribute("data-mine") === "1") === !!byMe) continue;
        if (byMe) markPlayed(id);
        nodes[i].setAttribute("data-new", "0");
        nodes[i].className = nodes[i].className.replace(/\s*fresh/g, "");
      }
    },
    count: function () { return items.length; }, download: download, hasFiles: hasFiles, filesHtml: filesHtml, addVoice: addVoice, sendFiles: sendFiles, fileLimit: function () { return FILE_MAX; }, fileCount: function () { return FILES_MAX; }, isVoice: isVoice, notice: say, busy: busy, stripHeight: stripHeight, upload: upload,
    closeMenu: function () { setMenu(false); }
  };
}());
