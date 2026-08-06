/**
 * U.CASH Pay for Shopify: order pay-link app server.
 *
 * This is a NON-EMBEDDED Shopify custom app. It does one job: let a merchant
 * pick a Shopify order and mint a pay.u.cash checkout tagged shopify_{order.id}.
 * When the buyer pays and pay.u.cash settles, pay.u.cash's built-in Shopify
 * capture (functions.php) records the payment against that Shopify order via the
 * Admin REST API. So this app never touches funds, never sees the settlement
 * webhook, and never does capture. It only generates the tagged pay-link.
 *
 * Why not a native Payment App? Shopify does not expose the order id to payment
 * apps and native payment apps require Shopify Payments Partner approval (plus a
 * revenue-share agreement), so they cannot reuse this capture and are not
 * installable by merchants without that approval. The order pay-link model works
 * on any Shopify plan, today. See docs/PAYMENT-APP-FUTURE.md for the native path.
 *
 * Deploy: any Node.js 18+ host with a public HTTPS URL. Configure via env vars.
 */

const express = require('express');
const crypto = require('crypto');
const PayUCashIntegration = require('./payucash');
const shopify = require('./shopify');
const store = require('./store');

const app = express();

// --- Config ---
const PORT = parseInt(process.env.PORT || '3000', 10);
const SHOPIFY_API_KEY = process.env.SHOPIFY_API_KEY || '';
const SHOPIFY_API_SECRET = process.env.SHOPIFY_API_SECRET || '';
const PAY_UCASH_URL = process.env.PAY_UCASH_URL || 'https://pay.u.cash';
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const COOKIE_SECRET = process.env.COOKIE_SECRET || SHOPIFY_API_SECRET;
const COOKIE_NAME = 'ucashpay_shop';
const SESSION_TTL = 1000 * 60 * 60 * 24 * 7; // 7 days

if (!SHOPIFY_API_KEY || !SHOPIFY_API_SECRET) {
  console.warn('WARNING: SHOPIFY_API_KEY and SHOPIFY_API_SECRET must be set.');
}

// --- Body parsers (per-route to keep raw bytes for HMAC where needed) ---
app.use('/webhooks', express.raw({ type: '*/*' })); // raw bytes for HMAC
app.use('/api', express.json());

// --- In-memory OAuth state nonces (shop -> { state, exp }). Fine for one instance. ---
const states = new Map();
const STATE_TTL = 1000 * 60 * 10; // 10 minutes
function newState(shop) {
  const state = crypto.randomBytes(16).toString('hex');
  states.set(shop, { state, exp: Date.now() + STATE_TTL });
  return state;
}
function consumeState(shop, state) {
  const entry = states.get(shop);
  if (!entry || entry.state !== state || entry.exp < Date.now()) return false;
  states.delete(shop);
  return true;
}

// --- Signed-cookie session ---
function signSession(shop) {
  const payload = Buffer.from(JSON.stringify({ shop, exp: Date.now() + SESSION_TTL })).toString('base64url');
  const sig = crypto.createHmac('sha256', COOKIE_SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}
function readSession(cookieValue) {
  if (!cookieValue) return null;
  const dot = cookieValue.lastIndexOf('.');
  if (dot < 0) return null;
  const payload = cookieValue.slice(0, dot);
  const sig = cookieValue.slice(dot + 1);
  const expected = crypto.createHmac('sha256', COOKIE_SECRET).update(payload).digest('hex');
  if (sig.length !== expected.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch (e) {
    return null;
  }
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.exp || data.exp < Date.now()) return null;
    return data;
  } catch (e) {
    return null;
  }
}
function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach(pair => {
    const i = pair.indexOf('=');
    if (i > 0) out[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  });
  return out;
}
// Resolve the authenticated shop + installation for a request, or null.
function authed(req) {
  const cookies = parseCookies(req.headers.cookie);
  const sess = readSession(cookies[COOKIE_NAME]);
  if (!sess || !sess.shop) return null;
  const inst = store.getShop(sess.shop);
  if (!inst || !inst.accessToken) return null;
  return { shop: sess.shop, inst };
}

// --- Health ---
app.get('/health', (req, res) => res.json({ ok: true }));

