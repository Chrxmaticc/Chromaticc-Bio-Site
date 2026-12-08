/* chromaticc cat — one mascot, every page.
 *
 * The same line-art cat as the wordmark, let loose on the UI. It sits, blinks,
 * follows the cursor with its eyes, and every few seconds picks a real control
 * on the page (a button, a nav item, a card) and leaps onto it.
 *
 * Pet it to make hearts. Pet it five times and it does zoomies. Leave it alone
 * for a while and it curls up. Click whatever it is standing on and it bounces.
 *
 * It never blocks anything: the wrapper ignores pointers, only the cat itself
 * takes them, and every jump is a transform on a fixed layer.
 */
(function () {
  if (window.__chromaCat) return;
  window.__chromaCat = true;

  var reduce = false;
  try {
    reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch (e) {}

  var W = 58;
  var H = 58;
  var PAD = 12;

  /* what it is allowed to stand on: real controls, not arbitrary divs */
  var PERCHES = [
    'button:not([disabled])', 'a.btn', '.btn', '.pill-btn', '.icon-btn',
    '.nav-item', '.widget-item', '.toolbar-btn', '.tab', '.pc-btn',
    '.stat-cell', '.page-card', '.badge-card', '.pc-stat', '.w-pill',
    '[role="button"]'
  ].join(',');

  var STYLE = [
    '#chromaCat{position:fixed;left:0;top:0;width:' + W + 'px;height:' + H + 'px;z-index:9998;',
    'pointer-events:none;will-change:transform;contain:layout style;',
    'transform:translate3d(-200px,-200px,0);}',
    '#chromaCat .cc-body{position:absolute;inset:0;pointer-events:auto;cursor:pointer;',
    'display:grid;place-items:end center;color:inherit;-webkit-tap-highlight-color:transparent;',
    'transform-origin:50% 100%;touch-action:manipulation;user-select:none;}',
    '#chromaCat svg{width:100%;height:100%;display:block;overflow:visible;',
    'filter:drop-shadow(0 6px 10px rgba(0,0,0,.45));}',
    '#chromaCat .cc-tail{transform-origin:40px 52px;animation:ccTail 3.4s ease-in-out infinite;}',
    '#chromaCat .cc-eye{transition:transform .12s linear;}',
    '#chromaCat .cc-ear{transform-origin:center bottom;}',
    '#chromaCat.sleeping .cc-eye{transform:scaleY(.15);}',
    '#chromaCat.sleeping .cc-tail{animation-duration:6s;}',
    '#chromaCat .cc-z{position:absolute;right:4px;top:-2px;font:700 12px/1 Poppins,system-ui,sans-serif;',
    'color:currentColor;opacity:0;pointer-events:none;}',
    '#chromaCat.sleeping .cc-z{animation:ccZ 2.8s ease-out infinite;}',
    '#chromaCat.sleeping .cc-z:nth-child(2){animation-delay:.9s;}',
    '#chromaCat.sleeping .cc-z:nth-child(3){animation-delay:1.8s;}',
    '@keyframes ccTail{0%,100%{transform:rotate(-8deg)}50%{transform:rotate(10deg)}}',
    '@keyframes ccZ{0%{opacity:0;transform:translate(0,0) scale(.7)}25%{opacity:.75}',
    '100%{opacity:0;transform:translate(10px,-22px) scale(1.1)}}',
    '#chromaCat .cc-fx{position:absolute;inset:0;pointer-events:none;overflow:visible;}',
    '#chromaCat .cc-heart{position:absolute;left:50%;bottom:60%;font-size:15px;line-height:1;',
    'color:currentColor;transform:translate(-50%,0);animation:ccHeart 1s ease-out forwards;}',
    '@keyframes ccHeart{0%{opacity:0;transform:translate(-50%,4px) scale(.6)}',
    '20%{opacity:1}100%{opacity:0;transform:translate(calc(-50% + var(--dx,0px)),-42px) scale(1.05)}}',
    '#chromaCat .cc-puff{position:absolute;left:50%;bottom:2px;width:26px;height:7px;',
    'border-radius:50%;background:currentColor;opacity:.18;transform:translateX(-50%);',
    'animation:ccPuff .45s ease-out forwards;}',
    '@keyframes ccPuff{0%{opacity:.22;transform:translateX(-50%) scale(.5)}',
    '100%{opacity:0;transform:translateX(-50%) scale(1.5)}}',
    '@media (max-width:520px){#chromaCat{width:46px;height:46px}}',
    '@media (prefers-reduced-motion: reduce){#chromaCat .cc-tail{animation:none}',
    '#chromaCat .cc-heart{animation-duration:.01s}}'
  ].join('');

  /* the brand cat, sitting: same ears, eyes and whiskers as the wordmark */
  var ART = [
    '<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.1"',
    ' stroke-linejoin="round" stroke-linecap="round" aria-hidden="true" focusable="false">',
    '<path d="M20.5 46.5c-4.4 1.6-6.6 4.4-6.6 6.4h36.2c0-2-2.2-4.8-6.6-6.4"/>',
    '<path class="cc-tail" d="M47 51c7.4 0 9.6-5.2 7.4-9.8"/>',
    '<path d="M23 34.6c0-3.2 4-5.6 9-5.6s9 2.4 9 5.6v12.4H23z"/>',
    '<g class="cc-head">',
    '<path d="M21.8 24.5 20.4 13l9 4.6"/>',
    '<path d="M42.2 24.1 43.2 12.4 34.6 17"/>',
    '<path d="M21.8 24.2c0-6.4 4.6-10.2 10.2-10.2s10.2 3.8 10.2 10.2',
    'c0 6.6-4.4 11.2-10.2 11.2s-10.2-4.6-10.2-11.2z"/>',
    '<circle class="cc-eye" cx="28" cy="24.6" r="1.85" fill="currentColor" stroke="none"/>',
    '<circle class="cc-eye" cx="36" cy="24.9" r="1.7" fill="currentColor" stroke="none"/>',
    '<path d="M30.4 29.6c.9.7 2.3.7 3.2 0"/>',
    '<path d="M17.5 25.6h-5.3M18.2 29.4l-4.6 1.1"/>',
    '<path d="M46.5 26.1h5.2M45.6 29.9l4.6 1.1"/>',
    '</g>',
    '<path d="M26.6 47v5.9M37.4 47v5.9"/>',
    '</svg>'
  ].join('');

  var root, body, fx, cat;
  var x = 0, y = 0;
  var perch = null;
  var mode = 'idle';
  var pets = 0;
  var idleTimer = null;
  var leapTimer = null;
  var alive = true;
  var lastPointer = { x: 0, y: 0 };

  function rand(a, b) { return a + Math.random() * (b - a); }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  function el(tag, cls) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    return n;
  }

  function viewport() {
    return { w: window.innerWidth, h: window.innerHeight };
  }

  function place(px, py) {
    x = px; y = py;
    root.style.transform = 'translate3d(' + Math.round(px) + 'px,' + Math.round(py) + 'px,0)';
  }

  function ground() {
    var v = viewport();
    return {
      x: v.w - W - (v.w < 640 ? 10 : 18),
      y: v.h - H - (v.w < 640 ? 8 : 14)
    };
  }

  function setMode(next, cls) {
    mode = next;
    root.classList.toggle('sleeping', cls === 'sleeping');
  }

  /* ── the hop ──
     the wrapper slides to the target; the body draws the arc and the squash.
     A straight slide with an arc reads as a jump at this size, and it is one
     compositor-only animation per move. */
  function hopTo(px, py, opts) {
    opts = opts || {};
    var from = { x: x, y: y };
    var dist = Math.hypot(px - from.x, py - from.y);
    var dur = opts.duration || clamp(260 + dist * 0.55, 300, 760);
    var arc = opts.arc != null ? opts.arc : clamp(18 + dist * 0.12, 18, 64);
    var eased = 'cubic-bezier(.34,.72,.2,1)';

    if (reduce || !root.animate) {
      place(px, py);
      land();
      return;
    }

    var token = (hopTo._token = (hopTo._token || 0) + 1);
    try {
      /* no fill:forwards — a finished animation would outrank the inline
         transform and freeze the cat where it landed */
      if (hopTo._anim) hopTo._anim.cancel();
      var anim = root.animate(
        [{ transform: 'translate3d(' + from.x + 'px,' + from.y + 'px,0)' },
         { transform: 'translate3d(' + px + 'px,' + py + 'px,0)' }],
        { duration: dur, easing: eased }
      );
      hopTo._anim = anim;
      anim.onfinish = function () { if (hopTo._anim === anim) { anim.cancel(); hopTo._anim = null; } };
      anim.oncancel = anim.onfinish;
      body.animate([
        { transform: 'translateY(0) scale(1)' , offset: 0 },
        { transform: 'translateY(-' + arc * 0.35 + 'px) scale(.94,1.08)', offset: 0.18 },
        { transform: 'translateY(-' + arc + 'px) scale(.9,1.1)', offset: 0.5 },
        { transform: 'translateY(-2px) scale(1.08,.94)', offset: 0.86 },
        { transform: 'translateY(0) scale(1)', offset: 1 }
      ], { duration: dur, easing: 'ease-in-out' });
    } catch (e) {
      place(px, py);
    }
    place(px, py);
    clearTimeout(hopTo._t);
    hopTo._t = setTimeout(function () { if (token === hopTo._token) land(); }, dur - 30);
  }

  function land() {
    if (!alive) return;
    var puff = el('span', 'cc-puff');
    fx.appendChild(puff);
    setTimeout(function () { puff.remove(); }, 500);
  }

  function visible(r) {
    var v = viewport();
    return r.width > 34 && r.height > 14 && r.top < v.h - 4 && r.bottom > 4 && r.left > -8 && r.left < v.w;
  }

  function candidates() {
    var out = [];
    var nodes = document.querySelectorAll(PERCHES);
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n.closest('#chromaCat') || n.closest('[data-no-cat]')) continue;
      var r = n.getBoundingClientRect();
      if (!visible(r)) continue;
      /* very tall panes are not perches; the top edge has to sit in the view */
      if (r.height > 220) continue;
      out.push({ el: n, rect: r });
    }
    return out;
  }

  function perchedPos(r) {
    var v = viewport();
    return {
      x: clamp(r.left + r.width / 2 - W / 2, 4, v.w - W - 4),
      y: clamp(r.top - H + 10, 4, v.h - H - 4)
    };
  }

  function leap() {
    if (!alive || mode === 'busy' || mode === 'sleep') return;
    var list = candidates();
    if (!list.length) {
      var g = ground();
      hopTo(g.x, g.y);
      perch = null;
      return;
    }
    /* prefer somewhere new and not on the far side of the screen: a cat hops to
       the nearest interesting thing, not to a random corner */
    var here = { x: x + W / 2, y: y + H / 2 };
    list.sort(function (a, b) {
      var da = Math.hypot(a.rect.left + a.rect.width / 2 - here.x, a.rect.top - here.y);
      var db = Math.hypot(b.rect.left + b.rect.width / 2 - here.x, b.rect.top - here.y);
      return da - db;
    });
    var near = list.slice(0, Math.min(6, list.length));
    var pick = near[Math.floor(Math.random() * near.length)];
    perch = pick.el;
    var p = perchedPos(pick.rect);
    hopTo(p.x, p.y);
  }

  function scheduleLeap() {
    clearTimeout(leapTimer);
    if (!alive || reduce) return;
    leapTimer = setTimeout(function () {
      if (document.hidden) { scheduleLeap(); return; }
      if (mode === 'sleep') return;
      leap();
      scheduleLeap();
    }, rand(3200, 7600));
  }

  /* ── petting ── */
  function hearts(n) {
    for (var i = 0; i < n; i++) {
      (function (i) {
        setTimeout(function () {
          var h = el('span', 'cc-heart');
          h.textContent = ['♥', '♡', '✦'][i % 3];
          h.style.setProperty('--dx', Math.round(rand(-22, 22)) + 'px');
          h.style.fontSize = Math.round(rand(11, 17)) + 'px';
          fx.appendChild(h);
          setTimeout(function () { h.remove(); }, 1100);
        }, i * 70);
      })(i);
    }
  }

  function wiggle() {
    if (!body.animate || reduce) return;
    try {
      body.animate([
        { transform: 'scale(1,1) rotate(0)' },
        { transform: 'scale(1.12,.9) rotate(-5deg)' },
        { transform: 'scale(.94,1.08) rotate(5deg)' },
        { transform: 'scale(1,1) rotate(0)' }
      ], { duration: 420, easing: 'ease-in-out' });
    } catch (e) {}
  }

  function zoomies() {
    if (!alive || mode === 'busy') return;
    var list = candidates();
    if (list.length < 2) return;
    setMode('busy');
    var hops = Math.min(4, list.length);
    var i = 0;
    (function next() {
      if (i >= hops) { setMode('idle'); scheduleLeap(); return; }
      var pick = list[Math.floor(Math.random() * list.length)];
      perch = pick.el;
      var p = perchedPos(pick.el.getBoundingClientRect());
      hopTo(p.x, p.y, { duration: 230, arc: 26 });
      i++;
      setTimeout(next, 250);
    })();
  }

  function pet() {
    pets++;
    hearts(2 + Math.floor(Math.random() * 2));
    wiggle();
    wake();
    if (pets % 5 === 0) {
      hearts(3);
      setTimeout(zoomies, 260);
    }
  }

  /* ── sleeping ── */
  function sleep() {
    if (!alive || mode === 'busy') return;
    /* an inline eye offset from the last mouse move would outrank the closed-eye
       transform, so clear it before the pose changes */
    if (eyeNodes) for (var i = 0; i < eyeNodes.length; i++) eyeNodes[i].style.transform = '';
    setMode('sleep', 'sleeping');
  }

  function wake() {
    if (mode !== 'sleep') return;
    setMode('idle');
    scheduleLeap();
  }

  var armedAt = 0;
  function armIdle(force) {
    var now = Date.now();
    if (!force && now - armedAt < 1500) return; /* a mouse move every frame is not a new idle */
    armedAt = now;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(sleep, 42000);
  }

  /* ── it rides whatever it is standing on ── */
  function follow() {
    if (perch && document.contains(perch) && mode !== 'busy') {
      var r = perch.getBoundingClientRect();
      var v = viewport();
      if (r.width && r.bottom > 0 && r.top < v.h) {
        var p = perchedPos(r);
        if (Math.abs(p.x - x) > 1 || Math.abs(p.y - y) > 1) place(p.x, p.y);
      } else {
        perch = null;
      }
    }
  }

  var raf = 0;
  function onFrame() {
    if (raf) return;
    raf = requestAnimationFrame(function () {
      raf = 0;
      follow();
    });
  }

  var eyeNodes = null;
  var eyeFrame = 0;
  function eyes(e) {
    if (eyeFrame) return;
    eyeFrame = requestAnimationFrame(function () {
      eyeFrame = 0;
      var r = root.getBoundingClientRect();
      var dx = clamp((e.clientX - (r.left + W / 2)) / 40, -1.6, 1.6);
      var dy = clamp((e.clientY - (r.top + 18)) / 40, -1.2, 1.2);
      if (!eyeNodes) eyeNodes = root.querySelectorAll('.cc-eye');
      for (var i = 0; i < eyeNodes.length; i++) {
        eyeNodes[i].style.transform = 'translate(' + dx.toFixed(2) + 'px,' + dy.toFixed(2) + 'px)';
      }
    });
  }

  function mount() {
    if (document.getElementById('chromaCat')) return;
    var style = el('style');
    style.textContent = STYLE;
    document.head.appendChild(style);

    root = el('div');
    root.id = 'chromaCat';
    root.setAttribute('aria-hidden', 'true');
    body = el('div', 'cc-body');
    body.innerHTML = ART;
    fx = el('div', 'cc-fx');
    root.appendChild(body);
    root.appendChild(fx);
    root.appendChild(el('span', 'cc-z')).textContent = 'z';
    root.appendChild(el('span', 'cc-z')).textContent = 'z';
    root.appendChild(el('span', 'cc-z')).textContent = 'z';
    document.body.appendChild(root);

    cat = body;
    eyeNodes = root.querySelectorAll('.cc-eye');

    var g = ground();
    place(g.x, g.y);
    armIdle(true);
    scheduleLeap();

    body.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      pet();
      armIdle();
    });
    body.addEventListener('dblclick', function (e) {
      e.preventDefault();
      e.stopPropagation();
      zoomies();
    });
    body.addEventListener('pointerenter', function () { body.style.cursor = 'pointer'; });

    document.addEventListener('pointermove', function (e) {
      lastPointer = e;
      eyes(e);
      wake();
      armIdle();
    }, { passive: true });

    /* clicking whatever it stands on gives it a start */
    document.addEventListener('click', function (e) {
      if (!perch || !document.contains(perch)) return;
      if (perch === e.target || perch.contains(e.target)) {
        wiggle();
        armIdle();
      }
    }, true);

    window.addEventListener('scroll', onFrame, { passive: true });
    window.addEventListener('resize', function () {
      var g2 = ground();
      if (!perch) place(Math.min(x, g2.x), Math.min(y, window.innerHeight - H - 4));
      onFrame();
    }, { passive: true });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) { clearTimeout(leapTimer); } else { scheduleLeap(); armIdle(); }
    });

    /* a page that swaps in a new UI (the dashboard does) can ask for a fresh look */
    document.addEventListener('chroma:ui', function () { perch = null; scheduleLeap(); });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
})();
