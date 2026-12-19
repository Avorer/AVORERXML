/* Аватарки пользователей: загрузка с авторизацией, объектные URL, подготовка снимка перед отправкой.
   ES5 без библиотек: должно работать в Safari на iOS 9 (iPad 2/3), где нет fetch и canvas.toBlob. */
(function () {
  "use strict";

  var MAX_BYTES = 5 * 1024 * 1024, MAX_PIXELS = 40000000, SIDE = 512;
  var WORK = 1600, VIEW = 240; // рабочая копия не больше 1600px (память iPad 2); окно обрезки 240×240
  var STALE = 5 * 60000;   // фоновое обновление чужих аватарок: события об их смене сервер не присылает
  var PARALLEL = 3;        // старые устройства не тянут десятки загрузок сразу
  var options = null, cache = {}, queue = [], active = 0, epoch = 0, rotates = null;
  var URLS = window.URL || window.webkitURL;

  function keyOf(login) { return "~" + String(login || "").toLowerCase(); }
  function entryOf(login) {
    var key = keyOf(login);
    if (!cache.hasOwnProperty(key)) cache[key] = { url: "", at: 0, busy: false, version: 0 };
    return cache[key];
  }
  function fail(message, code) { var e = new Error(message); e.code = code; return e; }

  /* ---------- запросы ---------- */
  function endpoint() { return options.api.replace(/^ws/, "http").replace(/\/ws\/?$/, "") + "/media/avatar"; }
  // fetch там, где он есть; на iOS 9 — XMLHttpRequest с теми же заголовками
  function send(method, url, body, type) {
    var headers = { "Authorization": "Bearer " + options.token() };
    if (type) headers["Content-Type"] = type;
    var work = window.fetch ? window.fetch(url, { method: method, headers: headers, body: body, cache: "no-store" }).then(function (res) {
      return res.blob().then(function (blob) { return { status: res.status, blob: blob }; });
    }) : new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest(), name;
      // у старого Safari нет cache: "no-store", поэтому кэш обходим параметром
      xhr.open(method, method === "GET" ? url + "&_=" + new Date().getTime() : url);
      for (name in headers) if (headers.hasOwnProperty(name)) xhr.setRequestHeader(name, headers[name]);
      xhr.responseType = "blob";
      xhr.onload = function () { resolve({ status: xhr.status, blob: xhr.response }); };
      xhr.onerror = xhr.onabort = function () { reject(new Error("network")); };
      xhr.send(body || null);
    });
    return new Promise(function (resolve, reject) {
      var timer = window.setTimeout(function () { reject(fail("Сервер не ответил вовремя. Проверьте соединение и повторите.")); }, method === "GET" ? 30000 : 60000);
      work.then(function (res) { window.clearTimeout(timer); resolve(res); }, function () {
        window.clearTimeout(timer); reject(fail("Не удалось связаться с сервером. Проверьте соединение и повторите."));
      });
    });
  }
  function readText(blob) {
    return new Promise(function (resolve) {
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { resolve(""); };
      reader.readAsText(blob);
    });
  }
  function responseError(res) {
    if (res.status === 401) return Promise.reject(fail("Сессия завершена. Войдите снова.", "auth"));
    return readText(res.blob).then(function (body) {
      var data = null;
      try { data = JSON.parse(body); } catch (e) {}
      if (res.status === 413) throw fail("Файл слишком большой. Максимальный размер — 5 МБ.");
      if (res.status === 503) throw fail("Загрузка аватарок пока не настроена на сервере.");
      if (res.status === 404 || res.status === 405) throw fail("Сервер пока не поддерживает аватарки.");
      throw fail(data && data.error ? data.error : "Сервер отклонил запрос (код " + res.status + ").");
    });
  }

  /* ---------- кэш и показ ---------- */
  // фон поверх инициалов: background-size: cover не растягивает картинку и на iOS 9
  function html(login) {
    var key = keyOf(login), url = cache.hasOwnProperty(key) ? cache[key].url : "";
    return url ? '<span class="avatar-img" style="background-image:url(' + url + ')"></span>' : "";
  }
  function paintNode(node, url) {
    var image = node.getElementsByClassName("avatar-img")[0];
    if (!url) { if (image) node.removeChild(image); return; }
    if (!image) {
      image = document.createElement("span"); image.className = "avatar-img";
      node.insertBefore(image, node.firstChild); // точка присутствия остаётся поверх
    }
    image.style.backgroundImage = "url(" + url + ")";
  }
  function paintAll(login) {
    var nodes = document.querySelectorAll("[data-avatar]"), key = keyOf(login), i;
    for (i = 0; i < nodes.length; i++) {
      if (keyOf(nodes[i].getAttribute("data-avatar")) === key) paintNode(nodes[i], cache.hasOwnProperty(key) ? cache[key].url : "");
    }
  }
  // сначала заменяем картинку на экране, потом освобождаем прежний объектный URL
  function replace(login, url) {
    var entry = entryOf(login), old = entry.url;
    entry.url = url;
    paintAll(login);
    if (old && old !== url) URLS.revokeObjectURL(old);
  }
  function loadImage(url) {
    return new Promise(function (resolve, reject) {
      var image = new Image();
      image.onload = function () { resolve(image); };
      image.onerror = function () { reject(new Error("decode")); };
      image.src = url;
    });
  }
  // maxAge — насколько старую копию ещё считать свежей
  function load(login, maxAge) {
    if (!options || !login || !options.token()) return;
    var entry = entryOf(login);
    if (entry.busy || (entry.at && new Date().getTime() - entry.at < (maxAge === undefined ? STALE : maxAge))) return;
    entry.busy = true;
    queue.push(String(login));
    next();
  }
  function next() {
    while (active < PARALLEL && queue.length) fetchOne(queue.shift());
  }
  function fetchOne(login) {
    var entry = entryOf(login), version = entry.version, run = epoch;
    function outdated() { return run !== epoch || cache[keyOf(login)] !== entry || entry.version !== version; }
    function done(url, ok) {
      if (run !== epoch) { if (url) URLS.revokeObjectURL(url); return; }
      active -= 1;
      if (outdated()) { if (url) URLS.revokeObjectURL(url); }
      else {
        entry.busy = false;
        // после сбоя повторим не раньше чем через минуту
        entry.at = new Date().getTime() - (ok ? 0 : STALE - 60000);
        if (ok) replace(login, url);
      }
      next();
    }
    active += 1;
    send("GET", endpoint() + "?login=" + encodeURIComponent(String(login).toLowerCase())).then(function (res) {
      if (res.status === 404) { done("", true); return null; } // аватарки нет — остаются инициалы
      if (res.status !== 200) { done("", false); return null; }
      var url = URLS.createObjectURL(res.blob);
      return loadImage(url).then(function () { done(url, true); }, function () { URLS.revokeObjectURL(url); done("", true); });
    }).catch(function () { done("", false); });
  }
  // для всех аватарок, которые сейчас есть в разметке
  function refresh(root) {
    var nodes = (root || document).querySelectorAll("[data-avatar]"), i, login;
    for (i = 0; i < nodes.length; i++) {
      login = nodes[i].getAttribute("data-avatar");
      paintNode(nodes[i], entryOf(login).url);
      load(login);
    }
  }
  function forget(login) {
    var key = keyOf(login);
    if (!cache.hasOwnProperty(key)) return;
    replace(login, "");
    delete cache[key];
  }
  // выход из аккаунта: освобождаем всё и отбрасываем незавершённые ответы
  function reset() {
    var key;
    epoch += 1; queue = []; active = 0;
    for (key in cache) if (cache.hasOwnProperty(key)) replace(key.slice(1), "");
    cache = {};
  }
  // своя аватарка после установки или удаления: показываем сразу, не дожидаясь повторной загрузки
  function setOwn(login, blob) {
    var entry = entryOf(login);
    entry.version += 1; entry.busy = false; entry.at = new Date().getTime();
    replace(login, blob ? URLS.createObjectURL(blob) : "");
  }
  function upload(login, blob) {
    var run = epoch;
    return send("POST", endpoint(), blob, blob.type).then(function (res) {
      if (res.status !== 201 && res.status !== 200) return responseError(res);
      if (run === epoch) setOwn(login, blob);
      return null;
    });
  }
  function remove(login) {
    var run = epoch;
    return send("DELETE", endpoint()).then(function (res) {
      if (res.status !== 200 && res.status !== 204) return responseError(res);
      if (run === epoch) setOwn(login, null);
      return null;
    });
  }

  /* ---------- подготовка выбранного файла ---------- */
  function readBytes(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(new Uint8Array(reader.result)); };
      reader.onerror = function () { reject(fail("Не удалось прочитать файл.")); };
      reader.readAsArrayBuffer(blob);
    });
  }
  // тип определяем по содержимому: некоторые Android не заполняют file.type
  function sniff(b) {
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
    return "";
  }
  // ориентация из EXIF (1–8); 1, если её нет
  function orientationOf(b) {
    var at = 2, length, tiff, little, ifd, count, i;
    function u16(o) { return little ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]; }
    while (at + 4 < b.length && b[at] === 0xff) {
      length = (b[at + 2] << 8) | b[at + 3];
      if (b[at + 1] === 0xe1 && b[at + 4] === 0x45 && b[at + 5] === 0x78 && b[at + 6] === 0x69 && b[at + 7] === 0x66) {
        tiff = at + 10; little = b[tiff] === 0x49;
        ifd = tiff + (little ? u16(tiff + 4) + u16(tiff + 6) * 65536 : u16(tiff + 4) * 65536 + u16(tiff + 6));
        count = u16(ifd) || 0;
        for (i = 0; i < count && ifd + 14 + i * 12 <= b.length; i++) {
          if (u16(ifd + 2 + i * 12) === 0x0112) { var value = u16(ifd + 10 + i * 12); return value >= 1 && value <= 8 ? value : 1; }
        }
        return 1;
      }
      if (b[at + 1] === 0xda || length < 2) break;
      at += 2 + length;
    }
    return 1;
  }
  // новые браузеры сами поворачивают снимок по EXIF, iOS 9 — нет. Проверяем на картинке 2×1 с ориентацией 6.
  function autoRotates() {
    if (rotates) return rotates;
    var canvas = document.createElement("canvas"), data;
    canvas.width = 2; canvas.height = 1;
    data = window.atob(canvas.toDataURL("image/jpeg").split(",")[1]);
    var exif = "\xff\xe1\x00\x22Exif\x00\x00MM\x00\x2a\x00\x00\x00\x08\x00\x01\x01\x12\x00\x03\x00\x00\x00\x01\x00\x06\x00\x00\x00\x00\x00\x00";
    rotates = loadImage("data:image/jpeg;base64," + window.btoa(data.slice(0, 2) + exif + data.slice(2))).then(function (image) {
      return image.width === 1;
    }, function () { return false; });
    return rotates;
  }
  function toBlob(dataUrl) {
    var data = window.atob(dataUrl.split(",")[1]), bytes = new Uint8Array(data.length), i;
    for (i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i);
    return new Blob([bytes], { type: "image/jpeg" });
  }
  // уменьшенная копия снимка, уже повёрнутая как надо: по ней и идёт обрезка
  function upright(image, orientation) {
    var k = Math.min(1, WORK / Math.max(image.width, image.height));
    var w = Math.max(1, Math.round(image.width * k)), h = Math.max(1, Math.round(image.height * k));
    var canvas = document.createElement("canvas"), ctx;
    canvas.width = orientation > 4 ? h : w; canvas.height = orientation > 4 ? w : h;
    ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height); // прозрачность PNG не должна стать чёрной
    ctx.translate(canvas.width / 2, canvas.height / 2);
    if (orientation === 2) ctx.scale(-1, 1);
    else if (orientation === 3) ctx.rotate(Math.PI);
    else if (orientation === 4) ctx.scale(1, -1);
    else if (orientation === 5) { ctx.rotate(Math.PI / 2); ctx.scale(1, -1); }
    else if (orientation === 6) ctx.rotate(Math.PI / 2);
    else if (orientation === 7) { ctx.rotate(-Math.PI / 2); ctx.scale(1, -1); }
    else if (orientation === 8) ctx.rotate(-Math.PI / 2);
    ctx.drawImage(image, -w / 2, -h / 2, w, h);
    return canvas;
  }

  /* ---------- ручная обрезка ---------- */
  // квадрат из рабочей копии → JPEG не больше 512×512: его покажет любой браузер, включая те, что не знают WebP
  function cut(source, x, y, side) {
    side = Math.min(side, source.width, source.height);
    x = Math.max(0, Math.min(x, source.width - side));
    y = Math.max(0, Math.min(y, source.height - side));
    var size = Math.max(1, Math.min(SIDE, Math.round(side))), canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    canvas.getContext("2d").drawImage(source, x, y, side, side, 0, 0, size, size);
    return toBlob(canvas.toDataURL("image/jpeg", 0.85));
  }
  // окно внутри host: фото двигают пальцем или мышью, масштаб — щипком, колесом или ползунком.
  // Положение меняется через transform: на старых iPad это заметно плавнее, чем left/top.
  function cropper(host, source) {
    var box = document.createElement("div"), mask = document.createElement("div"), range = document.createElement("input");
    var min = VIEW / Math.min(source.width, source.height);
    var zoom = Math.max(1, Math.min(5, Math.min(source.width, source.height) / 128)); // глубже — одни квадраты
    var scale = min, x = (VIEW - source.width * min) / 2, y = (VIEW - source.height * min) / 2, last = null;
    box.className = "crop-box"; mask.className = "crop-mask";
    range.className = "crop-zoom" + (zoom > 1 ? "" : " hidden");
    range.type = "range"; range.min = "0"; range.max = "100"; range.value = "0";
    range.setAttribute("aria-label", "Масштаб");
    box.appendChild(source); box.appendChild(mask);
    host.appendChild(box); host.appendChild(range);

    function draw() {
      x = Math.min(0, Math.max(x, VIEW - source.width * scale)); // за краем фото пустоты не бывает
      y = Math.min(0, Math.max(y, VIEW - source.height * scale));
      source.style.webkitTransform = source.style.transform = "translate3d(" + x + "px," + y + "px,0) scale(" + scale + ")";
    }
    // px, py — точка окна, которая при масштабировании остаётся на месте
    function zoomTo(value, px, py) {
      var next = Math.max(min, Math.min(value, min * zoom));
      x = px - (px - x) * next / scale; y = py - (py - y) * next / scale;
      scale = next;
      draw();
    }
    function syncRange() { if (zoom > 1) range.value = String(Math.round(Math.log(scale / min) / Math.log(zoom) * 100)); }
    range.oninput = range.onchange = function () { zoomTo(min * Math.pow(zoom, Number(range.value) / 100), VIEW / 2, VIEW / 2); };

    // середина касания (или курсор) и расстояние между пальцами
    function point(list) {
      var rect = box.getBoundingClientRect(), a = list[0], b = list[1] || a;
      return { x: (a.clientX + b.clientX) / 2 - rect.left, y: (a.clientY + b.clientY) / 2 - rect.top,
               gap: Math.sqrt(Math.pow(a.clientX - b.clientX, 2) + Math.pow(a.clientY - b.clientY, 2)), count: list.length };
    }
    function move(now) {
      if (!last) return;
      if (now.gap && last.gap) { zoomTo(scale * now.gap / last.gap, now.x, now.y); syncRange(); }
      x += now.x - last.x; y += now.y - last.y;
      last = now;
      draw();
    }
    function touch(event) {
      event.preventDefault(); // иначе вместе с фото поедет окно
      if (event.type === "touchmove" && last && last.count === event.touches.length) move(point(event.touches));
      else last = event.touches.length ? point(event.touches) : null; // добавили или убрали палец — начинаем отсчёт заново
    }
    function mouseMove(event) { move(point([event])); }
    function mouseUp() {
      last = null;
      document.removeEventListener("mousemove", mouseMove);
      document.removeEventListener("mouseup", mouseUp);
    }
    box.addEventListener("touchstart", touch);
    box.addEventListener("touchmove", touch);
    box.addEventListener("touchend", touch);
    box.addEventListener("touchcancel", touch);
    box.addEventListener("mousedown", function (event) {
      if (event.button !== 0) return;
      event.preventDefault();
      last = point([event]);
      document.addEventListener("mousemove", mouseMove);
      document.addEventListener("mouseup", mouseUp);
    });
    box.addEventListener("wheel", function (event) {
      event.preventDefault();
      var at = point([event]);
      zoomTo(scale * (event.deltaY < 0 ? 1.1 : 1 / 1.1), at.x, at.y); syncRange();
    });
    draw();

    return {
      blob: function () { return cut(source, -x / scale, -y / scale, VIEW / scale); },
      destroy: function () {
        mouseUp();
        if (box.parentNode) box.parentNode.removeChild(box);
        if (range.parentNode) range.parentNode.removeChild(range);
        source.width = source.height = 0; // сразу отдаём память canvas
      }
    };
  }
  // File из <input> → canvas для обрезки
  function prepare(file) {
    if (!file) return Promise.reject(fail("Файл не выбран."));
    if (!file.size) return Promise.reject(fail("Файл пустой. Выберите другое изображение."));
    if (file.size > MAX_BYTES) return Promise.reject(fail("Файл слишком большой. Максимальный размер — 5 МБ."));
    return readBytes(file).then(function (bytes) {
      var type = sniff(bytes);
      if (!type) throw fail("Поддерживаются только JPEG, PNG и WebP.");
      var url = URLS.createObjectURL(new Blob([file], { type: type }));
      var broken = type === "image/webp" ? "Не удалось открыть WebP: возможно, этот браузер его не поддерживает. Выберите JPEG или PNG."
        : "Не удалось открыть изображение: оно повреждено или слишком большое для этого устройства.";
      return loadImage(url).then(function (image) {
        if (!image.width || !image.height) throw fail(broken);
        if (image.width * image.height > MAX_PIXELS) throw fail("Слишком большое разрешение изображения.");
        var orientation = type === "image/jpeg" ? orientationOf(bytes) : 1;
        return (orientation === 1 ? Promise.resolve(false) : autoRotates()).then(function (auto) {
          return upright(image, auto ? 1 : orientation);
        });
      }).then(function (canvas) { URLS.revokeObjectURL(url); return canvas; }, function (e) {
        URLS.revokeObjectURL(url);
        throw e.message === "decode" ? fail(broken) : e;
      });
    });
  }

  window.AvorerAvatars = {
    init: function (value) { options = value; },
    html: html, load: load, refresh: refresh, forget: forget, reset: reset,
    prepare: prepare, cropper: cropper, upload: upload, remove: remove,
    has: function (login) { return !!html(login); },
    url: function (login) { var key = keyOf(login); return cache.hasOwnProperty(key) ? cache[key].url : ""; },
    // запросить аватарку заранее (нужна для уведомления, пока в списке она ещё не показывалась)
    ensure: function (login) { load(login); }
  };
}());
