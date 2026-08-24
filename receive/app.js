'use strict';
/* global QRB, jsQR */
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var els = {
    video: $('video'), bigstart: $('bigstart'), flash: $('flash'),
    engine: $('engine'), status: $('status'), bar: $('bar'), grid: $('grid'),
    metrics: $('metrics'), mRate: $('m-rate'), mCapture: $('m-capture'),
    mFps: $('m-fps'), mFrames: $('m-frames'),
    camctl: $('camctl'), torch: $('btn-torch'), zoomwrap: $('zoomwrap'), zoom: $('in-zoom'),
    calib: $('calib'), calibBody: document.querySelector('#calib tbody'), calibMsg: $('calibmsg'),
    done: $('done'), save: $('btn-save'), share: $('btn-share'), next: $('btn-next')
  };

  var decoder = new QRB.FountainDecoder();
  var detector = null;         // BarcodeDetector | 'jsqr'
  var jsqrCanvas = null;
  var track = null;
  var wakeLock = null;
  var scanning = false;
  var receivedFile = null;     // {blob, name, size, hashOk}

  var stats = {
    firstFrameAt: 0, lastUiAt: 0,
    scanCount: 0, scanWindowStart: 0, scanFps: 0,
    calib: new Map(),          // blockLen -> {count, minSeq, maxSeq, firstT, lastT}
    calibLastSeen: 0
  };

  // ------------------------------------------------------------- detector
  async function pickDetector() {
    if ('BarcodeDetector' in window) {
      try {
        var formats = await window.BarcodeDetector.getSupportedFormats();
        if (formats.includes('qr_code')) {
          els.engine.textContent = 'native detector';
          return new window.BarcodeDetector({ formats: ['qr_code'] });
        }
      } catch (e) {}
    }
    await new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = '../vendor/jsQR.js';
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
    els.engine.textContent = 'jsQR fallback (slower)';
    jsqrCanvas = document.createElement('canvas');
    return 'jsqr';
  }

  // --------------------------------------------------------------- camera
  async function startCamera() {
    try {
      var stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'environment',
          width: { ideal: 1920 }, height: { ideal: 1080 }
        },
        audio: false
      });
    } catch (e) {
      els.status.innerHTML = '<b>Camera blocked.</b> Allow camera access and reload. (' + e.name + ')';
      return;
    }
    els.video.srcObject = stream;
    await els.video.play();
    els.bigstart.style.display = 'none';
    track = stream.getVideoTracks()[0];
    setupTrackControls();
    detector = await pickDetector();
    scanning = true;
    stats.scanWindowStart = performance.now();
    els.status.innerHTML = 'Scanning… point at the QR stream.';
    acquireWakeLock();
    scanLoop();
  }

  function setupTrackControls() {
    var caps = track.getCapabilities ? track.getCapabilities() : {};
    var shown = false;
    if (caps.torch) {
      els.torch.style.display = 'inline-block';
      shown = true;
      var on = false;
      els.torch.onclick = function () {
        on = !on;
        track.applyConstraints({ advanced: [{ torch: on }] }).catch(function () {});
        els.torch.style.opacity = on ? 1 : 0.6;
      };
    }
    if (caps.zoom && caps.zoom.max > caps.zoom.min) {
      els.zoomwrap.style.display = 'flex';
      shown = true;
      els.zoom.min = caps.zoom.min;
      els.zoom.max = Math.min(caps.zoom.max, 8);
      els.zoom.step = caps.zoom.step || 0.1;
      els.zoom.value = track.getSettings().zoom || caps.zoom.min;
      els.zoom.oninput = function () {
        track.applyConstraints({ advanced: [{ zoom: +els.zoom.value }] }).catch(function () {});
      };
    }
    // Continuous focus where the platform allows asking for it (Android).
    if (caps.focusMode && caps.focusMode.includes('continuous')) {
      track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(function () {});
    }
    els.camctl.style.display = shown ? 'flex' : 'none';
  }

  // ------------------------------------------------------------ scan loop
  function scanLoop() {
    var video = els.video;
    var useRvfc = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;

    function schedule() {
      if (!scanning) return;
      if (useRvfc) video.requestVideoFrameCallback(step);
      else requestAnimationFrame(step);
    }

    async function step() {
      if (!scanning) return;
      try {
        if (detector === 'jsqr') scanJsqr(video);
        else await scanNative(video);
      } catch (e) { /* per-frame errors are non-fatal */ }
      stats.scanCount++;
      var now = performance.now();
      if (now - stats.scanWindowStart > 1000) {
        stats.scanFps = stats.scanCount / ((now - stats.scanWindowStart) / 1000);
        stats.scanCount = 0;
        stats.scanWindowStart = now;
        updateUi();
      }
      schedule();
    }
    schedule();
  }

  async function scanNative(video) {
    var codes = await detector.detect(video);
    for (var i = 0; i < codes.length; i++) handleText(codes[i].rawValue);
  }

  function scanJsqr(video) {
    var vw = video.videoWidth, vh = video.videoHeight;
    if (!vw) return;
    var scale = Math.min(1, 800 / Math.max(vw, vh));
    var w = Math.round(vw * scale), h = Math.round(vh * scale);
    if (jsqrCanvas.width !== w) { jsqrCanvas.width = w; jsqrCanvas.height = h; }
    var ctx = jsqrCanvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(video, 0, 0, w, h);
    var img = ctx.getImageData(0, 0, w, h);
    var code = jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
    if (code && code.data) handleText(code.data);
  }

  // ---------------------------------------------------------- frame intake
  function handleText(text) {
    if (!text || receivedFile) return;
    var bytes = QRB.base45Decode(text);
    if (!bytes) return;
    var frame = QRB.unpackFrame(bytes);
    if (!frame) return;

    if (frame.flags & QRB.FLAG_CALIBRATION) { handleCalibFrame(frame); return; }

    var status = decoder.addFrame(frame);
    if (status === 'ignored') return;
    if (status === 'new-session') resetProgressUi();
    if (!stats.firstFrameAt) stats.firstFrameAt = performance.now();
    if (status === 'duplicate') return;
    pulse();
    if (status === 'done') { finish(); return; }
    updateUi();
  }

  var pulseTimer = null;
  function pulse() {
    els.flash.style.opacity = 0.18;
    clearTimeout(pulseTimer);
    pulseTimer = setTimeout(function () { els.flash.style.opacity = 0; }, 90);
  }

  // ------------------------------------------------------------ calibration
  function handleCalibFrame(f) {
    var e = stats.calib.get(f.blockLen);
    var now = performance.now();
    if (!e) {
      e = { count: 0, minSeq: f.seq, maxSeq: f.seq, firstT: now, lastT: now };
      stats.calib.set(f.blockLen, e);
    }
    e.count++;
    e.minSeq = Math.min(e.minSeq, f.seq);
    e.maxSeq = Math.max(e.maxSeq, f.seq);
    e.lastT = now;
    stats.calibLastSeen = now;
    renderCalib();
  }

  function renderCalib() {
    els.calib.style.display = 'block';
    var rows = [];
    var best = null;
    stats.calib.forEach(function (e, blockLen) {
      var span = e.maxSeq - e.minSeq + 1;
      var caught = e.count / span;
      var dur = Math.max(0.2, (e.lastT - e.firstT) / 1000);
      var rate = e.count > 1 ? (e.count * blockLen) / dur : 0;
      var row = { blockLen: blockLen, caught: caught, rate: rate };
      rows.push(row);
      if (!best || row.rate > best.rate) best = row;
    });
    rows.sort(function (a, b) { return a.blockLen - b.blockLen; });
    els.calibBody.innerHTML = rows.map(function (r) {
      return '<tr' + (best && r.blockLen === best.blockLen ? ' class="best"' : '') + '><td>' +
        r.blockLen + ' B</td><td>' + Math.round(r.caught * 100) + '%</td><td>' +
        human(r.rate) + '/s</td></tr>';
    }).join('');
    if (best && best.rate > 0) {
      els.calibMsg.textContent = '→ Set sender density to ' + best.blockLen +
        ' (decoded ' + human(best.rate) + '/s here).';
    }
  }

  // ----------------------------------------------------------------- UI
  function human(n) {
    if (n < 1024) return Math.round(n) + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }

  function resetProgressUi() {
    els.done.style.display = 'none';
    els.calib.style.display = 'none';
    stats.firstFrameAt = performance.now();
    receivedFile = null;
  }

  function updateUi() {
    var now = performance.now();
    if (now - stats.lastUiAt < 150) return;
    stats.lastUiAt = now;
    els.mFps.textContent = stats.scanFps.toFixed(0);
    if (!decoder.k || !stats.firstFrameAt) return;

    var pct = decoder.solvedCount / decoder.k;
    els.bar.style.display = 'block';
    els.bar.firstElementChild.style.width = (pct * 100).toFixed(1) + '%';
    els.metrics.style.display = 'flex';
    var elapsed = (now - stats.firstFrameAt) / 1000;
    var goodput = elapsed > 0.3 ? (decoder.solvedCount * decoder.blockLen) / elapsed : 0;
    els.mRate.textContent = human(goodput) + '/s';
    els.mCapture.textContent = Math.round(decoder.captureRate() * 100) + '%';
    els.mFrames.textContent = decoder.framesOk;
    els.status.innerHTML = 'Receiving: <b>' + decoder.solvedCount + '</b> / ' +
      decoder.k + ' blocks (' + Math.round(pct * 100) + '%)';
    drawGrid();
  }

  function drawGrid() {
    var k = decoder.k;
    if (k > 4096 || k < 2) { els.grid.style.display = 'none'; return; }
    var cols = Math.ceil(Math.sqrt(k * 6));
    var rows = Math.ceil(k / cols);
    if (els.grid.width !== cols) { els.grid.width = cols; els.grid.height = rows; }
    els.grid.style.display = 'block';
    els.grid.style.height = (rows * Math.max(2, Math.floor(els.grid.clientWidth / cols))) + 'px';
    var ctx = els.grid.getContext('2d');
    ctx.fillStyle = '#232937';
    ctx.fillRect(0, 0, cols, rows);
    ctx.fillStyle = '#4da3ff';
    for (var i = 0; i < k; i++) {
      if (decoder.blocks[i]) ctx.fillRect(i % cols, (i / cols) | 0, 1, 1);
    }
  }

  // --------------------------------------------------------------- finish
  async function gunzip(bytes) {
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function finish() {
    var container = decoder.getContainer();
    var parsed = QRB.parseContainer(container);
    if (!parsed) { els.status.innerHTML = '<b>Corrupt container</b> — try again.'; return; }
    var meta = parsed.meta;
    var data = parsed.data;
    try {
      if (meta.z) data = await gunzip(data);
    } catch (e) {
      els.status.innerHTML = '<b>Decompression failed</b> — try again.';
      return;
    }
    var hashOk = null;
    if (meta.h && window.crypto && crypto.subtle) {
      var d = await crypto.subtle.digest('SHA-256', data);
      var hex = Array.from(new Uint8Array(d)).map(function (b) {
        return b.toString(16).padStart(2, '0');
      }).join('');
      hashOk = hex === meta.h;
    }
    var blob = new Blob([data], { type: meta.t || 'application/octet-stream' });
    receivedFile = { blob: blob, name: meta.n || 'received.bin', hashOk: hashOk };

    var elapsed = (performance.now() - stats.firstFrameAt) / 1000;
    els.status.innerHTML = '<b>Done</b> in ' + elapsed.toFixed(1) + ' s (' +
      human(blob.size / elapsed) + '/s).';
    els.bar.firstElementChild.style.width = '100%';
    els.done.style.display = 'block';
    els.done.querySelector('.name').textContent = receivedFile.name;
    els.done.querySelector('.detail').innerHTML = human(blob.size) +
      (hashOk === null ? '' : hashOk
        ? ' · <span class="hash-ok">checksum OK ✓</span>'
        : ' · <span class="hash-bad">CHECKSUM MISMATCH ✗</span>');
    els.save.href = URL.createObjectURL(blob);
    els.save.download = receivedFile.name;
    if (navigator.canShare && navigator.canShare({ files: [new File([blob], receivedFile.name, { type: blob.type })] })) {
      els.share.style.display = 'inline-block';
    }
    if (navigator.vibrate) navigator.vibrate([60, 40, 60]);
  }

  els.share.addEventListener('click', function () {
    var f = new File([receivedFile.blob], receivedFile.name, { type: receivedFile.blob.type });
    navigator.share({ files: [f] }).catch(function () {});
  });

  els.next.addEventListener('click', function () {
    if (els.save.href) URL.revokeObjectURL(els.save.href);
    decoder.reset();
    receivedFile = null;
    stats.firstFrameAt = 0;
    stats.calib.clear();
    els.done.style.display = 'none';
    els.calib.style.display = 'none';
    els.bar.style.display = 'none';
    els.metrics.style.display = 'none';
    els.grid.style.display = 'none';
    els.status.textContent = 'Scanning… point at the QR stream.';
  });

  // ------------------------------------------------------------ wake lock
  async function acquireWakeLock() {
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {}
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && scanning) acquireWakeLock();
  });

  // --------------------------------------------------------------- boot
  els.bigstart.addEventListener('click', startCamera);

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(function () {});
  }
})();