// --- OAuth start ---
app.get('/auth', (req, res) => {
  const shop = String(req.query.shop || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!shop || shop.indexOf('.') < 0) return res.status(400).send('Missing or invalid shop parameter.');
  if (!SHOPIFY_API_KEY) return res.status(500).send('SHOPIFY_API_KEY not configured on the server.');
  const state = newState(shop);
  res.redirect(shopify.authorizeUrl(shop, SHOPIFY_API_KEY, APP_URL, state));
});

// --- OAuth callback ---
app.get('/auth/callback', async (req, res) => {
  const rawQuery = (req.url.split('?')[1] || '');
  if (!shopify.verifyHmac(rawQuery, SHOPIFY_API_SECRET)) {
    return res.status(401).send('Invalid HMAC signature.');
  }
  const q = req.query;
  const shop = String(q.shop || '').trim().toLowerCase();
  const code = String(q.code || '');
  const state = String(q.state || '');
  if (!shop || !code) return res.status(400).send('Missing shop or code.');
  if (!consumeState(shop, state)) return res.status(400).send('Invalid or expired state. Please retry install.');

  try {
    const { accessToken, scope } = await shopify.exchangeCodeForToken(shop, code, SHOPIFY_API_KEY, SHOPIFY_API_SECRET);
    store.upsertShop(shop, { accessToken, scope });
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=${signSession(shop)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL / 1000}`);
    return res.redirect(APP_URL + '/');
  } catch (e) {
    console.error('OAuth token exchange failed:', e.message);
    return res.status(500).send('OAuth token exchange failed: ' + e.message);
  }
});

// --- Orders (for the order list in the UI) ---
app.get('/api/orders', async (req, res) => {
  const a = authed(req);
  if (!a) return res.status(401).json({ error: 'not authenticated' });
  try {
    const orders = await shopify.listOrders(a.shop, a.inst.accessToken);
    res.json({ orders });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// --- Save the merchant's pay.u.cash Cloud token ---
app.post('/api/settings', (req, res) => {
  const a = authed(req);
  if (!a) return res.status(401).json({ error: 'not authenticated' });
  const cloudToken = String((req.body && req.body.cloudToken) || '').trim();
  store.upsertShop(a.shop, { cloudToken });
  res.json({ ok: true, configured: Boolean(cloudToken) });
});

// --- Mint a pay.u.cash checkout tagged shopify_{order.id} ---
app.post('/api/pay-link', async (req, res) => {
  const a = authed(req);
  if (!a) return res.status(401).json({ error: 'not authenticated' });
  if (!a.inst.cloudToken) return res.status(400).json({ error: 'Add your pay.u.cash Cloud token in Settings first.' });

  const orderId = String((req.body && req.body.order_id) || '').trim();
  if (!orderId || !/^\d+$/.test(orderId)) return res.status(400).json({ error: 'Invalid order id.' });

  let order;
  try {
    order = await shopify.getOrder(a.shop, a.inst.accessToken, orderId);
  } catch (e) {
    return res.status(502).json({ error: 'Could not load the order from Shopify: ' + e.message });
  }
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  const sdk = new PayUCashIntegration(a.inst.cloudToken, PAY_UCASH_URL);
  const result = await sdk.createCheckout(
    String(order.total_price),
    order.currency,
    'shopify_' + order.id,
    'Shopify ' + (order.name || ('#' + order.order_number)),
    APP_URL + '/'
  );
  if (!result.ok) return res.status(502).json({ error: result.error });

  res.json({
    ok: true,
    payment_url: result.payment_url,
    order: { id: order.id, name: order.name, total_price: order.total_price, currency: order.currency },
  });
});

// --- Shopify webhooks (app/uninstalled + GDPR compliance topics) ---
app.post('/webhooks/shopify', (req, res) => {
  const hmac = req.get('X-Shopify-Hmac-Sha256') || '';
  const raw = req.body.toString('utf8');
  if (!shopify.verifyWebhook(raw, hmac, SHOPIFY_API_SECRET)) {
    return res.status(401).send('Invalid webhook signature.');
  }
  const topic = req.get('X-Shopify-Topic') || '';
  const shop = req.get('X-Shopify-Shop-Domain') || '';
  let event = {};
  try { event = JSON.parse(raw); } catch (e) { event = {}; }

  if (topic === 'app/uninstalled') {
    if (shop) store.deleteShop(shop.toLowerCase());
    console.log('App uninstalled, purged shop:', shop || event.domain);
  } else if (topic === 'customers/redact' || topic === 'customers/data_request' || topic === 'shop/redact') {
    // This app stores no customer PII (only order refs + amounts), so acknowledge.
    console.log('Compliance webhook acknowledged:', topic);
  } else {
    console.log('Shopify webhook:', topic);
  }
  res.status(200).send('OK');
});

// --- App UI ---
app.get('/', async (req, res) => {
  const a = authed(req);
  if (!a) {
    return res.setHeader('Content-Type', 'text/html').send(installPage());
  }
  res.setHeader('Content-Type', 'text/html').send(appPage(a.shop, a.inst));
});

app.listen(PORT, () => {
  console.log(`U.CASH Pay for Shopify running on port ${PORT}`);
  console.log(`  App URL: ${APP_URL}`);
  console.log(`  Install: ${APP_URL}/auth?shop=your-store.myshopify.com`);
  console.log(`  Webhook: ${APP_URL}/webhooks/shopify  (set in Shopify admin / Partner dashboard)`);
});

// ---------- HTML pages ----------

function head(title) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>
    * { box-sizing: border-box; }
    body { font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; max-width: 880px; margin: 0 auto; padding: 28px 20px 60px; color: #1a1a1a; }
    h1 { color: #a37a29; margin: 0 0 4px; font-size: 26px; }
    h2 { color: #a37a29; margin: 28px 0 8px; font-size: 18px; }
    .muted { color: #666; }
    a { color: #a37a29; }
    code { background: #f4f1ea; padding: 2px 6px; border-radius: 4px; font-size: 13px; }
    input, button { font: inherit; }
    input[type=text], input[type=password] { padding: 8px 10px; width: 100%; border: 1px solid #ccc; border-radius: 6px; }
    button { padding: 8px 16px; background: #a37a29; color: #fff; border: 0; border-radius: 6px; cursor: pointer; }
    button.secondary { background: #efe7d6; color: #6a4f12; }
    button:disabled { opacity: .5; cursor: default; }
    .row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid #eee; font-size: 14px; }
    th { color: #888; font-weight: 600; font-size: 12px; text-transform: uppercase; }
    .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; background: #eee; }
    .link-out { margin-top: 10px; padding: 12px; background: #f4f9f4; border: 1px solid #cfe3cf; border-radius: 8px; word-break: break-all; }
    .err { color: #b00020; }
    .ok { color: #2a7d2a; }
    .note { background: #fff8e6; border: 1px solid #ecd9a8; border-radius: 8px; padding: 12px 14px; margin: 14px 0; font-size: 13px; }
  </style></head><body>`;
}

function installPage() {
  return head('U.CASH Pay for Shopify') + `
  <h1>U.CASH Pay for Shopify</h1>
  <p class="muted">Order pay-link app. Accept crypto + cards, settled direct to your wallet. Non-custodial.</p>
  <h2>Install on your store</h2>
  <p>Enter your Shopify store domain to start OAuth:</p>
  <form method="get" action="/auth" class="row">
    <input type="text" name="shop" placeholder="your-store.myshopify.com" style="max-width:340px" required>
    <button type="submit">Install</button>
  </form>
  <div class="note">After install, add your pay.u.cash Cloud token in Settings, and in pay.u.cash admin set your Shopify store URL + access token so payments auto-capture against your orders.</div>
  </body></html>`;
}

function appPage(shop, inst) {
  const configured = inst.cloudToken ? '<span class="pill ok">Cloud token set</span>' : '<span class="pill err">Cloud token missing</span>';
  return head('U.CASH Pay for Shopify') + `
  <h1>U.CASH Pay for Shopify</h1>
  <p class="muted">Store: <code>${shop}</code> &nbsp; ${configured}</p>

  <h2>Settings</h2>
  <p>Connect a pay.u.cash store so this app can mint pay-links for your orders.</p>
  <div class="note">
    <strong>How to get your Store Cloud token:</strong>
    <ol>
      <li>At <a href="https://pay.u.cash" target="_blank" rel="noopener">pay.u.cash</a>, open <strong>Account &rarr; Stores</strong> and click <strong>+ Add Store</strong> (name it after your Shopify store).</li>
      <li>In that store's row, copy the <strong>Store Cloud token</strong> (it begins <code>st_</code>).</li>
      <li>Paste it below. <strong>Use the store-level token, not your account-wide token</strong> &mdash; the account token is too broad and will not work here. (No webhook secret needed; pay.u.cash handles capture server-side.)</li>
      <li>Set your <strong>receive addresses</strong> at <strong>Settings &rarr; Addresses</strong> (a per-coin wallet, or an ENS / Unstoppable Domains / FIO name) so crypto settles to your wallet.</li>
    </ol>
  </div>
  <div class="row">
    <input type="password" id="cloudToken" placeholder="pay.u.cash Store Cloud token (st_...)" style="max-width:460px" value="">
    <button onclick="saveSettings()">Save Cloud token</button>
    <span id="settingsResult"></span>
  </div>
  <div class="note"><strong>Then enable capture:</strong> in pay.u.cash admin open <strong>E-Commerce Integrations &rarr; Shopify</strong> and set your <strong>Store URL</strong> + a Shopify <strong>Admin API access token</strong> with <code>write_orders</code> scope (create it in Shopify admin under <strong>Settings &rarr; Apps &rarr; Develop apps</strong>). When a buyer pays a link you create here, pay.u.cash records the capture against the matching Shopify order.</div>

  <h2>Orders</h2>
  <p class="muted">Click <em>Create pay link</em> to mint a pay.u.cash checkout tagged to that order. Send the link to your buyer.</p>
  <button class="secondary" onclick="loadOrders()">Reload orders</button>
  <div id="ordersStatus" class="muted" style="margin-top:8px"></div>
  <table id="orders"><thead><tr><th>Order</th><th>Date</th><th>Total</th><th>Status</th><th></th></tr></thead><tbody></tbody></table>
  <div id="linkOut"></div>

  <script>
  async function saveSettings() {
    const r = await fetch('/api/settings', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ cloudToken: document.getElementById('cloudToken').value.trim() }) });
    const d = await r.json();
    document.getElementById('settingsResult').innerHTML = d.ok ? '<span class="ok">Saved</span>' : '<span class="err">' + (d.error||'failed') + '</span>';
    if (d.ok) setTimeout(()=>location.reload(), 500);
  }
  function fmtDate(s) { try { return new Date(s).toLocaleString(); } catch(e){ return s; } }
  function copyLink(btn) {
    navigator.clipboard.writeText(btn.getAttribute('data-copy'))
      .then(() => { btn.textContent = 'Copied'; })
      .catch(() => { btn.textContent = 'Copy failed'; });
  }
  async function loadOrders() {
    const st = document.getElementById('ordersStatus'); st.textContent = 'Loading...';
    const tbody = document.querySelector('#orders tbody'); tbody.innerHTML = '';
    try {
      const r = await fetch('/api/orders'); const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'failed');
      st.textContent = d.orders.length ? (d.orders.length + ' recent orders') : 'No orders found';
      tbody.innerHTML = d.orders.map(o => '<tr><td>'+o.name+'<br><span class="muted">id '+o.id+'</span></td>'
        + '<td>'+fmtDate(o.created_at)+'</td>'
        + '<td>'+o.total_price+' '+o.currency+'</td>'
        + '<td><span class="pill">'+(o.financial_status||'')+'</span></td>'
        + '<td><button onclick="payLink('+o.id+')">Create pay link</button></td></tr>').join('');
    } catch (e) { st.innerHTML = '<span class="err">'+e.message+'</span>'; }
  }
  async function payLink(id) {
    const out = document.getElementById('linkOut'); out.innerHTML = '<div class="muted">Creating...</div>';
    const r = await fetch('/api/pay-link', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ order_id: String(id) }) });
    const d = await r.json();
    if (!r.ok || !d.ok) { out.innerHTML = '<div class="link-out err">'+(d.error||'failed')+'</div>'; return; }
    out.innerHTML = '<div class="link-out"><strong>Pay link for '+d.order.name+' ('+d.order.total_price+' '+d.order.currency+'):</strong>'
      + '<br><a href="'+d.payment_url+'" target="_blank" rel="noopener">'+d.payment_url+'</a>'
      + '<br><button class="secondary" data-copy="'+d.payment_url+'" onclick="copyLink(this)">Copy link</button></div>';
  }
  loadOrders();
  </script>
  </body></html>`;
}

module.exports = app;
