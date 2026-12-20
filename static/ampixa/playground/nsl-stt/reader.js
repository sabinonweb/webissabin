/* The screen: camera, hold-to-write, letter practice. The model and its maths are in fingerspell.js. */
(function () {
  'use strict';
  var F = window.AmpixaFingerspell;
  var $ = function (id) { return document.getElementById(id); };

  // Same hold rule as the app (lib/model/hold_detector.dart).
  var HOLD_MS = 800, MIN_P = 0.45, LOST_MS = 400;
  var VOWELS = 'A AA I II U UU RE E AI O AU AM AH'.split(' ');
  var CONSONANTS = ('KA KHA GA GHA NGA CHA CHHA JA JHA YAN TA THA DA DHA NA TAA THAA DAA DHAA NAA ' +
    'PA PHA BA BHA MA YA RA LA WA T_SHA M_SHA D_SHA HA KSHA TRA GYA').split(' ');
  var ORDER = VOWELS.concat(CONSONANTS);
  var BONES = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]];

  var video = $('video'), canvas = $('canvas'), ctx = canvas.getContext('2d');
  var labels = {}, target = 'KA', text = [];
  var landmarker = null, stream = null, running = false, raf = 0, lastFrame = -1;
  var stable = null, since = 0, armed = true, lastSeen = 0, nextTimer = 0;

  /* practice */
  function say(msg, good) { $('say').textContent = msg; $('say').className = 'say' + (good ? ' yes' : ''); }

  function choose(id) {
    clearTimeout(nextTimer);
    target = id;
    $('want').textContent = labels[id].devanagari;
    $('roman').textContent = labels[id].roman;
    $('hand').src = 'hands/' + id + '.webp';
    $('hand').alt = 'Hand shape for ' + labels[id].devanagari;
    say(running ? 'Copy this shape and hold it still.' : 'Start the camera, then copy this shape.');
    document.querySelectorAll('.letters button').forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.id === id));
    });
  }

  function next() { choose(ORDER[(ORDER.indexOf(target) + 1) % ORDER.length]); }

  function fill(list, ids) {
    ids.forEach(function (id) {
      var li = document.createElement('li'), b = document.createElement('button');
      var img = document.createElement('img'), name = document.createElement('b');
      b.type = 'button'; b.dataset.id = id;
      img.src = 'hands/' + id + '.webp'; img.alt = ''; img.width = img.height = 72; img.loading = 'lazy';
      name.className = 'dev'; name.lang = 'ne'; name.textContent = labels[id].devanagari;
      b.append(img, name);
      b.onclick = function () { choose(id); $('try').scrollIntoView(); };
      li.append(b); list.append(li);
    });
  }

  /* written text */
  function write() {
    $('text').textContent = text.join('');
    ['space', 'undo', 'clear', 'copy'].forEach(function (k) { $(k).disabled = !text.length; });
  }

  function accept(letter) {
    text.push(letter.devanagari);
    write();
    if (letter.id === target) {
      say('Correct, that is ' + letter.devanagari + '.', true);
      clearTimeout(nextTimer);
      nextTimer = setTimeout(next, 1600);
    } else {
      say('I read ' + letter.devanagari + '. Compare your fingers with the picture.');
    }
  }

  /* camera */
  function ring(part) { $('ring').style.strokeDashoffset = 100 - 100 * part; }

  function show(top) {
    $('now').textContent = top ? top[0].devanagari : '';
    for (var i = 0; i < 3; i++) {
      var li = $('guesses').children[i];
      li.children[0].textContent = top ? top[i].devanagari : '–';
      li.children[1].textContent = top ? Math.round(top[i].p * 100) + '%' : '';
    }
  }

  function draw(pts) {
    var w = canvas.width = video.videoWidth, h = canvas.height = video.videoHeight;
    if (!pts) { return; }
    ctx.lineWidth = w / 160; ctx.lineCap = 'round'; ctx.strokeStyle = '#faf5ea'; ctx.fillStyle = '#dc143c';
    BONES.forEach(function (b) {
      ctx.beginPath(); ctx.moveTo(pts[b[0]].x * w, pts[b[0]].y * h); ctx.lineTo(pts[b[1]].x * w, pts[b[1]].y * h); ctx.stroke();
    });
    pts.forEach(function (p) { ctx.beginPath(); ctx.arc(p.x * w, p.y * h, w / 120, 0, 7); ctx.fill(); });
  }

  function step() {
    if (!running) { return; }
    raf = requestAnimationFrame(step);
    if (video.readyState < 2 || video.currentTime === lastFrame) { return; }
    lastFrame = video.currentTime;
    var now = performance.now(), result;
    try { result = landmarker.detectForVideo(video, now); } catch (e) { stop(); fail(e); return; }
    var pts = result.landmarks && result.landmarks[0];
    draw(pts);
    if (!pts) {
      show(null); ring(0);
      if (now - lastSeen > LOST_MS) { stable = null; armed = true; }
      return;
    }
    lastSeen = now;
    var side = (result.handedness || result.handednesses)[0][0].categoryName, top;
    // The model learned right hands, so a left hand is flipped first.
    try {
      top = F.predict(pts, { width: video.videoWidth, height: video.videoHeight, mirror: side === 'Left' }).top;
    } catch (e) { console.warn(e); show(null); ring(0); return; } // hand seen edge-on: skip this frame
    show(top);
    var best = top[0];
    if (best.p < MIN_P) { stable = null; ring(0); return; }
    if (best.id !== stable) { stable = best.id; since = now; armed = true; }
    var held = Math.min(1, (now - since) / HOLD_MS);
    ring(held);
    if (armed && held === 1) { armed = false; accept(best); }
  }

  var ERRORS = {
    NotAllowedError: 'The camera is blocked. Allow it for this page in your browser, then start again.',
    NotFoundError: 'No camera was found on this device.',
    NotReadableError: 'Another app is using the camera. Close it, then start again.'
  };
  function fail(e, camera) {
    console.error(e);
    $('err').textContent = ERRORS[e.name] || (camera ? 'The camera could not start on this device or browser.' : 'The reader could not start. Check your internet connection, then try again.');
    $('err').hidden = false;
  }

  async function start() {
    var go = $('go');
    go.disabled = true; $('err').hidden = true;
    try {
      if (!navigator.mediaDevices) { throw new DOMException('no camera access', 'NotFoundError'); }
      go.textContent = 'Waiting for the camera…';
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } } });
      if (!landmarker) {
        go.textContent = 'Loading the hand tracker…';
        var vision = await import(F.TASKS_VISION_ESM);
        landmarker = await vision.HandLandmarker.createFromOptions(await vision.FilesetResolver.forVisionTasks(F.TASKS_VISION_WASM), {
          baseOptions: { modelAssetPath: F.HAND_MODEL_URL, delegate: 'GPU' }, runningMode: 'VIDEO', numHands: 1,
          minHandDetectionConfidence: 0.5, minHandPresenceConfidence: 0.5, minTrackingConfidence: 0.5
        });
      }
      video.srcObject = stream;
      await video.play();
      running = true; lastFrame = -1; stable = null; armed = true;
      $('intro').hidden = true; $('live').hidden = false;
      choose(target);
      $('stop').focus({ preventScroll: true });
      raf = requestAnimationFrame(step);
    } catch (e) { var camera = !stream; stop(); fail(e, camera); }
    go.disabled = false; go.textContent = 'Start camera';
  }

  function stop() {
    running = false; cancelAnimationFrame(raf); clearTimeout(nextTimer);
    if (stream) { stream.getTracks().forEach(function (t) { t.stop(); }); stream = null; }
    video.srcObject = null;
    show(null); ring(0);
    $('live').hidden = true; $('intro').hidden = false;
    if (labels[target]) { choose(target); }
  }

  $('go').onclick = start;
  $('stop').onclick = function () { stop(); $('go').focus({ preventScroll: true }); };
  $('next').onclick = next;
  $('space').onclick = function () { text.push(' '); write(); };
  $('undo').onclick = function () { text.pop(); write(); };
  $('clear').onclick = function () { text = []; write(); };
  $('copy').onclick = function () {
    navigator.clipboard.writeText(text.join('')).then(function () { $('copy').textContent = 'Copied'; },
      function () { $('copy').textContent = 'Could not copy'; })
      .then(function () { setTimeout(function () { $('copy').textContent = 'Copy'; }, 1500); });
  };
  document.addEventListener('visibilitychange', function () { if (document.hidden && running) { stop(); } });

  write();
  F.loadModel().then(function (m) {
    m.labels.forEach(function (l) { labels[l.id] = l; });
    fill($('vowels'), VOWELS); fill($('consonants'), CONSONANTS);
    choose(target);
    $('go').disabled = false;
  }).catch(fail);
})();
