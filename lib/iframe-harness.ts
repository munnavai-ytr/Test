import { CANVAS_HEIGHT, CANVAS_WIDTH, THREE_JS_CDN_URL } from './constants';

export function detectStaticIssues(html: string): string[] {
  const issues: string[] = [];

  // Extract inline script contents only (ignore <script src=...>)
  const scriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  let combinedScripts = '';

  while ((match = scriptRegex.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    combinedScripts += '\n' + (match[2] ?? '');
  }

  // Strip JS comments to avoid false positives in comments
  const uncommented = combinedScripts
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');

  if (/\bMath\.random\s*\(/.test(uncommented)) {
    issues.push(
      'Non-deterministic call detected: Math.random() is forbidden. Use a seeded deterministic PRNG.'
    );
  }
  if (/\bDate\.now\s*\(/.test(uncommented)) {
    issues.push(
      'Non-deterministic call detected: Date.now() is forbidden. Derive all animation from render(t).'
    );
  }
  if (/\bnew\s+Date\s*\(/.test(uncommented)) {
    issues.push(
      'Non-deterministic call detected: new Date() is forbidden. Derive all animation from render(t).'
    );
  }
  if (/\bperformance\.now\s*\(/.test(uncommented)) {
    issues.push(
      'Non-deterministic call detected: performance.now() is forbidden. Derive all animation from render(t).'
    );
  }

  if (/<audio\b/i.test(html) || /\bAudioContext\b|\bwebkitAudioContext\b/.test(uncommented)) {
    issues.push('Audio element or WebAudio API detected. Video must be silent.');
  }

  if (/<img\b/i.test(html)) {
    issues.push('<img> tag detected. External or embedded images are not allowed.');
  }

  if (/\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b/.test(uncommented)) {
    issues.push('Network call (fetch/XHR/WebSocket) detected inside generated HTML.');
  }

  if (!/<canvas\b/i.test(html)) {
    issues.push('No <canvas> element found in HTML.');
  }

  return issues;
}

export function buildCspContent(): string {
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${THREE_JS_CDN_URL}`,
    "style-src 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    'media-src blob:',
    "connect-src 'none'",
    "img-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
  ].join('; ');
}

export function buildSandboxedSrcDoc(
  rawHtml: string,
  runId: string,
  staticIssues: string[]
): string {
  // Remove any AI-injected CSP meta tag so our strict CSP always wins
  let html = rawHtml.replace(
    /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/gi,
    ''
  );

  const csp = buildCspContent();
  const safeRunIdJson = JSON.stringify(runId);
  const safeStaticIssuesJson = JSON.stringify(staticIssues);

  const headInject = `<meta http-equiv="Content-Security-Policy" content="${csp}">
<script>
(function() {
  var RUN_ID = ${safeRunIdJson};
  var errors = [];
  var warnings = [];
  window.__SVT_ERRORS__ = errors;
  window.__SVT_WARNINGS__ = warnings;
  window.__SVT_RUN_ID__ = RUN_ID;

  function recordError(msg) {
    var text = String(msg || 'Unknown error');
    if (errors.indexOf(text) === -1) {
      errors.push(text);
    }
  }

  window.addEventListener('error', function(e) {
    var loc = e.filename ? ' (' + e.filename + ':' + e.lineno + ':' + e.colno + ')' : (e.lineno ? ' (line ' + e.lineno + ':' + e.colno + ')' : '');
    var msg = (e.message || (e.error && e.error.message) || 'Script error') + loc;
    if (e.target && e.target.tagName && e.target.tagName !== 'SCRIPT') {
      msg = 'Resource failed to load: <' + e.target.tagName.toLowerCase() + '>';
    }
    recordError(msg);
  }, true);

  window.addEventListener('unhandledrejection', function(e) {
    var r = e.reason;
    recordError('Unhandled promise rejection: ' + (r && r.stack ? r.stack : (r && r.message ? r.message : String(r))));
  });

  window.addEventListener('securitypolicyviolation', function(e) {
    var blocked = e.blockedURI || '(inline)';
    var dir = e.violatedDirective || e.effectiveDirective || 'csp';
    recordError('CSP blocked (' + dir + '): ' + blocked);
  });

  var origConsoleError = console.error;
  console.error = function() {
    try {
      var parts = Array.prototype.slice.call(arguments).map(function(a) {
        if (a && a.message) return a.message;
        try { return typeof a === 'object' ? JSON.stringify(a) : String(a); } catch(_) { return String(a); }
      });
      recordError('console.error: ' + parts.join(' '));
    } catch (_) {}
    if (origConsoleError) origConsoleError.apply(console, arguments);
  };
})();
</script>`;

  const bodyInject = `<script>
(function() {
  var RUN_ID = ${safeRunIdJson};
  var STATIC_ISSUES = ${safeStaticIssuesJson};
  var EXPECTED_W = ${CANVAS_WIDTH};
  var EXPECTED_H = ${CANVAS_HEIGHT};
  var checkStarted = false;
  var recordingActive = false;
  var stopRequested = false;
  var activeRecorder = null;
  var activeStream = null;
  var activeRaf = 0;
  var nextTickTimer = 0;
  var stopFlushTimer = 0;
  var onstopWatchdogTimer = 0;
  var contextLostHandler = null;
  var contextLostCanvas = null;

  function post(type, payload, transfer) {
    var msg = { __svt: true, runId: RUN_ID, type: type, payload: payload };
    try {
      if (transfer && transfer.length > 0) {
        window.parent.postMessage(msg, '*', transfer);
      } else {
        window.parent.postMessage(msg, '*');
      }
      return true;
    } catch (e) {
      if (type !== 'RECORD_ERROR') {
        try {
          window.parent.postMessage({
            __svt: true,
            runId: RUN_ID,
            type: 'RECORD_ERROR',
            payload: {
              error: 'Iframe communication failed while posting ' + type + ': ' + (e && e.message ? e.message : String(e))
            }
          }, '*');
        } catch (_) {}
      }
      return false;
    }
  }

  function clearScheduledTick() {
    if (activeRaf) {
      cancelAnimationFrame(activeRaf);
      activeRaf = 0;
    }
    if (nextTickTimer) {
      clearTimeout(nextTickTimer);
      nextTickTimer = 0;
    }
  }

  function clearStopTimers() {
    if (stopFlushTimer) {
      clearTimeout(stopFlushTimer);
      stopFlushTimer = 0;
    }
    if (onstopWatchdogTimer) {
      clearTimeout(onstopWatchdogTimer);
      onstopWatchdogTimer = 0;
    }
  }

  function cleanupMediaResources() {
    clearScheduledTick();
    clearStopTimers();
    if (contextLostCanvas && contextLostHandler) {
      try {
        contextLostCanvas.removeEventListener('webglcontextlost', contextLostHandler);
      } catch (_) {}
    }
    contextLostCanvas = null;
    contextLostHandler = null;
    if (activeStream) {
      try {
        var tracks = activeStream.getTracks ? activeStream.getTracks() : [];
        for (var i = 0; i < tracks.length; i++) {
          try { tracks[i].stop(); } catch (_) {}
        }
      } catch (_) {}
      activeStream = null;
    }
    activeRecorder = null;
    recordingActive = false;
  }

  function detectContextType(canvas) {
    try {
      if (canvas.getContext('webgl2')) return 'webgl2';
    } catch (_) {}
    try {
      if (canvas.getContext('webgl')) return 'webgl';
    } catch (_) {}
    try {
      if (canvas.getContext('2d')) return '2d';
    } catch (_) {}
    return 'unknown';
  }

  function sampleCanvasPixels(canvas, samplerCtx, sw, sh) {
    samplerCtx.clearRect(0, 0, sw, sh);
    samplerCtx.drawImage(canvas, 0, 0, sw, sh);
    return samplerCtx.getImageData(0, 0, sw, sh).data;
  }

  function analyzeFrame(data, prevData, firstData) {
    var totalPixels = data.length / 4;
    var nonTransparent = 0;
    var sumLuma = 0;
    var sumLumaSq = 0;
    var diffPrevSum = 0;
    var diffFirstSum = 0;

    for (var i = 0; i < data.length; i += 4) {
      var r = data[i];
      var g = data[i + 1];
      var b = data[i + 2];
      var a = data[i + 3];
      if (a > 10) nonTransparent++;
      var luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sumLuma += luma;
      sumLumaSq += luma * luma;

      if (prevData) {
        diffPrevSum += (Math.abs(r - prevData[i]) + Math.abs(g - prevData[i + 1]) + Math.abs(b - prevData[i + 2])) / 3;
      }
      if (firstData) {
        diffFirstSum += (Math.abs(r - firstData[i]) + Math.abs(g - firstData[i + 1]) + Math.abs(b - firstData[i + 2])) / 3;
      }
    }

    var meanLuma = sumLuma / totalPixels;
    var variance = Math.max(0, (sumLumaSq / totalPixels) - (meanLuma * meanLuma));
    var stdDevLuma = Math.sqrt(variance);
    var nonTransparentPct = nonTransparent / totalPixels;
    var diffFromPrev = prevData ? diffPrevSum / totalPixels : 0;
    var diffFromFirst = firstData ? diffFirstSum / totalPixels : 0;

    return {
      meanLuma: Math.round(meanLuma * 100) / 100,
      stdDevLuma: Math.round(stdDevLuma * 100) / 100,
      nonTransparentPct: Math.round(nonTransparentPct * 1000) / 1000,
      diffFromPrev: Math.round(diffFromPrev * 100) / 100,
      diffFromFirst: Math.round(diffFromFirst * 100) / 100,
      blank: nonTransparentPct < 0.02 || stdDevLuma < 0.9
    };
  }

  function runCheck() {
    if (checkStarted) return;
    checkStarted = true;
    var checkStartTime = performance.now();
    var readyDeadline = checkStartTime + 20000;

    function pollReady() {
      if (window.READY === true) {
        executeSamples(true);
        return;
      }
      if (window.__SVT_ERRORS__ && window.__SVT_ERRORS__.length > 0 && (performance.now() - checkStartTime) > 1200) {
        executeSamples(false);
        return;
      }
      if (performance.now() >= readyDeadline) {
        executeSamples(false);
        return;
      }
      setTimeout(pollReady, 100);
    }

    function executeSamples(readyReached) {
      var errs = (window.__SVT_ERRORS__ || []).slice();
      var warnings = (window.__SVT_WARNINGS__ || []).slice();
      var staticIssues = STATIC_ISSUES.slice();

      for (var s = 0; s < staticIssues.length; s++) {
        errs.push(staticIssues[s]);
      }

      if (!readyReached) {
        errs.push(
          'window.READY did not become true within timeout. ' +
          '(READY=' + String(window.READY) + ', typeof DUR=' + typeof window.DUR + ', typeof render=' + typeof window.render + ')'
        );
      }

      var canvases = document.querySelectorAll('canvas');
      var canvas = canvases[0] || null;
      if (canvases.length === 0) {
        errs.push('No <canvas> element found in DOM.');
      } else if (canvases.length > 1) {
        warnings.push('Found ' + canvases.length + ' <canvas> elements; expected exactly 1.');
      }

      var cw = canvas ? canvas.width : 0;
      var ch = canvas ? canvas.height : 0;
      var contextType = canvas ? detectContextType(canvas) : 'none';

      if (canvas && (cw !== EXPECTED_W || ch !== EXPECTED_H)) {
        warnings.push('Canvas resolution is ' + cw + 'x' + ch + ' (expected ' + EXPECTED_W + 'x' + EXPECTED_H + ').');
      }

      var dur = Number(window.DUR);
      if (!isFinite(dur) || dur <= 0) {
        errs.push('window.DUR is invalid: ' + String(window.DUR));
        dur = 10;
      } else if (dur < 10 || dur > 45) {
        warnings.push('window.DUR (' + dur + 's) is outside the 10–45s range.');
      }

      if (typeof window.render !== 'function') {
        errs.push('window.render is not a function (found ' + typeof window.render + ').');
      }

      var frames = [];
      var blankCount = 0;
      var maxDiff = 0;

      if (canvas && typeof window.render === 'function' && isFinite(dur) && dur > 0) {
        var sw = 72;
        var sh = 128;
        var sampler = document.createElement('canvas');
        sampler.width = sw;
        sampler.height = sh;
        var sCtx = sampler.getContext('2d', { willReadFrequently: true });
        var prevData = null;
        var firstData = null;

        for (var i = 0; i < 10; i++) {
          var frac = i / 9;
          var t = Math.round((0.03 + frac * 0.94) * dur * 100) / 100;
          var frameErr = undefined;
          var stats = {
            meanLuma: 0,
            stdDevLuma: 0,
            nonTransparentPct: 0,
            diffFromPrev: 0,
            diffFromFirst: 0,
            blank: true
          };

          try {
            window.render(t);
            if (!sCtx) {
              throw new Error('Could not create 2D sampler context.');
            }
            var data = sampleCanvasPixels(canvas, sCtx, sw, sh);
            stats = analyzeFrame(data, prevData, firstData);
            var copy = new Uint8ClampedArray(data);
            prevData = copy;
            if (!firstData) firstData = copy;
            if (stats.diffFromPrev > maxDiff) maxDiff = stats.diffFromPrev;
            if (stats.diffFromFirst > maxDiff) maxDiff = stats.diffFromFirst;
          } catch (renderErr) {
            frameErr = renderErr && renderErr.message ? renderErr.message : String(renderErr);
            errs.push('render(' + t + ') threw error: ' + frameErr);
            stats.blank = true;
          }

          if (stats.blank) blankCount++;

          frames.push({
            index: i,
            t: t,
            meanLuma: stats.meanLuma,
            stdDevLuma: stats.stdDevLuma,
            nonTransparentPct: stats.nonTransparentPct,
            diffFromPrev: stats.diffFromPrev,
            diffFromFirst: stats.diffFromFirst,
            blank: stats.blank,
            error: frameErr
          });
        }

        // Pull in any errors logged during render(t)
        var latestErrs = window.__SVT_ERRORS__ || [];
        for (var k = 0; k < latestErrs.length; k++) {
          if (errs.indexOf(latestErrs[k]) === -1) errs.push(latestErrs[k]);
        }

        if (blankCount > 0) {
          errs.push(blankCount + ' of 10 sampled frames appear blank or uniform solid color.');
        }
        if (maxDiff < 1.5 && frames.length >= 2) {
          errs.push('No visible motion or change detected across 10 sampled frames (max pixel diff: ' + maxDiff.toFixed(2) + ').');
        }
      }

      var ok = errs.length === 0;
      post('CHECK_RESULT', {
        ok: ok,
        errors: errs,
        warnings: warnings,
        staticIssues: staticIssues,
        canvasWidth: cw,
        canvasHeight: ch,
        contextType: contextType,
        dur: dur,
        readyReached: readyReached,
        frames: frames,
        blankCount: blankCount,
        maxDiff: Math.round(maxDiff * 100) / 100,
        durationMs: Math.round(performance.now() - checkStartTime)
      });
    }

    pollReady();
  }

  function pickMimeType() {
    if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) {
      return '';
    }
    var candidates = [
      'video/mp4;codecs=avc1.42E01E',
      'video/mp4;codecs=avc1',
      'video/mp4',
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm'
    ];
    for (var i = 0; i < candidates.length; i++) {
      try {
        if (MediaRecorder.isTypeSupported(candidates[i])) {
          return candidates[i];
        }
      } catch (_) {}
    }
    return '';
  }

  function startRecording() {
    if (recordingActive) return;
    recordingActive = true;
    stopRequested = false;

    var finalized = false;
    var stoppingStarted = false;
    var framesDrawn = 0;
    var lastFrameT = 0;
    var chosenMime = '';
    var captureMode = 'auto-30';
    var dur = 0;
    var wallStart = 0;

    function failRecording(message) {
      if (finalized) return;
      finalized = true;
      var recorderState = activeRecorder ? activeRecorder.state : 'none';
      cleanupMediaResources();
      var diag = message;
      if (framesDrawn > 0 || chosenMime) {
        diag += ' [frames=' + framesDrawn + ', t=' + lastFrameT.toFixed(1) + '/' + dur.toFixed(1) + 's, mime=' + (chosenMime || 'default') + ', mode=' + captureMode + ', state=' + recorderState + ']';
      }
      post('RECORD_ERROR', { error: diag });
    }

    function deliverDone(blob, finalMime, wallTimeMs, recordingFps) {
      var meta = {
        mimeType: finalMime,
        sizeBytes: blob.size,
        durationSec: dur,
        framesDrawn: framesDrawn,
        recordingFps: recordingFps,
        wallTimeMs: wallTimeMs
      };
      // Attempt direct Blob postMessage first; fall back to transferable ArrayBuffer if blocked/unsupported
      var directOk = false;
      try {
        window.parent.postMessage(
          { __svt: true, runId: RUN_ID, type: 'RECORD_DONE', payload: Object.assign({ blob: blob }, meta) },
          '*'
        );
        directOk = true;
      } catch (_) {
        directOk = false;
      }
      if (directOk) return;

      if (typeof blob.arrayBuffer === 'function') {
        blob.arrayBuffer().then(function(buf) {
          var transferred = post('RECORD_DONE', Object.assign({ buffer: buf }, meta), [buf]);
          if (!transferred) {
            post('RECORD_ERROR', { error: 'Failed to transfer recorded video buffer to parent window.' });
          }
        }).catch(function(err) {
          post('RECORD_ERROR', {
            error: 'Failed to read recorded video Blob for transfer: ' + (err && err.message ? err.message : String(err))
          });
        });
      } else {
        post('RECORD_ERROR', { error: 'Browser could not transfer the recorded video Blob across the sandbox boundary.' });
      }
    }

    try {
      var canvas = document.querySelector('canvas');
      if (!canvas) throw new Error('No <canvas> element found for recording.');
      if (typeof canvas.captureStream !== 'function') {
        throw new Error('canvas.captureStream() is not supported in this browser.');
      }
      if (typeof MediaRecorder === 'undefined') {
        throw new Error('MediaRecorder API is not supported in this browser.');
      }
      if (typeof window.render !== 'function') {
        throw new Error('window.render is not a function.');
      }

      dur = Number(window.DUR);
      if (!isFinite(dur) || dur <= 0) {
        throw new Error('Invalid window.DUR for recording: ' + String(window.DUR));
      }

      var contextType = detectContextType(canvas);
      chosenMime = pickMimeType();

      // Detect WebGL context loss during recording
      if (contextType === 'webgl' || contextType === 'webgl2') {
        contextLostCanvas = canvas;
        contextLostHandler = function(ev) {
          if (ev && ev.preventDefault) ev.preventDefault();
          stopRequested = true;
          failRecording('WebGL context was lost during recording.');
        };
        canvas.addEventListener('webglcontextlost', contextLostHandler, false);
      }

      // Prefer manual frame pushing (captureStream(0) + requestFrame) when available
      // to avoid wasting mobile CPU/encoder bandwidth on duplicate frames.
      var stream = null;
      var videoTrack = null;
      try {
        stream = canvas.captureStream(0);
        var vTracks = stream.getVideoTracks ? stream.getVideoTracks() : [];
        if (vTracks[0] && typeof vTracks[0].requestFrame === 'function') {
          videoTrack = vTracks[0];
          captureMode = 'manual-requestFrame';
        } else {
          for (var tIdx = 0; tIdx < vTracks.length; tIdx++) {
            try { vTracks[tIdx].stop(); } catch (_) {}
          }
          stream = null;
        }
      } catch (_) {
        stream = null;
        videoTrack = null;
      }

      if (!stream) {
        stream = canvas.captureStream(30);
        captureMode = 'auto-30';
      }
      activeStream = stream;

      var opts = { videoBitsPerSecond: 4500000 };
      if (chosenMime) opts.mimeType = chosenMime;

      var recorder;
      try {
        recorder = new MediaRecorder(stream, opts);
      } catch (_) {
        try {
          recorder = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
        } catch (__) {
          recorder = new MediaRecorder(stream);
        }
      }
      activeRecorder = recorder;
      if (recorder.mimeType) chosenMime = recorder.mimeType;

      var chunks = [];
      var lastProgressAt = 0;
      var lastFrameDrawnAt = 0;
      var tickInFlight = false;
      var MIN_FRAME_MS = 32; // Cap render cadence to ~30fps for mobile thermal/encoder stability

      recorder.ondataavailable = function(ev) {
        if (ev.data && ev.data.size > 0) {
          chunks.push(ev.data);
        }
      };

      recorder.onerror = function(ev) {
        var msg = (ev && ev.error && ev.error.message) ? ev.error.message : 'MediaRecorder encountered an encoding error.';
        failRecording(msg);
      };

      recorder.onstop = function() {
        if (finalized) return;
        finalized = true;
        var finalMime = recorder.mimeType || chosenMime || 'video/webm';
        var totalWallMs = Math.max(1, Math.round(performance.now() - (wallStart || performance.now())));
        cleanupMediaResources();

        if (stopRequested) return;

        var blob = new Blob(chunks, { type: finalMime });
        if (!blob || blob.size === 0) {
          post('RECORD_ERROR', {
            error: 'MediaRecorder produced an empty video file (0 bytes). [mime=' + finalMime + ', mode=' + captureMode + ', frames=' + framesDrawn + ']'
          });
          return;
        }
        var recordingFps = Math.round((framesDrawn / (totalWallMs / 1000)) * 10) / 10;
        deliverDone(blob, finalMime, totalWallMs, recordingFps);
      };

      function requestStopSafely() {
        if (stoppingStarted || finalized) return;
        stoppingStarted = true;
        clearScheduledTick();

        if (recorder.state === 'recording' && typeof recorder.requestData === 'function') {
          try { recorder.requestData(); } catch (_) {}
        }

        stopFlushTimer = setTimeout(function() {
          stopFlushTimer = 0;
          if (finalized) return;
          if (recorder.state === 'inactive') {
            return;
          }
          try {
            recorder.stop();
          } catch (stopErr) {
            failRecording('MediaRecorder.stop() failed: ' + (stopErr && stopErr.message ? stopErr.message : String(stopErr)));
            return;
          }
          // Safeguard if browser encoder hangs and never fires onstop
          onstopWatchdogTimer = setTimeout(function() {
            onstopWatchdogTimer = 0;
            if (!finalized) {
              failRecording('MediaRecorder did not finish (onstop event timed out after 6s).');
            }
          }, 6000);
        }, 160);
      }

      function scheduleNextTick(delayMs) {
        if (stopRequested || finalized || stoppingStarted) return;
        clearScheduledTick();
        var fired = false;
        var fire = function() {
          if (fired || stopRequested || finalized || stoppingStarted) return;
          fired = true;
          clearScheduledTick();
          step();
        };
        var fallbackMs = Math.max(24, (delayMs || 16) + 90);
        nextTickTimer = setTimeout(fire, fallbackMs);
        activeRaf = requestAnimationFrame(fire);
      }

      function pushFrame() {
        if (videoTrack && typeof videoTrack.requestFrame === 'function') {
          try { videoTrack.requestFrame(); } catch (_) {}
        }
      }

      // Draw initial frame before starting recorder
      window.render(0);
      framesDrawn = 1;
      lastFrameT = 0;

      // Start recorder (1000ms timeslice lowers mobile chunk/mux overhead)
      try {
        recorder.start(1000);
      } catch (_) {
        recorder.start();
      }

      wallStart = performance.now();
      lastFrameDrawnAt = wallStart;
      pushFrame();

      post('RECORD_STARTED', {
        mimeType: recorder.mimeType || chosenMime || 'video/webm',
        captureMode: captureMode,
        contextType: contextType,
        dur: dur,
        targetFps: 30
      });

      function step() {
        if (stopRequested || finalized || stoppingStarted || tickInFlight) return;
        tickInFlight = true;

        try {
          var now = performance.now();
          var elapsedSec = (now - wallStart) / 1000;
          var t = Math.min(dur, elapsedSec);

          // Avoid over-rendering on 90Hz/120Hz mobile displays
          if (elapsedSec < dur && (now - lastFrameDrawnAt) < MIN_FRAME_MS) {
            tickInFlight = false;
            scheduleNextTick(MIN_FRAME_MS - (now - lastFrameDrawnAt));
            return;
          }

          window.render(t);
          framesDrawn++;
          lastFrameT = t;
          lastFrameDrawnAt = performance.now();
          pushFrame();

          var afterNow = lastFrameDrawnAt;
          if (afterNow - lastProgressAt >= 250 || elapsedSec >= dur) {
            lastProgressAt = afterNow;
            var wallSec = Math.max(0.05, (afterNow - wallStart) / 1000);
            post('RECORD_PROGRESS', {
              pct: Math.min(100, Math.round((t / dur) * 100)),
              currentTime: Math.round(t * 10) / 10,
              dur: dur,
              framesDrawn: framesDrawn,
              fps: Math.round((framesDrawn / wallSec) * 10) / 10,
              captureMode: captureMode,
              mimeType: recorder.mimeType || chosenMime || 'video/webm'
            });
          }

          tickInFlight = false;

          if (elapsedSec >= dur) {
            requestStopSafely();
            return;
          }

          scheduleNextTick(16);
        } catch (err) {
          tickInFlight = false;
          stopRequested = true;
          try {
            if (recorder.state !== 'inactive') recorder.stop();
          } catch (_) {}
          failRecording(
            'render(' + lastFrameT.toFixed(2) + ') failed during recording: ' +
            (err && err.message ? err.message : String(err))
          );
        }
      }

      scheduleNextTick(16);
    } catch (err) {
      failRecording(err && err.message ? err.message : String(err));
    }
  }

  function stopAll() {
    stopRequested = true;
    var recorder = activeRecorder;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch (_) {
        cleanupMediaResources();
      }
      // Guarantee cleanup even if onstop never fires after manual stop
      setTimeout(cleanupMediaResources, 500);
    } else {
      cleanupMediaResources();
    }
  }

  window.addEventListener('message', function(e) {
    var msg = e.data;
    if (!msg || msg.__svt_cmd !== true || msg.runId !== RUN_ID) return;
    if (msg.command === 'CHECK') runCheck();
    if (msg.command === 'RECORD') startRecording();
    if (msg.command === 'STOP') stopAll();
  });

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(runCheck, 50);
  } else {
    window.addEventListener('DOMContentLoaded', function() {
      setTimeout(runCheck, 50);
    });
  }
})();
</script>`;

  // Inject headInject immediately after <head...>
  if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${headInject}`);
  } else if (/<html\b[^>]*>/i.test(html)) {
    html = html.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${headInject}</head>`);
  } else {
    html = `<!DOCTYPE html><html><head>${headInject}</head><body>${html}</body></html>`;
  }

  // Inject bodyInject immediately before </body>
  if (/<\/body\s*>/i.test(html)) {
    html = html.replace(/<\/body\s*>/i, () => `${bodyInject}\n</body>`);
  } else if (/<\/html\s*>/i.test(html)) {
    html = html.replace(/<\/html\s*>/i, () => `${bodyInject}\n</html>`);
  } else {
    html = `${html}\n${bodyInject}`;
  }

  return html;
}
