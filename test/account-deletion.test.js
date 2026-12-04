import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const app = read('../assets/js/app.js');
const html = read('../index.html');

test('delete-account is its own screen with a clean route, under the profile tab', () => {
  assert.match(html, /<section class="page" id="pageDeleteAccount" data-route="delete-account">/);
  assert.match(app, /'delete-account':'pageDeleteAccount'/);
  assert.match(app, /\['balance','delete-account'[^\]]*\]\.includes\(route\)\) return 'profile'/);
  assert.match(html, /onclick="navigate\('delete-account'\)"/);
});

test('every screen has a path route: balance no longer uses a #/ hash', () => {
  assert.doesNotMatch(app, /#\/balance/);
});

test('a sidebar on a computer, a tab bar on phones: every section in the sidebar; the dashboard opens /exchange', () => {
  assert.doesNotMatch(html, /id="bottomNav"|class="pxn/);
  const side = html.slice(html.indexOf('<aside class="wbn" id="sideNav"'), html.indexOf('</aside>'));
  for (const route of ['home', 'exchange', 'transactions', 'changes', 'rules', 'profile', 'support']) {
    assert.match(side, new RegExp('class="wbn-item" href="[^"]*" data-route="' + route + '"'));
  }
  // phones: the same five places in a tab bar at the bottom
  assert.match(html, /<nav class="wbt" id="wbTabs" aria-label="بەشە سەرەکییەکان">/);
  assert.match(html, /id="dbNewOrder" onclick="navigate\('exchange'\)"/);
  assert.match(html, /<b>داواکاری نوێ<\/b>/);
});

test('the app confirms the password, asks the server, and signs out', () => {
  const body = app.slice(app.indexOf('async function submitAccountDeletion'), app.indexOf('async function checkAccountDeletion'));
  assert.ok(body.indexOf('signInWithPassword') < body.indexOf("rpc('ex_account_deletion_request'"));
  assert.match(body, /signOut\(\{scope:'local'\}\)/);
  // the deletion check runs together with the profile read (one trip), and still stops the start
  assert.match(app, /const \[profile,deletionState\]=await Promise\.all\(\[ensureExProfile\(user\),checkAccountDeletion\(\)\]\);/);
  assert.match(app, /if\(deletionState==='pending'\) return;/);
});

test('the app requests deletion through the existing authenticated database function', () => {
  assert.match(app, /rpc\('ex_account_deletion_request'/);
  assert.match(app, /rpc\('ex_account_deletion_info'/);
  assert.match(app, /rpc\('ex_account_deletion_check'/);
});
