/* Устройства звука AXML: выбор микрофона и динамика, громкость и проверка микрофона.
   Работает в браузере и в приложении для компьютера. Пустой id = «По умолчанию» (то, что выбрала система). */
(function () {
  "use strict";
  var KEY = "avorerxml.audio";
  var cfg = read(), testState = null, listeners = [];

  function read() {
    var o = { inId: "", outId: "", inVol: 100, outVol: 100 }, saved = null;
    try { saved = JSON.parse(window.localStorage.getItem(KEY) || "null"); } catch (e) { saved = null; }
    if (saved && typeof saved === "object") {
      if (typeof saved.inId === "string") o.inId = saved.inId;
      if (typeof saved.outId === "string") o.outId = saved.outId;
      if (isFinite(saved.inVol)) o.inVol = Math.max(0, Math.min(100, Math.round(Number(saved.inVol))));
      if (isFinite(saved.outVol)) o.outVol = Math.max(0, Math.min(100, Math.round(Number(saved.outVol))));
    }
    return o;
  }
  function save() { try { window.localStorage.setItem(KEY, JSON.stringify(cfg)); } catch (e) {} }
  function mediaApi() { var n = window.navigator; return n && n.mediaDevices && n.mediaDevices.getUserMedia ? n.mediaDevices : null; }
  function supported() { return !!(mediaApi() && mediaApi().enumerateDevices); }
  function sinkSupported() {
    try { return !!(window.HTMLMediaElement && window.HTMLMediaElement.prototype.setSinkId); } catch (e) { return false; }
  }
  function constraints() {
    var c = { echoCancellation: true, noiseSuppression: true };
    if (cfg.inId) c.deviceId = { exact: cfg.inId };
    return { audio: c };
  }
  // запрос микрофона: если выбранное устройство пропало, откатываемся на «По умолчанию»
  function openMic() {
    var api = mediaApi();
    if (!api) return Promise.reject(new Error("unsupported"));
    return api.getUserMedia(constraints()).then(null, function (err) {
      if (cfg.inId && err && (err.name === "OverconstrainedError" || err.name === "NotFoundError")) {
        cfg.inId = ""; save();
        return api.getUserMedia({ audio: true });
      }
      throw err;
    });
  }
  function Ctx() { return window.AudioContext || window.webkitAudioContext; }
  // громкость микрофона: пропускаем поток через усилитель; на 100 % поток остаётся как есть
  function processStream(stream) {
    var C = Ctx(), ctx, src, gain, dest;
    if (cfg.inVol >= 100 || !C) return { stream: stream, stop: function () {} };
    try {
      ctx = new C(); src = ctx.createMediaStreamSource(stream); gain = ctx.createGain(); dest = ctx.createMediaStreamDestination();
      gain.gain.value = cfg.inVol / 100; src.connect(gain); gain.connect(dest);
      return { stream: dest.stream, stop: function () { try { ctx.close(); } catch (e) {} } };
    } catch (e) { return { stream: stream, stop: function () {} }; }
  }
  // воспроизведение: громкость и устройство вывода
  function prepare(audio) {
    try { audio.volume = cfg.outVol / 100; } catch (e) {}
    if (cfg.outId && audio.setSinkId) { try { var p = audio.setSinkId(cfg.outId); if (p && p.catch) p.catch(function () {}); } catch (e) {} }
  }
  function prepareContext(ctx) {
    if (cfg.outId && ctx && ctx.setSinkId) { try { var p = ctx.setSinkId(cfg.outId); if (p && p.catch) p.catch(function () {}); } catch (e) {} }
  }
  function devices() {
    var api = mediaApi();
    if (!api || !api.enumerateDevices) return Promise.resolve({ inputs: [], outputs: [], labels: false });
    return api.enumerateDevices().then(function (list) {
      var out = { inputs: [], outputs: [], labels: false }, i, d;
      for (i = 0; i < list.length; i++) {
        d = list[i];
        if (d.label) out.labels = true;
        if (d.deviceId === "default" || d.deviceId === "communications") continue;   // «По умолчанию» добавляем сами
        if (d.kind === "audioinput") out.inputs.push({ id: d.deviceId, label: d.label });
        else if (d.kind === "audiooutput") out.outputs.push({ id: d.deviceId, label: d.label });
      }
      return out;
    }, function () { return { inputs: [], outputs: [], labels: false }; });
  }
  function notify() { var i; for (i = 0; i < listeners.length; i++) { try { listeners[i](); } catch (e) {} } }
  function set(patch) {
    var k;
    for (k in patch) if (patch.hasOwnProperty(k)) cfg[k] = patch[k];
    save(); notify();
  }
  /* проверка микрофона: onLevel(0..1) вызывается около 20 раз в секунду, пока идёт проверка */
  function stopTest() {
    var t = testState, i;
    if (!t) return;
    testState = null;
    window.clearInterval(t.timer);
    try { var tr = t.stream.getTracks(); for (i = 0; i < tr.length; i++) tr[i].stop(); } catch (e) {}
    try { t.ctx.close(); } catch (e2) {}
    if (t.onStop) { try { t.onStop(); } catch (e3) {} }
  }
  function startTest(onLevel, onStop) {
    var C = Ctx();
    stopTest();
    if (!C) return Promise.reject(new Error("unsupported"));
    return openMic().then(function (stream) {
      var ctx = new C(), src = ctx.createMediaStreamSource(stream), gain = ctx.createGain(), an = ctx.createAnalyser(), data, state;
      an.fftSize = 512; gain.gain.value = cfg.inVol / 100;
      src.connect(gain); gain.connect(an);
      data = new Uint8Array(an.fftSize);
      state = { stream: stream, ctx: ctx, onStop: onStop, timer: 0 };
      state.timer = window.setInterval(function () {
        var i, sum = 0, v;
        an.getByteTimeDomainData(data);
        for (i = 0; i < data.length; i++) { v = (data[i] - 128) / 128; sum += v * v; }
        onLevel(Math.min(1, Math.sqrt(sum / data.length) * 4));
      }, 50);
      testState = state;
    });
  }
  window.AvorerAudio = {
    supported: supported, sinkSupported: sinkSupported, config: function () { return cfg; }, set: set,
    constraints: constraints, openMic: openMic, processStream: processStream, prepare: prepare, prepareContext: prepareContext,
    devices: devices, startTest: startTest, stopTest: stopTest, testing: function () { return !!testState; },
    onChange: function (fn) { listeners.push(fn); }
  };
})();
