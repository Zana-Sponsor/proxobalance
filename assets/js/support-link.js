/* The customer app's Telegram support link: the button on the edge (#tgSupport) and every other
   a[data-support-link]. A super admin sets it in the panel (table ex_support_links); this reads it when the
   app opens, when the page comes back, every minute before sign-in, and at once when it changes (banners.js).
   Until the answer arrives the last link this device saw is used, or the one written in the page. */
(function () {
  'use strict';
  var STORE = 'px_support_link_v1';
  var TELEGRAM = /^https:\/\/t\.me\/(?:[A-Za-z][A-Za-z0-9_]{3,31}|\+[A-Za-z0-9_-]{6,64}|(?:joinchat|m)\/[A-Za-z0-9_-]{4,64})(?:\?[A-Za-z0-9_=&%.~+-]{1,200})?$/;
  var EVERY = 60 * 1000, EVERY_LIVE = 5 * 60 * 1000;   // signed in, a change arrives by itself
  var current = '', readAt = 0;

  function set(url) {
    if (typeof url !== 'string' || !TELEGRAM.test(url)) return false;
    current = url;
    Array.prototype.forEach.call(document.querySelectorAll('a[data-support-link]'), function (a) {
      if (a.getAttribute('href') !== url) a.setAttribute('href', url);
    });
    return true;
  }
  function load() {
    var base = '', key = '';
    try { base = SB_URL; key = SB_KEY; } catch (_) {}
    if (!base || !window.fetch) return Promise.resolve();
    readAt = Date.now();
    return fetch(base + '/rest/v1/rpc/ex_support_contact', {
      method: 'POST',
      headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: '{}'
    }).then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (data && set(data.telegram)) { try { localStorage.setItem(STORE, current); } catch (_) {} }
      })
      .catch(function () {});
  }
  function again() {
    if (document.visibilityState !== 'visible') return;
    var live = document.body && document.body.classList.contains('has-nav');
    if (Date.now() - readAt >= (live ? EVERY_LIVE : EVERY) - 1000) load();
  }

  // a link drawn later (a paused or banned screen) is put right as it is used
  function use(ev) {
    var a = current && ev.target && ev.target.closest && ev.target.closest('a[data-support-link]');
    if (a) a.setAttribute('href', current);
  }
  document.addEventListener('pointerdown', use, true);
  document.addEventListener('click', use, true);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') load(); });
  window.addEventListener('online', load);
  setInterval(again, EVERY);

  try { set(localStorage.getItem(STORE)); } catch (_) {}
  window.pxSupportLink = { load: load, url: function () { return current; } };
  load();
})();
