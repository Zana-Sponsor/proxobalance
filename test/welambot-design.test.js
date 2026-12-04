import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const html = read('../index.html');
const app = read('../assets/js/app.js');
const shell = read('../assets/js/wb-shell.js');
const theme = read('../assets/css/welam-theme.css');

test('Welambot\'s design is the last style sheet, with its fonts preloaded', () => {
  const sheets = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(sheets.at(-1), '/assets/css/welam-theme.css?v=7');
  for (const font of ['rabar-arabic-ckb-v2.woff2', 'rabar-latin-v2.woff2', 'rabar-arabic-ckb-500-v2.woff2', 'rabar-latin-500-v2.woff2']) {
    assert.ok(existsSync(new URL('../assets/fonts/' + font, import.meta.url)), font);
    assert.match(html, new RegExp(`<link rel="preload" href="/assets/fonts/${font.replace(/\./g, '\\.')}" as="font" type="font/woff2" crossorigin>`));
    assert.match(theme, new RegExp(`src: url\\("/assets/fonts/${font.replace(/\./g, '\\.')}"\\) format\\("woff2"\\)`));
  }
  // Regular 300–450 and Medium 451–800; the old faces carry Regular's range, so the old 321 KB TTF is never chosen
  assert.equal((theme.match(/font-weight: 300 450;/g) || []).length, 2);
  assert.equal((theme.match(/font-weight: 451 800;/g) || []).length, 2);
  assert.match(read('../assets/css/app.css'), /font-weight:300 450;/);
  assert.match(read('../assets/css/app-ui-polish.css'), /font-weight: 300 450;/);
});

