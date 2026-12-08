/* The Telegram support button (#tgSupport) is dragged up and down its edge, so it is never in the way.
   A tap still opens Telegram. A drag moves the button and nothing else: the page does not scroll under it and
   pull-to-refresh does not start; everywhere but on the button, the page scrolls as always.
   Its place is kept on this device as a share of the edge (0 the lowest, 1 the highest), so it fits every screen
   and both directions of the phone; where the edge ends is in support-link.css. Keyboard: the up and down arrows. */
(function () {
  'use strict';
  var btn = document.getElementById('tgSupport');
  if (!btn) return;
  var STORE = 'px_support_place_v1';
  var STEP = 24;                    // one arrow key, px
  // how it moves: drawn after the finger by a spring that never bounces, so it starts, follows and stops softly
  var FOLLOW = 20, SETTLE = 8;      // the spring's strength under the finger and coming to rest; lower is gentler
  var GLIDE = .1, FAR = 120;        // let go while moving it glides on: that much of a second at that speed, px at most
  var GIVE = 8;                     // px it yields past an end of the edge, before it comes back
  var calm = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  var press = null, dragged = false;   // the finger or mouse on the button; a drag just ended
  var at = 0, goal = 0, speed = 0;     // px from where the style sheet has it: now, on its way to; px a second
  var pull = FOLLOW, frame = 0, clock = 0;

  function place(lift) {
    btn.style.setProperty('--tg-lift', lift.toFixed(5));
    btn.classList.add('is-placed');
  }
  function top() { return btn.getBoundingClientRect().top; }
  // where it belongs, and both ends of the edge, as the style sheet has them on this screen now
  function measure() {
    var placed = btn.classList.contains('is-placed'), lift = btn.style.getPropertyValue('--tg-lift'), room = {};
    btn.style.transform = '';
    room.home = top();
    place(0); room.low = top();
    place(1); room.high = top();
    btn.style.setProperty('--tg-lift', lift);
    btn.classList.toggle('is-placed', placed);
    draw();
    return room.low - room.high < 1 ? null : room;
  }
  function within(room, y) { return Math.max(room.high, Math.min(room.low, y)); }
  // past an end it yields, less and less
  function soft(room, y) {
    var inside = within(room, y), over = y - inside;
    if (!over || calm.matches) return inside;
    return inside + (over < 0 ? -GIVE : GIVE) * (1 - Math.exp(-Math.abs(over) / GIVE));
  }

  function draw() { btn.style.transform = at ? 'translate3d(0,' + at.toFixed(2) + 'px,0)' : ''; }
  function step(now) {
    // the exact course of the spring, so it is the same on a slow phone and on a fast one
    var dt = clock ? Math.min(.05, Math.max(0, now - clock) / 1000) : 1 / 60;
    var off = at - goal, push = (speed + pull * off) * dt, fade = Math.exp(-pull * dt);
    clock = now;
    speed = (speed - pull * push) * fade;
    at = goal + (off + push) * fade;
    var still = calm.matches || (Math.abs(at - goal) < .1 && Math.abs(speed) < 3);
    if (still) { at = goal; speed = 0; }
    draw();
    frame = still ? 0 : requestAnimationFrame(step);
  }
  function go() {
    if (frame) return;
    clock = 0;
    frame = requestAnimationFrame(step);
  }
  // its new place: kept at once, and it comes to rest there
  function settle(room, y, strength) {
    y = within(room, Math.round(y));
    var lift = (room.low - y) / (room.low - room.high), way = y - room.home - at;
    place(lift);
    try { localStorage.setItem(STORE, lift.toFixed(5)); } catch (_) {}
    // as gently as it can without running past
    pull = strength || (speed * way < 0 ? FOLLOW : Math.min(FOLLOW, Math.max(SETTLE, Math.abs(speed) / Math.max(1, Math.abs(way)))));
    at = -way; goal = 0;
    draw();
    go();
  }

  function move(ev) {
    if (!press || ev.pointerId !== press.id) return;
    if (!press.room) {
      // a tap is never perfectly still: only a clear move up or down is a drag
      var by = ev.clientY - press.from, slack = ev.pointerType === 'mouse' ? 4 : 8;
      if (Math.abs(by) < slack) return;
      var room = measure();
      if (!room) { release(); return; }
      press.room = room; press.start = room.home + at;
      press.from += by < 0 ? -slack : slack;   // without a jump, and a fast flick loses nothing
      btn.classList.add('is-dragging');
      try { btn.setPointerCapture(press.id); } catch (_) {}
    }
    press.y = press.start + ev.clientY - press.from;
    press.track.push({ t: ev.timeStamp, y: ev.clientY });
    if (press.track.length > 12) press.track.shift();
    goal = soft(press.room, press.y) - press.room.home;
    pull = FOLLOW;
    go();
  }
  // how far it glides on: nothing when the finger had stopped
  function glide(track, now) {
    var recent = track.filter(function (p) { return now - p.t < 90; }), a = recent[0], b = recent[recent.length - 1];
    if (calm.matches || !a || b.t - a.t < 10) return 0;
    return Math.max(-FAR, Math.min(FAR, (b.y - a.y) / (b.t - a.t) * 1000 * GLIDE));
  }
  function release() {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', end);
    document.removeEventListener('pointercancel', end);
    press = null;
  }
  function end(ev) {
    if (!press || ev.pointerId !== press.id) return;
    var drag = press;
    release();
    if (!drag.room) return;
    btn.classList.remove('is-dragging');
    settle(drag.room, within(drag.room, drag.y) + (ev.type === 'pointerup' ? glide(drag.track, ev.timeStamp) : 0));
    // letting go of a drag is not a tap
    dragged = true;
    setTimeout(function () { dragged = false; }, 60);
  }

  btn.addEventListener('pointerdown', function (ev) {
    if (!ev.isPrimary || ev.button !== 0) return;
    if (press) end({ pointerId: press.id });   // let go where the page could not see it
    dragged = false;
    press = { id: ev.pointerId, from: ev.clientY, touch: ev.pointerType !== 'mouse', room: null, start: 0, y: 0, track: [] };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
  });
  btn.addEventListener('click', function (ev) {
    if (!dragged) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
  });
  // the browser's own dragging of links, and the menu of a long press, would take the drag away
  btn.addEventListener('dragstart', function (ev) { ev.preventDefault(); });
  btn.addEventListener('contextmenu', function (ev) { if (press && press.touch) ev.preventDefault(); });
  btn.addEventListener('touchstart', function (ev) { ev.stopPropagation(); }, { passive: true });   // pull-to-refresh listens on the page
  btn.addEventListener('keydown', function (ev) {
    var by = ev.key === 'ArrowUp' ? -STEP : ev.key === 'ArrowDown' ? STEP : 0;
    if (!by || ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey || !btn.matches(':focus-visible')) return;
    ev.preventDefault();
    var room = measure();
    if (room) settle(room, room.home + by, FOLLOW);
  });

  var last = NaN;
  try { last = parseFloat(localStorage.getItem(STORE)); } catch (_) {}
  if (last >= 0 && last <= 1) place(last);
})();
