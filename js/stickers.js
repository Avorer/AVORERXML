(function () {
  "use strict";

  var readToken, mediaPath, observer, changes, nodes = [], queue = [], active = 0;
  var reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // кеши в памяти: файлы стикеров (повторное открытие панели не качает их заново) и готовые неподвижные кадры
  var blobs = {}, blobOrder = [], stills = {}, stillOrder = [], BLOB_MAX = 120, STILL_MAX = 400;
  function remember(store, order, max, key, value) {
    if (!Object.prototype.hasOwnProperty.call(store, key)) order.push(key);
    store[key] = value;
    while (order.length > max) delete store[order.shift()];
  }
  // тяжёлая отрисовка (разбор анимации, кадр видео): не больше трёх одновременно, с паузой между, чтобы интерфейс не подвисал
  var drawActive = 0, drawQueue = [], DRAW_MAX = 3;
  function nextDraw() {
    while (drawActive < DRAW_MAX && drawQueue.length) drawQueue.shift()();
  }
  function schedule(item, job) {
    return new Promise(function (resolve) {
      var task = function () {
        drawActive++;
        var run = item.disposed ? Promise.resolve() : Promise.resolve().then(job);
        run.catch(function () {}).then(function () {
          window.setTimeout(function () { drawActive--; resolve(); nextDraw(); }, 10);
        });
      };
      if (item.urgent) task(); else { drawQueue.push(task); nextDraw(); }   // увеличенный стикер не ждёт в очереди
    });
  }
  // постоянный кеш в браузере (Cache Storage): файлы и кадры стикеров переживают перезагрузку страницы и не качаются заново;
  // где его нет (старые iOS), работает только кеш в памяти
  var persist = null, putCount = 0, CACHE_KEEP = 1000;
  try { if (window.caches && window.caches.open && window.Response) persist = window.caches.open("avorerxml-stickers-v1"); } catch (error) { persist = null; }
  function pGet(key, asText) {
    if (!persist) return Promise.resolve(null);
    return persist.then(function (cache) { return cache.match(key); }).then(function (response) {
      return response ? (asText ? response.text() : response.blob()) : null;
    }).catch(function () { return null; });
  }
  function pPut(key, body) {
    if (!persist) return;
    persist.then(function (cache) {
      return cache.put(key, new window.Response(body)).then(function () {
        if (++putCount % 80 !== 0) return;
        return cache.keys().then(function (keys) {          // старые записи уходят, чтобы кеш не рос бесконечно
          var extra = keys.length - CACHE_KEEP, n;
          for (n = 0; n < extra; n++) cache.delete(keys[n]);
        });
      });
    }).catch(function () {});
  }
  function keepStill(id, url) { remember(stills, stillOrder, STILL_MAX, id, url); pPut("./__sticker/t" + id, url); }
  function getSticker(id, token) {
    if (Object.prototype.hasOwnProperty.call(blobs, id)) return Promise.resolve(blobs[id]);
    return pGet("./__sticker/f" + id, false).then(function (saved) {
      if (saved) { remember(blobs, blobOrder, BLOB_MAX, id, saved); return saved; }
      return fetchSticker(id, token).then(function (blob) { remember(blobs, blobOrder, BLOB_MAX, id, blob); pPut("./__sticker/f" + id, blob); return blob; });
    });
  }
  // компьютер: стикер сначала с диска (window.AvorerLocalCache), потом с сервера
  function fetchSticker(id, token) {
    var L = window.AvorerLocalCache;
    if (!L) return fetchStickerNet(id, token);
    return new Promise(function (resolve, reject) {
      L.get("s" + id, function (blob) {
        if (blob) { resolve(blob); return; }
        fetchStickerNet(id, token).then(function (b) { try { L.put("s" + id, b, "stickers"); } catch (e) {} resolve(b); }, reject);
      });
    });
  }
  function fetchStickerNet(id, token) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open("GET", mediaPath("/media/sticker/" + id));
      xhr.setRequestHeader("Authorization", "Bearer " + token);
      xhr.responseType = "blob";
      xhr.timeout = 20000;
      xhr.onload = function () { if (xhr.status === 200) resolve(xhr.response); else reject(); };
      xhr.onerror = xhr.ontimeout = reject;
      xhr.send();
    });
  }
  function readAnimation(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        try { resolve(JSON.parse(reader.result)); } catch (error) { reject(error); }
      };
      reader.onerror = reject;
      reader.readAsText(blob);
    });
  }
  function play(item) {
    if (item.animation) {
      if (item.visible && !reducedMotion) item.animation.play();
      else item.animation.pause();
    }
    if (item.video) {
      if (item.visible && !reducedMotion) {
        var playback = item.video.play();
        if (playback && playback.catch) playback.catch(function () {});
      } else item.video.pause();
    }
  }
  function clear(item) {
    stopLive(item);
    item.disposed = true;
    if (observer) observer.unobserve(item.node);
    if (item.animation) item.animation.destroy();
    if (item.video) {
      item.video.pause();
      item.video.removeAttribute("src");
      item.video.load();
    }
    if (item.url) window.URL.revokeObjectURL(item.url);
  }
  function showStill(item, url) {
    if (item.disposed) return;
    var img = document.createElement("img");
    img.alt = ""; img.draggable = false; img.setAttribute("aria-hidden", "true");
    img.onerror = function () { if (!item.disposed) item.node.textContent = item.fallback; };
    img.src = url;
    item.node.textContent = "";
    item.node.appendChild(img);
  }
  // в панели и окнах управления анимация не играет: берём один кадр и сохраняем его картинкой
  function stillTgs(item, blob) {
    return readAnimation(blob).then(function (animation) {
      if (item.disposed) return;
      if (!window.lottie) throw new Error("Lottie недоступен");
      item.node.textContent = "";
      var player = window.lottie.loadAnimation({ container: item.node, renderer: "canvas", loop: false, autoplay: false, animationData: animation });
      item.animation = player;
      return new Promise(function (resolve) {
        var finished = false;
        function done() {
          if (finished) return;
          finished = true;
          var url = "";
          try {
            player.goToAndStop(0, true);
            var canvas = item.node.getElementsByTagName("canvas")[0];
            if (canvas) url = canvas.toDataURL("image/png");
          } catch (error) {}
          if (url && !item.disposed) {
            keepStill(item.id, url);
            item.animation = null;
            player.destroy();
            showStill(item, url);
          }
          resolve();
        }
        player.addEventListener("DOMLoaded", done);
        player.addEventListener("data_failed", function () { if (!item.disposed) item.node.textContent = item.fallback; resolve(); });
        window.setTimeout(done, 1500);
      });
    });
  }
  function stillVideo(item, blob) {
    return new Promise(function (resolve) {
      var video = document.createElement("video"), url = window.URL.createObjectURL(blob), finished = false, timer;
      function finish(snapshot) {
        if (finished) return;
        finished = true;
        window.clearTimeout(timer);
        video.onloadeddata = video.onseeked = video.onerror = null;
        video.removeAttribute("src"); video.load();
        window.URL.revokeObjectURL(url);
        if (snapshot) { keepStill(item.id, snapshot); showStill(item, snapshot); }
        else if (!item.disposed) item.node.textContent = item.fallback;
        resolve();
      }
      function capture() {
        try {
          var canvas = document.createElement("canvas"), width = 160, ratio = video.videoWidth ? video.videoHeight / video.videoWidth : 1;
          canvas.width = width; canvas.height = Math.max(1, Math.round(width * ratio));
          canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
          finish(canvas.toDataURL("image/png"));
        } catch (error) { finish(""); }
      }
      video.muted = video.defaultMuted = true;
      video.setAttribute("playsinline", ""); video.preload = "auto";
      video.onerror = function () { finish(""); };
      video.onloadeddata = function () { try { video.currentTime = 0.05; } catch (error) { capture(); } };
      video.onseeked = capture;
      timer = window.setTimeout(function () { finish(""); }, 2500);
      video.src = url;
    });
  }
  // «живые» стикеры панели: сначала неподвижный кадр, затем (пока есть свободные места) зацикленная анимация.
  // Одновременно играет ограниченное число стикеров, чтобы интерфейс не лагал; остальные остаются кадрами.
  var liveCount = 0, liveWait = [];
  var LIVE_MAX = window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)").matches ? 48 : 16;
  function stillImage(item) { return item.node.getElementsByTagName("img")[0]; }
  function wantLive(item) {
    if (!item.live || item.disposed || item.running || !item.visible || !item.blob || reducedMotion || !item.shown) return;
    if (item.format !== "tgs" && item.format !== "webm") return;
    if (liveCount >= LIVE_MAX && !item.urgent) { if (liveWait.indexOf(item) < 0) liveWait.push(item); return; }
    startLive(item);
  }
  function pumpLive() {
    while (liveCount < LIVE_MAX && liveWait.length) {
      var next = liveWait.shift();
      if (next.visible && !next.disposed && !next.running) { wantLive(next); }
    }
  }
  function stopLive(item) {
    var at = liveWait.indexOf(item);
    if (at >= 0) liveWait.splice(at, 1);
    if (!item.running) return;
    item.running = false;
    liveCount--;
    if (item.animation) { item.animation.destroy(); item.animation = null; }
    if (item.video) { item.video.pause(); item.video.removeAttribute("src"); item.video.load(); item.video = null; }
    if (item.liveBox && item.liveBox.parentNode) item.liveBox.parentNode.removeChild(item.liveBox);
    item.liveBox = null;
    var img = stillImage(item);
    if (img) img.style.visibility = "";
    if (item.liveUrl) { window.URL.revokeObjectURL(item.liveUrl); item.liveUrl = ""; }
  }
  function startLive(item) {
    item.running = true; liveCount++;
    var box = document.createElement("span");
    box.className = "sticker-live";
    item.liveBox = box;
    function cancelled() { return item.disposed || !item.visible || !item.running; }
    function fail() { if (item.running) stopLive(item); pumpLive(); }
    if (item.format === "tgs") {
      schedule(item, function () {
        if (cancelled()) return;
        return readAnimation(item.blob).then(function (animation) {
          if (cancelled() || !window.lottie) { if (!cancelled()) fail(); return; }
          item.node.appendChild(box);
          var player = window.lottie.loadAnimation({ container: box, renderer: "canvas", loop: true, autoplay: true, animationData: animation });
          item.animation = player;
          player.addEventListener("DOMLoaded", function () { var img = stillImage(item); if (img && item.running) img.style.visibility = "hidden"; });
          player.addEventListener("data_failed", fail);
        });
      }).then(function () { if (item.running && !item.animation) fail(); }, fail);
    } else {
      var video = document.createElement("video");
      video.muted = video.defaultMuted = true; video.loop = true; video.preload = "auto";
      video.setAttribute("playsinline", ""); video.setAttribute("aria-hidden", "true");
      video.onplaying = function () { var img = stillImage(item); if (img && item.running) img.style.visibility = "hidden"; };
      video.onerror = fail;
      item.liveUrl = window.URL.createObjectURL(item.blob);
      video.src = item.liveUrl;
      item.video = video;
      box.appendChild(video);
      item.node.appendChild(box);
      var playback = video.play();
      if (playback && playback.catch) playback.catch(function () {});
    }
  }
  function loadBlobForLive(item) {            // кадр уже был, а файла в памяти нет — берём из кеша браузера или сети
    var token = readToken();
    if (item.blob || !token) return wantLive(item);
    getSticker(item.id, token).then(function (blob) { item.blob = blob; wantLive(item); }, function () {});
  }
  function draw(item, blob) {
    if (item.live && item.still) item.blob = blob;
    if (item.still && item.format === "tgs") return schedule(item, function () { return stillTgs(item, blob); }).then(function () { item.shown = true; wantLive(item); });
    if (item.still && item.format === "webm") return schedule(item, function () { return stillVideo(item, blob); }).then(function () { item.shown = true; wantLive(item); });
    if (item.format === "tgs") {
      return readAnimation(blob).then(function (animation) {
        if (item.disposed) return;
        if (!window.lottie) throw new Error("Lottie недоступен");
        item.node.textContent = "";
        item.animation = window.lottie.loadAnimation({
          container: item.node, renderer: "canvas", loop: !reducedMotion,
          autoplay: item.visible && !reducedMotion, animationData: animation
        });
        if (reducedMotion) item.animation.addEventListener("DOMLoaded", function () {
          if (!item.disposed) item.animation.goToAndStop(0, true);
        });
        item.animation.addEventListener("data_failed", function () {
          if (!item.disposed) item.node.textContent = item.fallback;
        });
      });
    }
    var child = document.createElement(item.format === "webm" ? "video" : "img");
    child.setAttribute("aria-hidden", "true");
    if (child.tagName === "VIDEO") {
      child.muted = child.defaultMuted = true;
      child.loop = !reducedMotion;
      child.setAttribute("playsinline", "");
      child.preload = "auto";
      item.video = child;
    } else {
      child.alt = "";
      child.draggable = false;
    }
    child.onerror = function () { if (!item.disposed) item.node.textContent = item.fallback; };
    item.node.textContent = "";
    item.node.appendChild(child);
    item.url = window.URL.createObjectURL(blob);
    child.src = item.url;
    play(item);
  }
  function load(item) {
    var token = readToken(), released = false;
    function release() { if (!released) { released = true; active--; pump(); } }   // слот загрузки освобождается сразу после скачивания, не после отрисовки
    active++;
    getSticker(item.id, token).then(function (blob) {
      release();
      if (!item.disposed && token === readToken()) return draw(item, blob);
    }).catch(function () {
      release();
      if (!item.disposed) {
        item.node.textContent = item.fallback;
        item.node.title = "Не удалось показать стикер";
      }
    });
  }
  function pump() {
    while (active < 6 && queue.length) {
      var item = queue.shift();
      if (!item.disposed && item.visible) load(item);
      else item.queued = false;
    }
  }
  function visibility(item, visible) {
    item.visible = visible;
    if (item.live) {
      if (!visible) { stopLive(item); pumpLive(); return; }
      if (item.shown) { loadBlobForLive(item); return; }
    }
    if (visible && item.still && !item.shown && Object.prototype.hasOwnProperty.call(stills, item.id)) {
      item.shown = true; item.queued = true; showStill(item, stills[item.id]); loadBlobForLive(item); return;   // кадр уже есть — без запроса
    }
    if (visible && item.still && !item.shown && !item.queued && persist && !item.urgent) {      // кадр мог остаться в постоянном кеше с прошлого раза
      if (!item.checking) {
        item.checking = true;
        pGet("./__sticker/t" + item.id, true).then(function (url) {
          item.checking = false;
          if (item.disposed || item.shown || item.queued) return;
          if (url) {
            remember(stills, stillOrder, STILL_MAX, item.id, url);
            item.shown = true; item.queued = true; showStill(item, url); loadBlobForLive(item);
          } else if (item.visible) { item.queued = true; queue.push(item); pump(); }
        });
      }
      return;
    }
    if (visible && !item.queued && item.urgent) { item.queued = true; load(item); return; }   // увеличенный стикер грузится вне очереди
        if (visible && !item.queued) { item.queued = true; queue.push(item); pump(); }
    play(item);
  }
  function mount(node) {
    if (node.axmlSticker || !readToken()) return;
    var item = {
      node: node, id: Number(node.getAttribute("data-sticker-id")),
      format: node.getAttribute("data-sticker-format"), fallback: node.textContent,
      visible: false, disposed: false, queued: false, shown: false,
      urgent: node.hasAttribute("data-sticker-urgent"), still: node.hasAttribute("data-sticker-still"), live: node.getAttribute("data-sticker-still") === "live", running: false, blob: null
    };
    node.axmlSticker = item;
    nodes.push(item);
    if (observer) observer.observe(node);
    else visibility(item, true);
  }
  function scan(node) {
    if (node.nodeType !== 1) return;
    if (node.hasAttribute("data-sticker-id")) mount(node);
    var markers = node.querySelectorAll("[data-sticker-id]"), i;
    for (i = 0; i < markers.length; i++) mount(markers[i]);
  }
  function init(opts) {
    readToken = opts.token;
    mediaPath = opts.mediaPath;
    if (window.IntersectionObserver) observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        var item = entry.target.axmlSticker;
        if (item && !item.disposed) visibility(item, entry.isIntersecting);
      });
    });
    changes = new MutationObserver(function (mutations) {
      var removed = false;
      mutations.forEach(function (change) {
        Array.prototype.forEach.call(change.addedNodes, scan);
        if (change.removedNodes.length) removed = true;
      });
      if (removed) nodes = nodes.filter(function (item) {
        if (document.documentElement.contains(item.node)) return true;
        clear(item);
        item.node.axmlSticker = null;
        return false;
      });
    });
    changes.observe(document.getElementById("messages"), { childList: true, subtree: true });
    changes.observe(document.getElementById("modalContent"), { childList: true, subtree: true });
  }
  // ещё один контейнер, где появляются стикеры (панель «Стикеры / Эмодзи»)
  function watch(node) {
    if (changes && node) changes.observe(node, { childList: true, subtree: true });
  }
  function html(sticker, escape, still) {
    var fallback = sticker.emoji || "Стикер", id = Number(sticker.id);
    return '<span class="sticker-art" role="img" aria-label="' + escape("Стикер " + (sticker.emoji || "")) +
      '" data-sticker-id="' + id + '" data-sticker-format="' + escape(sticker.format) + '"' + (still ? ' data-sticker-still="' + (still === "live" ? "live" : "1") + '"' : '') + '>' + escape(fallback) + '</span>';
  }

  // удержание стикера в меню увеличивает его, как в Telegram: пока кнопка/палец зажаты, можно вести по другим стикерам;
  // отпустили — увеличение закрывается (отправка/нажатие при этом не срабатывают). Работает везде, где стикеры лежат плитками
  var HOLD_MS = 350, HOLD_MOVE = 10, hold = null, preview = null, previewId = 0, lastHeld = 0;
  var TILE_RE = /(^|\s)(sp-tile|sm-tile|sm-ex)(\s|$)/;
  function esc(text) { return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function tileOf(node) {
    while (node && node !== document.body && node.nodeType === 1) {
      if (typeof node.className === "string" && TILE_RE.test(node.className) && node.querySelector(".sticker-art[data-sticker-id]")) return node;
      node = node.parentNode;
    }
    return null;
  }
  function tileAt(x, y) { return tileOf(document.elementFromPoint(x, y)); }
  var heldTile = null;
  function markHeld(tile) {        // подсветка идёт за пальцем, а не остаётся на первом нажатом стикере (класс на html: body.className читает переключатель тем)
    if (heldTile) heldTile.className = heldTile.className.replace(/\s*\bheld-tile\b/, "");
    heldTile = tile;
    if (tile) tile.className += " held-tile";
    document.documentElement.className = document.documentElement.className.replace(/\s*\bsticker-holding\b/, "") + (tile ? " sticker-holding" : "");
  }
  function showPreview(tile) {
    markHeld(tile);
    var art = tile.querySelector(".sticker-art[data-sticker-id]"), id = Number(art.getAttribute("data-sticker-id")), label;
    if (!preview) {
      preview = document.createElement("div");
      preview.className = "sticker-preview";
      preview.setAttribute("aria-hidden", "true");
      preview.innerHTML = '<div class="sticker-preview-emoji"></div><div class="sticker-preview-box"></div>';
      document.body.appendChild(preview);
      watch(preview.lastChild);                                          // наблюдатель следит только за подключёнными контейнерами
    }
    if (id === previewId && preview.className.indexOf(" on") >= 0) return;
    previewId = id;
    label = (art.getAttribute("aria-label") || "").replace(/^Стикер\s*/, "");
    preview.firstChild.textContent = label;
    preview.lastChild.innerHTML = html({ id: id, emoji: label, format: art.getAttribute("data-sticker-format") }, esc, "live");
    preview.lastChild.firstChild.setAttribute("data-sticker-urgent", "1");   // сначала кадр, затем анимация; в обход очередей и лимитов
    if (preview.className.indexOf(" on") < 0) preview.className = "sticker-preview on";
    preview.className = "sticker-preview on";
  }
  function hidePreview() {
    markHeld(null);
    if (!preview) return;
    preview.className = "sticker-preview";
    preview.lastChild.innerHTML = "";
    previewId = 0;
  }
  function holdBegin(tile, x, y) {
    holdCancel();
    hold = { tile: tile, x: x, y: y, active: false, timer: 0 };
    hold.timer = window.setTimeout(function () { if (hold) { hold.active = true; showPreview(hold.tile); } }, HOLD_MS);
  }
  function holdCancel() { if (hold) { window.clearTimeout(hold.timer); hold = null; } }
  function holdMove(x, y) {
    var tile;
    if (!hold) return;
    if (!hold.active) { if (Math.abs(x - hold.x) > HOLD_MOVE || Math.abs(y - hold.y) > HOLD_MOVE) holdCancel(); return; }
    tile = tileAt(x, y);
    if (tile && tile !== hold.tile) { hold.tile = tile; showPreview(tile); }
  }
  function holdEnd() {
    var was = hold && hold.active;
    holdCancel();
    if (was) { lastHeld = new Date().getTime(); hidePreview(); }
  }
  document.addEventListener("mousedown", function (event) {
    var tile = event.button === 0 ? tileOf(event.target) : null;
    if (tile) holdBegin(tile, event.clientX, event.clientY);
  }, false);
  document.addEventListener("mousemove", function (event) { holdMove(event.clientX, event.clientY); }, false);
  document.addEventListener("mouseup", holdEnd, false);
  document.addEventListener("touchstart", function (event) {
    var target = event.target, tile = event.touches.length === 1 ? tileOf(target) : null, touch;
    if (!tile) { holdCancel(); return; }
    touch = event.touches[0];
    holdBegin(tile, touch.clientX, touch.clientY);
    function move(e) {
      var t = e.touches[0];
      if (t) holdMove(t.clientX, t.clientY);
      if (hold && hold.active && e.cancelable) e.preventDefault();      // пока идёт увеличение, список не прокручивается
    }
    function stop() {
      target.removeEventListener("touchmove", move, false);
      target.removeEventListener("touchend", stop, false);
      target.removeEventListener("touchcancel", stop, false);
      holdEnd();
    }
    target.addEventListener("touchmove", move, false);
    target.addEventListener("touchend", stop, false);
    target.addEventListener("touchcancel", stop, false);
  }, false);
  document.addEventListener("click", function (event) {
    if (lastHeld && new Date().getTime() - lastHeld < 400) { lastHeld = 0; event.stopPropagation(); event.preventDefault(); }
  }, true);
  document.addEventListener("contextmenu", function (event) { if (hold || tileOf(event.target)) event.preventDefault(); }, false);
  document.addEventListener("dragstart", function (event) { if (tileOf(event.target)) event.preventDefault(); }, false);

  window.AvorerStickers = {
    init: init, watch: watch, html: html,
    reset: function () { nodes.forEach(clear); nodes = []; queue = []; blobs = {}; blobOrder = []; stills = {}; stillOrder = []; }
  };
}());
