/* Nepali Sign Language fingerspelling recogniser — fully client side.
 *
 * Pipeline: webcam -> MediaPipe Hand Landmarker (21 landmarks) -> the same
 * normalisation used at training time -> a 42-128-128-49 MLP forward pass in
 * plain JS -> top-3 letters. The screen itself is in reader.js.
 *
 * Public API (window.AmpixaFingerspell):
 *   loadModel()                   -> Promise<spec>, the parsed fingerspell_model.json
 *   normalizeLandmarks(pts, opt)  -> Float64Array(42)
 *   forward(vec42)                -> Float64Array(nClasses) of softmax probabilities
 *   predict(pts, opt)             -> { probs, top: [{id, devanagari, roman, p}, ...] }
 *   TASKS_VISION_VERSION          the pinned @mediapipe/tasks-vision version
 *
 * Nothing here swallows an exception: every failure path either rejects the
 * promise or is rendered into the container as a visible error.
 */
(function () {
  'use strict';

  // Pinned exactly. 0.10.35 is the newest stable 0.10.x on npm; its
  // vision_bundle.mjs and wasm/ directory were verified to return 200 on jsdelivr.
  var TASKS_VISION_VERSION = '0.10.35';
  var TASKS_VISION_ESM =
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@' + TASKS_VISION_VERSION + '/vision_bundle.mjs';
  var TASKS_VISION_WASM =
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@' + TASKS_VISION_VERSION + '/wasm';
  var HAND_MODEL_URL =
    'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

  var MODEL_JSON = 'fingerspell_model.json';

  var WRIST = 0;
  var MIDDLE_MCP = 9;
  var N_LANDMARKS = 21;

  var BASE_URL = (function () {
    var s = document.currentScript;
    if (s && s.src) {
      return s.src.replace(/[^/]*$/, '');
    }
    // Fallback for bundlers / manual injection: assume we sit in nsl/ next to the page.
    return new URL('nsl/', document.baseURI).href;
  })();

  var spec = null;
  var specPromise = null;
  var layers = null;   // [{ w: Float64Array[], b: Float64Array }]
  var inMean = null;
  var inStd = null;

  function absUrl(name) {
    return new URL(name, BASE_URL).href;
  }

  function buildLayers(parsed) {
    if (!parsed || !Array.isArray(parsed.layers) || parsed.layers.length !== 3) {
      throw new Error('fingerspell_model.json: expected exactly 3 layers');
    }
    if (!Array.isArray(parsed.labels) || parsed.labels.length === 0) {
      throw new Error('fingerspell_model.json: missing label list');
    }
    if (!parsed.input || !Array.isArray(parsed.input.mean) || !Array.isArray(parsed.input.std)) {
      throw new Error('fingerspell_model.json: missing input.mean / input.std');
    }
    if (parsed.input.mean.length !== 42 || parsed.input.std.length !== 42) {
      throw new Error('fingerspell_model.json: input normalisation must have 42 entries');
    }
    if (parsed.activation !== 'relu') {
      throw new Error('fingerspell_model.json: unsupported activation ' + parsed.activation);
    }
    var built = parsed.layers.map(function (layer, i) {
      if (!Array.isArray(layer.w) || !Array.isArray(layer.b)) {
        throw new Error('layer ' + i + ': missing w or b');
      }
      if (layer.w.length !== layer.b.length) {
        throw new Error('layer ' + i + ': w has ' + layer.w.length + ' rows but b has ' + layer.b.length);
      }
      var nIn = layer.w[0].length;
      var w = layer.w.map(function (row, r) {
        if (row.length !== nIn) {
          throw new Error('layer ' + i + ' row ' + r + ': ragged weight matrix');
        }
        return Float64Array.from(row);
      });
      return { w: w, b: Float64Array.from(layer.b), nIn: nIn };
    });
    if (built[0].nIn !== 42) {
      throw new Error('layer 0 expects ' + built[0].nIn + ' inputs, need 42');
    }
    if (built[2].w.length !== parsed.labels.length) {
      throw new Error('output layer has ' + built[2].w.length + ' units but there are '
        + parsed.labels.length + ' labels');
    }
    inMean = Float64Array.from(parsed.input.mean);
    inStd = Float64Array.from(parsed.input.std);
    for (var i = 0; i < inStd.length; i++) {
      if (!(Math.abs(inStd[i]) > 0)) {
        throw new Error('input.std[' + i + '] is zero');
      }
    }
    layers = built;
    spec = parsed;
    return parsed;
  }

  function loadModel() {
    if (specPromise) { return specPromise; }
    var url = absUrl(MODEL_JSON);
    // Default cache semantics on purpose: 'force-cache' would keep serving a stale
    // model after a redeploy, and a 304 revalidation on a 264 KB file is cheap.
    specPromise = fetch(url).then(function (res) {
      if (!res.ok) {
        throw new Error('could not fetch ' + url + ' (HTTP ' + res.status + ')');
      }
      return res.json();
    }).then(buildLayers).catch(function (err) {
      specPromise = null;
      throw err;
    });
    return specPromise;
  }

  /* Normalise 21 landmarks the same way the training data was normalised:
   * subtract landmark 0 (wrist), divide by the wrist -> landmark 9 (middle MCP)
   * distance, keep x and y only, optionally negate x for a left hand.
   *
   * `pts` may be [{x,y},...] or [[x,y],...]. Pass opts.width / opts.height when
   * the coordinates are MediaPipe's 0..1 image-normalised values, so that the
   * aspect ratio matches the pixel-space poses the model was trained on. */
  function normalizeLandmarks(pts, opts) {
    opts = opts || {};
    if (!pts || pts.length !== N_LANDMARKS) {
      throw new Error('expected ' + N_LANDMARKS + ' landmarks, got ' + (pts ? pts.length : 'none'));
    }
    var sx = typeof opts.width === 'number' ? opts.width : 1;
    var sy = typeof opts.height === 'number' ? opts.height : 1;
    if (!(sx > 0) || !(sy > 0)) {
      throw new Error('normalizeLandmarks: width/height must be positive');
    }
    var xs = new Float64Array(N_LANDMARKS);
    var ys = new Float64Array(N_LANDMARKS);
    for (var i = 0; i < N_LANDMARKS; i++) {
      var p = pts[i];
      var px = Array.isArray(p) ? p[0] : p.x;
      var py = Array.isArray(p) ? p[1] : p.y;
      if (typeof px !== 'number' || typeof py !== 'number' || !isFinite(px) || !isFinite(py)) {
        throw new Error('landmark ' + i + ' is not a finite (x, y) pair');
      }
      xs[i] = px * sx;
      ys[i] = py * sy;
    }
    var ox = xs[WRIST];
    var oy = ys[WRIST];
    var dx = xs[MIDDLE_MCP] - ox;
    var dy = ys[MIDDLE_MCP] - oy;
    var scale = Math.sqrt(dx * dx + dy * dy);
    if (!(scale > 1e-9)) {
      throw new Error('degenerate palm scale (wrist and middle MCP coincide)');
    }
    var mirror = opts.mirror ? -1 : 1;
    var out = new Float64Array(42);
    for (var j = 0; j < N_LANDMARKS; j++) {
      out[j * 2] = mirror * (xs[j] - ox) / scale;
      out[j * 2 + 1] = (ys[j] - oy) / scale;
    }
    return out;
  }

  function forward(vec) {
    if (!layers) {
      throw new Error('model not loaded — call AmpixaFingerspell.loadModel() first');
    }
    if (!vec || vec.length !== 42) {
      throw new Error('forward() expects 42 inputs, got ' + (vec ? vec.length : 'none'));
    }
    var h = new Float64Array(42);
    for (var i = 0; i < 42; i++) {
      var v = vec[i];
      if (typeof v !== 'number' || !isFinite(v)) {
        throw new Error('input ' + i + ' is not finite');
      }
      h[i] = (v - inMean[i]) / inStd[i];
    }
    for (var l = 0; l < layers.length; l++) {
      var layer = layers[l];
      var out = new Float64Array(layer.w.length);
      for (var r = 0; r < layer.w.length; r++) {
        var row = layer.w[r];
        var acc = layer.b[r];
        for (var c = 0; c < row.length; c++) {
          acc += row[c] * h[c];
        }
        out[r] = l < layers.length - 1 ? (acc > 0 ? acc : 0) : acc;
      }
      h = out;
    }
    var max = -Infinity;
    for (var m = 0; m < h.length; m++) { if (h[m] > max) { max = h[m]; } }
    var sum = 0;
    for (var e = 0; e < h.length; e++) { h[e] = Math.exp(h[e] - max); sum += h[e]; }
    for (var n = 0; n < h.length; n++) { h[n] /= sum; }
    return h;
  }

  function topK(probs, k) {
    var idx = [];
    for (var i = 0; i < probs.length; i++) { idx.push(i); }
    idx.sort(function (a, b) { return probs[b] - probs[a]; });
    return idx.slice(0, k).map(function (i) {
      var label = spec.labels[i];
      return { index: i, id: label.id, devanagari: label.devanagari, roman: label.roman, p: probs[i] };
    });
  }

  function predict(pts, opts) {
    var probs = forward(normalizeLandmarks(pts, opts));
    return { probs: probs, top: topK(probs, 3) };
  }

  window.AmpixaFingerspell = {
    TASKS_VISION_VERSION: TASKS_VISION_VERSION,
    TASKS_VISION_ESM: TASKS_VISION_ESM,
    TASKS_VISION_WASM: TASKS_VISION_WASM,
    HAND_MODEL_URL: HAND_MODEL_URL,
    loadModel: loadModel,
    normalizeLandmarks: normalizeLandmarks,
    forward: forward,
    predict: predict,
    getSpec: function () { return spec; }
  };
})();