test('two weights: Medium for titles, buttons, amounts and values; Regular for what is read', () => {
  assert.match(theme, /\.btn, \.bx-btn, \.tf-ghost[^{]*\{\n  font-weight: 500 !important;/);
  for (const sel of ['h1, h2, h3, h4, .section-title', '.tx-item-amount', '.tf-hero-amount', '.picker-trigger-value', '.tf-status'])
    assert.ok(theme.includes(sel), sel);
  // screen title 24/34, section title 18/28, card title 16/24
  assert.match(theme, /\.page :is\(\.section-title, \.db-sec-head h3, \.sc-list-head h3, \.tx-profit-title\) \{\n  color: var\(--c-fg\) !important; font-size: 18px !important; line-height: 28px !important;/);
  assert.match(theme, /\.page :is\(\.dbo-head h3, \.xc-step-head h3, \.xc-summary-head h3[^{]*\{\n  color: var\(--c-fg\) !important; font-size: 16px !important; line-height: 24px !important;/);
});

test('every screen but Home has a back button that steps back through history, or to its parent', () => {
  for (const [id, parent] of [['pageHome', 'home'], ['pageTx', 'home'], ['pageChanges', 'home'], ['pageRules', 'home'], ['pageProfile', 'home'],
    ['pageSupport', 'home'], ['pageBalance', 'profile'], ['pageDeleteAccount', 'profile'], ['pageAccountName', 'profile'],
    ['pageChangePhone', 'profile'], ['pageChangeEmail', 'profile'], ['pageChangePassword', 'profile']]) {
    const start = html.indexOf(`id="${id}"`);
    const section = html.slice(start, html.indexOf('</section>', start));
    assert.match(section, new RegExp(`<div class="pfx-bar">\\s*<button type="button" class="pfx-bar-btn" onclick="pxBack\\('${parent}'\\)" aria-label="گەڕانەوە">`), id);
  }
  assert.match(shell, /window\.pxBack = function \(parent\) \{\n    var st = history\.state;\n    if \(st && st\.px && !st\.pxOverlay\) \{ history\.back\(\); return; \}/);
  assert.match(app, /else history\.pushState\(\{route:route, px:1\}, '', urlFor\(route\)\);/);
  assert.doesNotMatch(theme, /> \.pfx-bar \.pfx-bar-btn \{ display: none !important; \}/);
});

test('Proxo\'s own icons: one set, no Lucide, Material or Flaticon drawings left in the customer app', () => {
  const icons = read('../assets/js/px-icons.js');
  assert.match(html, /<script src="\/assets\/js\/px-icons\.js\?v=2"><\/script>/);
  assert.ok(!existsSync(new URL('../assets/js/index-svg-icons.js', import.meta.url)));
  for (const name of ['home', 'receipt', 'chart', 'shieldCheck', 'user', 'headset', 'wallet', 'bell', 'swapHorizontal', 'menu', 'close'])
    assert.match(icons, new RegExp(`"${name}":"<`), name);
  // signatures of the old sets: Lucide's home and receipt, Material's 960 grid, Flaticon's renderer
  for (const src of [html, app, shell])
    assert.doesNotMatch(src, /M3 10a2 2 0 0 1 \.709-1\.528|M4 2v20l2-1 2 1|0 -960 960 960|pb-svg-icon/);
  // outline only: nothing in the set is filled, and every part of an icon is a line
  assert.doesNotMatch(icons + html, /class=\\?"pxd\\?"/);
  assert.match(theme, /svg\.px-ico \{\n  fill: none !important; stroke: currentColor !important; stroke-width: 1\.6 !important;/);
  assert.match(theme, /svg\.px-ico > \* \{ fill: none !important; stroke: inherit !important; stroke-width: inherit !important; \}/);
  // the tab bar: five equal outline tabs
  assert.doesNotMatch(theme, /\.wbt-new \.wbt-ico \{/);
});

test('Welambot\'s tokens: colours, corners, shadows and motion', () => {
  for (const token of ['--c-canvas: #f5f8fc', '--c-accent: #005aee', '--c-icon: #3a8dff', '--c-line: #e3e8ef', '--c-fg: #101828',
    '--r-control: 12px', '--r-card: 16px', '--r-panel: 24px', '--ease-soft: cubic-bezier(0.2, 0.8, 0.2, 1)']) {
    assert.ok(theme.includes(token), token);
  }
  assert.match(theme, /@keyframes wb-screen-in \{ from \{ opacity: 0; transform: translateY\(4px\); \}/);
  assert.match(theme, /\.page\.active\.wb-screen-in \{ animation: wb-screen-in 160ms var\(--ease-soft\) both !important; \}/);
  // one weight: hierarchy from size and colour
  assert.match(theme, /font-weight: 400 !important;\s*font-synthesis: none !important;/);
});

test('a sidebar on a computer, a tab bar on phones: the same five places, order, icons and marks', () => {
  assert.doesNotMatch(html, /id="bottomNav"|class="pxn|pxh-nav|id="wbMenuBtn"/);
  assert.match(html, /<aside class="wbn" id="sideNav" aria-labelledby="wbnTitle">/);
  assert.match(html, /id="notifBellBtn" onclick="toggleNotifPanel\(\)"/);
  const five = ['home', 'transactions', 'exchange', 'changes', 'profile'];
  const side = html.slice(html.indexOf('<nav class="wbn-nav"'), html.indexOf('</ul></nav>'));
  const tabs = html.slice(html.indexOf('<nav class="wbt" id="wbTabs"'), html.indexOf('</nav>', html.indexOf('id="wbTabs"')));
  assert.deepEqual([...side.matchAll(/data-route="([a-z]+)"/g)].map(m => m[1]), five);
  assert.deepEqual([...tabs.matchAll(/data-route="([a-z]+)"/g)].map(m => m[1]), five);
  // each place has the same drawing in both
  for (const route of five) {
    const a = side.slice(side.indexOf(`data-route="${route}"`)); const b = tabs.slice(tabs.indexOf(`data-route="${route}"`));
    assert.equal(a.match(/<svg[^>]*>(.*?)<\/svg>/)[1], b.match(/<svg[^>]*>(.*?)<\/svg>/)[1], route);
  }
  // rules, support and Telegram: below the five in the sidebar, in Profile on a phone
  const more = html.slice(html.indexOf('<div class="wbn-more">'));
  for (const route of ['rules', 'support']) assert.match(more, new RegExp(`data-route="${route}"`));
  assert.match(html, /<button type="button" class="pfx-item" onclick="navigate\('rules'\)">/);
  assert.match(html, /<a class="pfx-item" id="pfAdminRow" href="exchange-admin\.html" style="display:none">/);
  // the sidebar from 1024px; below it the tab bar (64px + the safe area) and the screens end above it
  assert.match(theme, /@media \(min-width: 1024px\) \{\n\s*@?[^\n]*#mainApp\.app-wrapper \{ padding-inline-start: 280px !important; \}/);
  assert.match(theme, /#mainApp #wbTabs\.wbt \{\n    position: fixed !important; inset-inline: 0 !important; bottom: 0 !important;/);
  assert.match(theme, /height: calc\(64px \+ env\(safe-area-inset-bottom, 0px\)\) !important;/);
  assert.match(theme, /#mainApp #wbTabs \.wbt-item\.on \.wbt-ico \{ background: var\(--c-tint\) !important; color: var\(--c-accent\) !important; \}/);
  // both mark the screen's own place; a sub-screen marks its parent; rules and support mark Profile on the tab bar
  assert.match(app, /function sideRouteOf\(route\)\{\n  if\(route==='summary'\) return 'transactions';/);
  assert.match(app, /mark\('#sideNav \.wbn-item\[data-route\]', side\);\n  mark\('#wbTabs \.wbt-item\[data-route\]', tab\);/);
  // the waiting orders are counted in the sidebar and on the Transactions tab
  assert.match(app, /const count=document\.getElementById\('wbnTxCount'\), tab=document\.getElementById\('wbtTxCount'\);/);
  // a tab opens its screen in the app; the tab you are on goes back to the top
  assert.match(shell, /\['wbTabs', 'siteHeader'\]\.forEach/);
});

test('back closes an open panel first, as in Welambot; a screen opened from a panel takes its entry', () => {
  assert.match(app, /window\.addEventListener\('popstate', function\(\)\{\n  if\(window\.pxOverlay && pxOverlay\.onPop\(\)\) return;/);
  assert.match(app, /if\(window\.pxOverlay && pxOverlay\.takeEntry\(\)\) history\.replaceState\(\{route:route, px:1\}, '', urlFor\(route\)\);/);
  for (const name of ['openSheet', 'closeSheet', 'openNotifPanel', 'closeNotifPanel', 'showResultModal', 'closeResultModal']) {
    assert.match(shell, new RegExp(`wrap\\('${name}'`), name);
  }
  // a new screen opens at its top at once; back returns to where it was left
  assert.match(app, /window\.scrollTo\(\{ top:0, left:0, behavior:'instant' \}\);/);
  assert.match(app, /const _scrollMemory=new Map\(\);/);
  assert.doesNotMatch(app, /behavior: route==='summary' \? 'auto' : 'smooth'/);
});

test('deleting or cancelling asks with Welambot\'s confirm panel, not the browser\'s', () => {
  assert.match(shell, /window\.wbConfirm = function \(opts\)/);
  assert.match(theme, /\.wbx-yes \{ flex: 1 1 auto; border: 0; background: var\(--c-danger\);/);
  const features = read('../assets/js/exchange-customer-features.js');
  const balance = read('../assets/js/exchange-balance.js');
  assert.match(features, /await wbConfirm\(\{title:'سڕینەوەی وەرگر'/);
  assert.match(balance, /await wbConfirm\(\{title:'هەڵوەشاندنەوەی داواکاری'/);
  assert.match(app, /wbConfirm\(\{ title:'داواکارییەکە هەڵدەوەشێنیتەوە؟'/);
});

test('New order (v4): three numbered cards — the converter, the recipient, paying — in a 600px column', () => {
  const page = html.slice(html.indexOf('<section class="page" id="pageHome"'), html.indexOf('<section class="page" id="pageTx"'));
  // the three cards, numbered, in this order
  const heads = [...page.matchAll(/<span class="nx-num" aria-hidden="true">(\d)<\/span><h3 id="[^"]+">([^<]+)<\/h3>/g)].map(m => m[1] + ' ' + m[2]);
  assert.deepEqual(heads, ['1 بڕ و ڕێگا', '2 وەرگر', '3 پارەدان']);
  // ① the converter: send side (wallet + figure), the fee lines with ⇅ in the middle, the receive side with the result
  const order = ['id="grpSend"', 'id="from"', 'id="amt"', 'class="nx-mid"', 'id="xcBreakdown"', 'class="xc-swap-btn nx-swap"', 'id="nxRecvSide"', 'id="receiveVia"', 'id="xcSumResult"',
    'id="grpRecv"', 'id="userPhone"', 'id="nxPay"', 'id="myNum"', 'id="grpProof"', 'id="submitBtn"'];
  const at = order.map(t => page.indexOf(t));
  assert.ok(at.every(i => i > 0), order.filter((t, i) => at[i] < 0).join());
  assert.deepEqual(at, [...at].sort((x, y) => x - y));
  // the figure you send and what the recipient gets: the same 28/36 Medium, the result in blue
  assert.match(theme, /#exchangeCard #amt \{\n[^}]*font-size: 28px !important; line-height: 36px !important; font-weight: 500 !important;/);
  assert.match(theme, /#exchangeCard #xcSumResult :is\(\.v, \.total-value, #payoutDisplay\) \{\n\s*color: var\(--c-accent-text\) !important; font-size: 28px !important; line-height: 36px !important;/);
  // the connector: a line down the start with a dot for each fee line
  assert.match(theme, /#exchangeCard \.nx-mid::before \{\n\s*content: ""; position: absolute; inset-block: 0; inset-inline-start: 30px; width: 2px; background: var\(--c-line\);/);
  assert.match(theme, /#exchangeCard #xcBreakdown \.xc-sum-row::before \{/);
  // a field the app switches off stays off; the column is 600px at most
  assert.match(theme, /#exchangeCard \.nx-card > \.xc-panel\[style\*="none"\] \{ display: none !important; \}/);
  assert.match(theme, /#exchangeCard\.nx \{\n[^}]*max-width: 600px !important;/);
});

test('«پوختەی نرخ»: on the order its lines run down the converter (14/22, values Medium), the result on the receive side; the confirmation and the receipt keep a total line', () => {
  assert.match(theme, /#exchangeCard #xcBreakdown \.xc-sum-row \.lbl \{[^}]*font-size: 14px !important; line-height: 22px !important; \}/);
  assert.match(theme, /#exchangeCard #xcBreakdown \.xc-sum-row \.v \{ color: var\(--c-fg\) !important; font-size: 14px !important; line-height: 22px !important; font-weight: 500 !important;/);
  assert.match(theme, /#exchangeCard #xcSumResult\.has-payout > #bdExpectedRow \{ display: none !important; \}/);
  assert.match(theme, /#confirmSheet \.cf-rows \.confirm-row\.is-result \.confirm-row-value \{ color: var\(--c-accent-text\) !important; font-size: 18px !important; line-height: 28px !important; \}/);
  assert.match(theme, /#pageSummary \.tf-price-total \.tf-price-v \{ color: var\(--c-accent-text\) !important; font-size: 16px !important; line-height: 24px !important; \}/);
  // one spacing rhythm
  assert.match(theme, /:root \{ --sp-card: 16px; --sp-gap: 12px; --sp-section: 24px; \}/);
});

test('a transaction reads like a bank receipt: the amount on the page, the price and the facts in one list, two actions side by side', () => {
  assert.match(theme, /#pageSummary \.tf-flow > \.tf-hero \{\n[^}]*border: 0 !important;[^}]*background: none !important; box-shadow: none !important;/);
  assert.match(theme, /#pageSummary \.tf-hero-amount \{ margin: 2px 0 8px !important; color: var\(--c-fg\) !important; font-size: 24px !important; line-height: 34px !important; \}/);
  assert.match(theme, /#pageSummary \.tf-price \+ \.tf-sec:not\(\.tf-fb\):not\(\.tf-media\) \{ margin-top: calc\(var\(--sp-gap\) \* -1\) !important; border-top: 0 !important;/);
  assert.match(theme, /#pageSummary \.tf-actions \{ display: grid !important; grid-template-columns: 1fr 1fr !important;/);
  assert.match(theme, /#pageSummary \.tf-actions \.tf-ghost\.is-danger \{ grid-column: 1 \/ -1 !important;/);
});

test('speed: every start request leaves at once, the orders and ratings in one trip, the last list shown at once', () => {
  const start = app.slice(app.indexOf('async function startApp(user){'), app.indexOf('async function logout(){'));
  assert.ok(start.indexOf('loadHistory()') < start.indexOf('ensureExProfile(user)'), 'data before the profile wait');
  assert.match(start, /const \[profile,deletionState\]=await Promise\.all\(\[ensureExProfile\(user\),checkAccountDeletion\(\)\]\);/);
  assert.match(start, /pxShowCachedOrders\(\);/);
  assert.match(app, /const \[orders,feedback\]=await Promise\.all\(\[/);
  assert.match(app, /pxCacheWrite\('orders',rows\);/);
  // signing out removes the saved list
  assert.match(app, /async function logout\(\)\{\n  pxCacheClear\(\);/);
  assert.match(app, /if\(_event==='SIGNED_OUT'\)\{\n\s*pxCacheClear\(\);/);
  // the page draws without waiting for the database script; the connection opens early; no unused PDF libraries
  assert.match(html, /<script defer src="https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js@2"><\/script>/);
  assert.match(html, /<link rel="preconnect" href="https:\/\/pycxuugoblkslvwebxuu\.supabase\.co" crossorigin>/);
  assert.doesNotMatch(html, /<script[^>]*src="[^"]*(?:html2canvas|jspdf)/);
});

test('scrolling: smooth inside a screen, under the app bar, and never waiting for the pull-to-refresh script mid-page', () => {
  assert.match(theme, /html:has\(#mainApp\) \{ scroll-behavior: smooth; scroll-padding-top: calc\(72px \+ env\(safe-area-inset-top, 0px\)\);/);
  assert.match(theme, /\.tx-item \{ content-visibility: auto; contain-intrinsic-size: auto 148px; \}/);
  const ui = read('../assets/js/proxo-ui-v2.js');
  // the blocking move listener exists only while a pull can start
  assert.doesNotMatch(ui, /document\.addEventListener\('touchmove', function/);
  assert.match(ui, /document\.addEventListener\('touchmove', onMove, \{ passive: false \}\);\n\s*\}, \{ passive: true \}\);/);
  assert.match(ui, /function release\(\)\{\n\s*document\.removeEventListener\('touchmove', onMove, \{ passive: false \}\);/);
  // a form that cannot be sent brings its first error into view
  assert.match(app, /scrollIntoView\(\{ behavior:calm\?'auto':'smooth', block:'center' \}\)/);
});
