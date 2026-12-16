(function () {
  "use strict";

  var readToken, mediaPath, observer, changes, nodes = [], queue = [], active = 0;
  var reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function fetchSticker(id, token) {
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
  function draw(item, blob) {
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
    var token = readToken();
    active++;
    fetchSticker(item.id, token).then(function (blob) {
      if (!item.disposed && token === readToken()) return draw(item, blob);
    }).catch(function () {
      if (!item.disposed) {
        item.node.textContent = item.fallback;
        item.node.title = "Не удалось показать стикер";
      }
    }).then(function () { active--; pump(); });
  }
  function pump() {
    while (active < 4 && queue.length) {
      var item = queue.shift();
      if (!item.disposed && item.visible) load(item);
      else item.queued = false;
    }
  }
  function visibility(item, visible) {
    item.visible = visible;
    if (visible && !item.queued) { item.queued = true; queue.push(item); pump(); }
    play(item);
  }
  function mount(node) {
    if (node.axmlSticker || !readToken()) return;
    var item = {
      node: node, id: Number(node.getAttribute("data-sticker-id")),
      format: node.getAttribute("data-sticker-format"), fallback: node.textContent,
      visible: false, disposed: false, queued: false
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
  function html(sticker, escape) {
    var fallback = sticker.emoji || "Стикер", id = Number(sticker.id);
    return '<span class="sticker-art" role="img" aria-label="' + escape("Стикер " + (sticker.emoji || "")) +
      '" data-sticker-id="' + id + '" data-sticker-format="' + escape(sticker.format) + '">' + escape(fallback) + '</span>';
  }

  window.AvorerStickers = {
    init: init, watch: watch, html: html,
    reset: function () { nodes.forEach(clear); nodes = []; queue = []; }
  };
}());
