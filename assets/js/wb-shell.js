/* Proxo app shell, drawn and behaving as Welambot's (assets/css/welam-theme.css):
   • the sidebar: always open on a computer (1024px and wider), a drawer from the start
     edge on phones, opened by the menu button in the app bar;
   • panels in the history: the menu, the notifications, sheets, windows and the confirm
     dialog each take a history entry, so the phone's back button closes an open panel
     before it leaves the screen (as in a native app);
   • wbConfirm(): asks before anything that cannot be undone in one tap (deleting,
     cancelling), with the destructive action and «Cancel».
   Loaded after app.js; it wraps app.js's own open/close functions. */
(function () {
  'use strict';

  var DESKTOP = window.matchMedia('(min-width: 1024px)');
  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  /* ── panels in the history ─────────────────────────────────────────────── */
  var stack = [];            // open panels, the last opened on top: {id, close}
  var expectPop = 0;         // history.back() calls of our own still to arrive
  var backTimer = 0;         // a back scheduled after a panel closed itself

  function onOverlayEntry() {
    var st = history.state;
    return !!(st && st.pxOverlay);
  }
  function cancelScheduledBack() {
    if (backTimer) { clearTimeout(backTimer); backTimer = 0; }
  }
  function open(id, close) {
    for (var i = 0; i < stack.length; i++) if (stack[i].id === id) return;
    stack.push({ id: id, close: close });
    cancelScheduledBack();
    try {
      // One panel at a time in the history: a panel opened over (or just after) another takes its entry.
      var state = { route: (history.state && history.state.route) || undefined, pxOverlay: id };
      if (onOverlayEntry()) history.replaceState(state, '');
      else history.pushState(state, '');
    } catch (_) {}
  }
  function closed(id) {
    var at = -1;
    for (var i = 0; i < stack.length; i++) if (stack[i].id === id) at = i;
    if (at < 0) return;
    stack.splice(at, 1);
    if (stack.length || !onOverlayEntry()) return;
    // Wait a moment: if a screen opens straight after, it takes this entry instead (takeEntry).
    cancelScheduledBack();
    backTimer = setTimeout(function () {
      backTimer = 0;
      if (stack.length || !onOverlayEntry()) return;
      expectPop++;
      history.back();
    }, 0);
  }
  /* app.js asks this on every popstate; true means the event was a panel's. */
  function onPop() {
    if (expectPop > 0) { expectPop--; return true; }
    if (!stack.length) return false;
    var top = stack.pop();
    try { top.close(); } catch (_) {}
    if (stack.length) {       // another panel is still open: it keeps an entry of its own
      try { history.pushState({ route: history.state && history.state.route, pxOverlay: stack[stack.length - 1].id }, ''); } catch (_) {}
    }
    return true;
  }
  /* navigate() asks before it adds a screen: a panel's entry on top becomes the screen's. */
  function takeEntry() {
    if (!onOverlayEntry()) return false;
    cancelScheduledBack();
    while (stack.length) {
      var p = stack.pop();
      try { p.close(); } catch (_) {}
    }
    return true;
  }
  window.pxOverlay = { open: open, closed: closed, onPop: onPop, takeEntry: takeEntry };

  /* ── a screen's back button ─────────────────────────────────────────────────
     Steps back to the screen the customer came from (an entry navigate() added, px:1). A screen
     opened straight from a link or a reload has no such entry: it gives way to its parent (Home,
     or Profile for the account screens) in place, so the phone's back button then leaves the app
     instead of bouncing between the two. */
  window.pxBack = function (parent) {
    var st = history.state;
    if (st && st.px && !st.pxOverlay) { history.back(); return; }
    var to = parent || 'home';
    if (typeof window.navigate !== 'function') return;
    window.navigate(to, false);
    try { history.replaceState({ route: to }, '', typeof window.urlFor === 'function' ? window.urlFor(to) : '/'); } catch (_) {}
  };

  /* ── app.js's panels join the history ──────────────────────────────────── */
  function wrap(name, after) {
    var original = window[name];
    if (typeof original !== 'function') return;
    window[name] = function () {
      var result = original.apply(this, arguments);
      after.apply(this, arguments);
      return result;
    };
  }
  wrap('openSheet', function (overlay) {
    if (!overlay) return;
    var id = 'sheet:' + (overlay.id || 'sheet');
    open(id, function () { window.closeSheet(overlay); });
  });
  wrap('closeSheet', function (overlay) {
    if (overlay) closed('sheet:' + (overlay.id || 'sheet'));
  });
  wrap('openNotifPanel', function () {
    var p = document.getElementById('notifPanel');
    if (p && p.classList.contains('open')) open('notifications', function () { window.closeNotifPanel(); });
  });
  wrap('closeNotifPanel', function () { closed('notifications'); });
  wrap('showResultModal', function () {
    open('result', function () { window.closeResultModal(); });
  });
  wrap('closeResultModal', function () { closed('result'); });

  /* ── the sidebar / drawer ──────────────────────────────────────────────── */
  var root = document.documentElement;
  var nav = document.getElementById('sideNav');
  var scrim = document.getElementById('wbnScrim');
  var menuBtn = document.getElementById('wbMenuBtn');
  var closeBtn = document.getElementById('wbnClose');
  var app = document.getElementById('mainApp');
  var drawerOpen = false;
  var lastFocus = null;

  function behind() {
    if (!app) return [];
    return Array.prototype.filter.call(app.children, function (el) { return el !== nav && el !== scrim; });
  }
  function setDrawer(openIt) {
    if (!nav || drawerOpen === openIt) return;
    drawerOpen = openIt;
    root.classList.toggle('wbn-open', openIt);
    if (menuBtn) menuBtn.setAttribute('aria-expanded', openIt ? 'true' : 'false');
    behind().forEach(function (el) { if (openIt) el.setAttribute('inert', ''); else el.removeAttribute('inert'); });
    if (openIt) {
      nav.removeAttribute('inert');
      lastFocus = document.activeElement;
      var first = nav.querySelector('.wbn-item.on') || nav.querySelector('a[href],button');
      requestAnimationFrame(function () { if (first) first.focus({ preventScroll: true }); });
    } else {
      if (!DESKTOP.matches) nav.setAttribute('inert', '');
      var current = document.activeElement;
      if (lastFocus && lastFocus.isConnected && (!current || current === document.body || nav.contains(current))) {
        lastFocus.focus({ preventScroll: true });
      }
      lastFocus = null;
    }
  }
  function openMenu() {
    if (DESKTOP.matches) return;
    setDrawer(true);
    open('menu', function () { setDrawer(false); });
  }
  function closeMenu() {
    if (!drawerOpen) return;
    setDrawer(false);
    closed('menu');
  }
  window.wbOpenMenu = openMenu;
  window.wbCloseMenu = closeMenu;

  // Links in the sidebar move inside the app; the phone drawer closes as the screen opens.
  function go(route) {
    if (drawerOpen) closeMenu();
    if (typeof navigate === 'function') navigate(route);
  }
  window.wbGo = go;

  function syncHrefs() {
    if (typeof urlFor !== 'function') return;
    document.querySelectorAll('#sideNav a[data-route], #wbTabs a[data-route], #siteHeader a[data-route]').forEach(function (a) {
      try { a.setAttribute('href', urlFor(a.dataset.route)); } catch (_) {}
    });
  }

  /* ── the tab bar (phones and tablets) and the mark in the app bar ─────────────
     The sidebar's five places, at the bottom. A tab opens its screen inside the app;
     the tab you are on takes you back to its top. */
  function onPlaceClick(e) {
    var a = e.target.closest && e.target.closest('a[data-route]');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
    e.preventDefault();
    if (typeof _route !== 'undefined' && _route === a.dataset.route) {
      window.scrollTo({ top: 0, left: 0, behavior: reduceMotion.matches ? 'instant' : 'smooth' });
      return;
    }
    go(a.dataset.route);
  }
  ['wbTabs', 'siteHeader'].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.addEventListener('click', onPlaceClick);
  });

  syncHrefs();
  if (nav) {
    if (!DESKTOP.matches) nav.setAttribute('inert', '');
    nav.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('a[href]');
      if (!a || !nav.contains(a)) return;
      if (a.dataset.route) {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;   // a new tab keeps the browser's way
        e.preventDefault();
        go(a.dataset.route);
      } else if (drawerOpen) {
        // an outside link (Telegram, the admin panel) opens; the drawer closes behind it
        setTimeout(closeMenu, 0);
      }
    });
    nav.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && drawerOpen) { e.preventDefault(); closeMenu(); }
      if (e.key !== 'Tab' || !drawerOpen) return;
      var items = Array.prototype.filter.call(nav.querySelectorAll('a[href],button:not([disabled])'), function (el) { return el.getClientRects().length; });
      if (!items.length) return;
      var first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
  }
  if (menuBtn) menuBtn.addEventListener('click', openMenu);
  if (closeBtn) closeBtn.addEventListener('click', closeMenu);
  if (scrim) scrim.addEventListener('click', closeMenu);

  // Wide enough for the sidebar: the drawer has no place any more.
  function onWidth() {
    if (DESKTOP.matches) {
      if (drawerOpen) {
        // its history entry goes with it
        setDrawer(false);
        closed('menu');
      }
      if (nav) nav.removeAttribute('inert');
    } else if (nav && !drawerOpen) {
      nav.setAttribute('inert', '');
    }
  }
  if (DESKTOP.addEventListener) DESKTOP.addEventListener('change', onWidth); else if (DESKTOP.addListener) DESKTOP.addListener(onWidth);

  /* ── the app bar: a line under it once the page has scrolled ─────────────── */
  var bar = document.getElementById('siteHeader'), frame = 0;
  function readScroll() { frame = 0; if (bar) bar.classList.toggle('scrolled', window.scrollY > 4); }
  window.addEventListener('scroll', function () { if (!frame) frame = requestAnimationFrame(readScroll); }, { passive: true });

  /* ── the screen-in: each screen fades up 4px in 160ms when it opens ──────── */
  if (typeof window.navigate === 'function') {
    var originalNavigate = window.navigate;
    window.navigate = function (route) {
      var before = typeof _route !== 'undefined' ? _route : null;
      var result = originalNavigate.apply(this, arguments);
      if (before !== route && !reduceMotion.matches) {
        var page = document.querySelector('#mainApp .page.active');
        if (page) {
          page.classList.remove('wb-screen-in');
          void page.offsetWidth;
          page.classList.add('wb-screen-in');
        }
      }
      return result;
    };
  }

  /* ── wbConfirm: Welambot's confirm panel (a sheet on phones, a dialog from 640px) ── */
  var confirmEl = null, confirmResolve = null, confirmFocus = null;
  function buildConfirm() {
    if (confirmEl) return confirmEl;
    confirmEl = document.createElement('div');
    confirmEl.className = 'wbx';
    confirmEl.id = 'wbConfirm';
    confirmEl.hidden = true;
    confirmEl.innerHTML =
      '<div class="wbx-scrim" data-wbx-close></div>' +
      '<section class="wbx-panel" role="dialog" aria-modal="true" aria-labelledby="wbxTitle" aria-describedby="wbxBody" tabindex="-1">' +
        '<span class="wbx-grab" aria-hidden="true"></span>' +
        '<div class="wbx-head"><h2 id="wbxTitle"></h2>' +
          '<button type="button" class="wbx-x" data-wbx-close aria-label="داخستن"><svg class="pxi px-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg></button></div>' +
        '<p class="wbx-body" id="wbxBody"></p>' +
        '<div class="wbx-actions"><button type="button" class="wbx-yes" id="wbxYes"></button><button type="button" class="wbx-no" id="wbxNo" data-wbx-close></button></div>' +
      '</section>';
    document.body.appendChild(confirmEl);
    confirmEl.addEventListener('click', function (e) {
      if (e.target.closest('[data-wbx-close]')) finish(false);
    });
    confirmEl.querySelector('#wbxYes').addEventListener('click', function () { finish(true); });
    confirmEl.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      if (e.key !== 'Tab') return;
      var items = confirmEl.querySelectorAll('button');
      var first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    return confirmEl;
  }
  function hideConfirm() {
    if (!confirmEl || confirmEl.hidden) return;
    confirmEl.classList.remove('is-open');
    root.classList.remove('wbx-lock');
    var el = confirmEl;
    setTimeout(function () { if (!el.classList.contains('is-open')) el.hidden = true; }, 240);
    if (confirmFocus && confirmFocus.isConnected) confirmFocus.focus({ preventScroll: true });
    confirmFocus = null;
  }
  function finish(answer) {
    if (!confirmResolve) return;
    var resolve = confirmResolve;
    confirmResolve = null;
    hideConfirm();
    closed('confirm');
    resolve(answer);
  }
  window.wbConfirm = function (opts) {
    opts = opts || {};
    var el = buildConfirm();
    if (confirmResolve) finish(false);
    el.querySelector('#wbxTitle').textContent = opts.title || '';
    el.querySelector('#wbxBody').textContent = opts.body || '';
    var yes = el.querySelector('#wbxYes');
    yes.textContent = opts.action || 'بەڵێ';
    yes.className = 'wbx-yes' + (opts.tone === 'primary' ? ' is-primary' : '');
    el.querySelector('#wbxNo').textContent = opts.keep || 'پاشگەزبوونەوە';
    confirmFocus = document.activeElement;
    el.hidden = false;
    root.classList.add('wbx-lock');
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { el.classList.add('is-open'); el.querySelector('#wbxNo').focus({ preventScroll: true }); });
    });
    return new Promise(function (resolve) {
      confirmResolve = resolve;
      open('confirm', function () {
        if (!confirmResolve) return;
        var r = confirmResolve;
        confirmResolve = null;
        hideConfirm();
        r(false);
      });
    });
  };
})();
