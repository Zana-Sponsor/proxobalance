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
  var STEP = 24;                    // one arrow key
  var press = null;                 // the finger or mouse on the button
  var frame = 0, dragged = false;

  function place(lift) {
    btn.style.setProperty('--tg-lift', lift.toFixed(4));
    btn.classList.add('is-placed');
  }
  function keep(lift) {
    place(lift);
    try { localStorage.setItem(STORE, lift.toFixed(4)); } catch (_) {}
  }
  function top() { return btn.getBoundingClientRect().top; }
  // where it is, and its place at both ends of the edge, as the style sheet has them on this screen now
  function measure() {
    var placed = btn.classList.contains('is-placed'), lift = btn.style.getPropertyValue('--tg-lift');
    var room = { at: top() };
    place(0); room.low = top();
    place(1); room.high = top();
    btn.style.setProperty('--tg-lift', lift);
    btn.classList.toggle('is-placed', placed);
    return room;
  }
  function within(room, y) { return Math.max(room.high, Math.min(room.low, y)); }
  function share(room, y) { return (room.low - y) / (room.low - room.high); }

  function draw() {
    frame = 0;
    if (press && press.room) btn.style.transform = 'translate3d(0,' + (press.y - press.room.at) + 'px,0)';
  }
  function move(ev) {
    if (!press || ev.pointerId !== press.id) return;
    if (!press.room) {
      // a tap is never perfectly still: only a clear move up or down is a drag
      var by = ev.clientY - press.from, slack = ev.pointerType === 'mouse' ? 4 : 8;
      if (Math.abs(by) < slack) return;
      var room = measure();
      if (room.low - room.high < 1) { release(); return; }
      press.room = room; press.from += by < 0 ? -slack : slack;   // without a jump, and a fast flick loses nothing
      btn.classList.add('is-dragging');
      try { btn.setPointerCapture(press.id); } catch (_) {}
    }
    press.y = within(press.room, press.room.at + ev.clientY - press.from);
    if (!frame) frame = requestAnimationFrame(draw);
  }
  function release() {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', end);
    document.removeEventListener('pointercancel', end);
    cancelAnimationFrame(frame); frame = 0;
    press = null;
  }
  function end(ev) {
    if (!press || ev.pointerId !== press.id) return;
    var room = press.room, y = press.y;
    release();
    if (!room) return;
    btn.classList.remove('is-dragging');
    btn.style.transform = '';
    keep(share(room, y));
    // letting go of a drag is not a tap
    dragged = true;
    setTimeout(function () { dragged = false; }, 60);
  }

  btn.addEventListener('pointerdown', function (ev) {
    if (!ev.isPrimary || ev.button !== 0) return;
    if (press) end({ pointerId: press.id });   // let go where the page could not see it
    dragged = false;
    press = { id: ev.pointerId, from: ev.clientY, touch: ev.pointerType !== 'mouse', room: null, y: 0 };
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
    if (room.low - room.high >= 1) keep(share(room, within(room, room.at + by)));
  });

  var last = NaN;
  try { last = parseFloat(localStorage.getItem(STORE)); } catch (_) {}
  if (last >= 0 && last <= 1) place(last);
})();
