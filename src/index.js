/**
 * U.CASH Pay Shopify App Server.
 *
 * This is the hosted app server that bridges Shopify's Payment Apps API with pay.u.cash.
 * It handles:
 *   1. Payment session requests (Shopify checkout -> create pay.u.cash checkout -> redirect)
 *   2. pay.u.cash settlement webhooks (verify -> resolve the Shopify payment session)
 *   3. App installation (OAuth) + admin embed
 *
 * Deploy: any Node.js 18+ host with a public HTTPS URL (Heroku, Railway, Fly.io, a VPS, etc.).
 * Configure via environment variables (see the README).
 */

const express = require('express');
const crypto = require('crypto');
const PayUCashIntegration = require('./payucash');

const app = express();
app.use(express.raw({ type: 'application/json' })); // raw body for HMAC verification

// --- Config (environment variables) ---
const PORT = process.env.PORT || 3000;
const SHOPIFY_API_KEY = process.env.SHOPIFY_API_KEY || '';
const SHOPIFY_API_SECRET = process.env.SHOPIFY_API_SECRET || '';
const PAY_UCASH_URL = process.env.PAY_UCASH_URL || 'https://pay.u.cash';
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;

// --- In-memory store (replace with a DB for production) ---
// Maps: paymentSessionId -> { shop, checkoutUrl, transactionId, status }
const sessions = new Map();
// Maps: shop -> { accessToken, cloudToken, webhookSecret }
const shopInstallations = new Map();

// --- Health check ---
app.get('/health', (req, res) => res.json({ ok: true }));

// --- Shopify OAuth: install on a store ---
app.get('/auth', (req, res) => {
  const { shop } = req.query;
  if (!shop) return res.status(400).send('Missing shop parameter');
  const redirectUri = encodeURIComponent(`${APP_URL}/auth/callback`);
  const scopes = encodeURIComponent('write_payment_sessions,write_orders,read_orders');
  const authUrl = `https://${shop}/admin/oauth/authorize?client_id=${SHOPIFY_API_KEY}&scope=${scopes}&redirect_uri=${redirectUri}`;
  res.redirect(authUrl);
});

app.get('/auth/callback', async (req, res) => {
  const { shop, code } = req.query;
  if (!shop || !code) return res.status(400).send('Missing shop or code');

  // Exchange the code for an access token.
  try {
    const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: SHOPIFY_API_KEY, client_secret: SHOPIFY_API_SECRET, code }),
    });
    const tokenData = await tokenRes.json();
    shopInstallations.set(shop, { accessToken: tokenData.access_token, cloudToken: '', webhookSecret: '' });
    res.send('App installed. Configure your U.CASH Pay Cloud token in the app settings.');
  } catch (e) {
    res.status(500).send('OAuth failed: ' + e.message);
  }
});

// --- Shopify webhook verification middleware ---
function verifyShopifyWebhook(req, res, next) {
  const hmac = req.get('X-Shopify-Hmac-Sha256');
  if (!hmac || !SHOPIFY_API_SECRET) return res.status(401).send('Unauthorized');
  const body = req.body.toString('utf8');
  const digest = crypto.createHmac('sha256', SHOPIFY_API_SECRET).update(body).digest('base64');
  if (digest !== hmac) return res.status(401).send('Invalid webhook signature');
  req.webhookBody = JSON.parse(body);
  req.webhookTopic = req.get('X-Shopify-Topic');
  next();
}

// --- Shopify payment session request ---
// Shopify sends this when a buyer selects U.CASH Pay at checkout.
// Topic: "payment_sessions/request"
app.post('/webhooks/shopify', verifyShopifyWebhook, async (req, res) => {
  const event = req.webhookBody;
  const topic = req.webhookTopic;

  if (topic === 'payment_sessions/request') {
    const shop = req.get('X-Shopify-Shop-Domain');
    const installation = shopInstallations.get(shop);
    if (!installation || !installation.cloudToken) {
      return res.json({ redirect_url: null, error: 'U.CASH Pay not configured' });
    }

    const sessionId = event.payment_session.id;
    const orderId = event.payment_session.order?.id || sessionId;
    const amount = event.payment_session.amount;
    const currency = event.payment_session.currency;

    // Create the pay.u.cash checkout (external_reference = shopify_{orderId} for the existing capture code).
    const sdk = new PayUCashIntegration(installation.cloudToken, PAY_UCASH_URL);
    const result = await sdk.createCheckout(
      String(amount),
      currency,
      `shopify_${orderId}`,
      `Shopify Order #${orderId}`,
      `${APP_URL}/return?session=${sessionId}`
    );

    if (!result.ok) {
      return res.json({ redirect_url: null, error: result.error });
    }

    // Store the session for later resolution.
    sessions.set(sessionId, { shop, checkoutUrl: result.paymentUrl, transactionId: result.transactionId, status: 'pending' });

    // Respond with the redirect URL — Shopify redirects the buyer to pay.u.cash.
    res.json({ redirect_url: result.paymentUrl });
  } else {
    res.status(200).send('OK');
  }
});

// --- pay.u.cash settlement webhook ---
// pay.u.cash POSTs the HMAC-signed webhook here when the payment settles.
app.post('/webhooks/pay-ucash', async (req, res) => {
  const raw = req.body.toString('utf8');
  const sig = req.get('X-Webhook-Signature') || '';

  // Find the installation with a matching webhook secret (try all configured shops).
  for (const [shop, installation] of shopInstallations) {
    if (!installation.webhookSecret) continue;
    const sdk = new PayUCashIntegration(installation.cloudToken, PAY_UCASH_URL);
    const r = sdk.verifyWebhook(raw, sig, installation.webhookSecret);
    if (r.verified) {
      const transaction = r.transaction;
      const externalRef = transaction.external_reference || '';
      const orderId = externalRef.startsWith('shopify_') ? externalRef.replace('shopify_', '') : '';

      // The EXISTING capture code in pay.u.cash (functions.php:1061) already captures
      // the payment against the Shopify order via the REST Admin API when external_reference
      // starts with "shopify_". So the financial capture is handled server-side by pay.u.cash.
      //
      // This app server ADDITIONALLY resolves the Shopify payment session (tells the checkout
      // the payment is complete) for a smooth buyer UX:
      // TODO: call Shopify GraphQL paymentSessionResolve mutation when the session ID is known.

      // Update the session status.
      for (const [sessionId, session] of sessions) {
        if (session.transactionId === Number(transaction.id)) {
          session.status = 'paid';
          break;
        }
      }

      return res.status(200).send('OK');
    }
  }
  res.status(401).send('No matching webhook secret');
});

// --- Buyer return URL (after paying at pay.u.cash) ---
app.get('/return', (req, res) => {
  const sessionId = req.query.session;
  if (sessionId && sessions.has(sessionId)) {
    sessions.get(sessionId).status = 'returned';
  }
  // The buyer will see the Shopify "thank you" page once the payment session is resolved.
  res.send('<html><body><p>Payment submitted. Redirecting back to the store...</p><script>setTimeout(()=>window.close(),3000);</script></body></html>');
});

// --- App settings (admin embed) ---
app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.send(`<!DOCTYPE html><html><head><title>U.CASH Pay for Shopify</title>
  <style>body{font:16px/1.6 system-ui;max-width:600px;margin:40px auto;padding:0 20px;color:#333}h1{color:#a37a29}code{background:#f5f5f5;padding:2px 6px}input{font:inherit;padding:6px;width:300px}button{padding:8px 16px;background:#a37a29;color:#fff;border:0;cursor:pointer}</style>
  </head><body><h1>U.CASH Pay for Shopify</h1>
  <p>Configure your U.CASH Pay store credentials:</p>
  <p><label>Cloud Token:<br><input id="cloudToken" placeholder="Your store Cloud token"></label></p>
  <p><label>Webhook Secret:<br><input id="webhookSecret" type="password" placeholder="Your store Webhook secret"></label></p>
  <p><label>pay.u.cash URL:<br><input id="ucashUrl" value="${PAY_UCASH_URL}"></label></p>
  <p><button onclick="save()">Save</button> <span id="result"></span></p>
  <p><strong>Webhook URL (set this in pay.u.cash):</strong><br><code>${APP_URL}/webhooks/pay-ucash</code></p>
  <script>
  async function save() {
    const r = await fetch('/api/settings', {method:'POST',headers:{'Content-Type':'application/json'},
      body: JSON.stringify({cloudToken:cloudToken.value, webhookSecret:webhookSecret.value, ucashUrl:ucashUrl.value})});
    const d = await r.json();
    result.textContent = d.ok ? 'Saved!' : ('Error: ' + d.error);
  }
  </script>
  </body></html>`);
});

// --- Settings API (saves the cloud token + webhook secret for the shop) ---
app.post('/api/settings', express.json(), (req, res) => {
  const shop = req.get('X-Shopify-Shop-Domain') || req.body.shop || 'default';
  const installation = shopInstallations.get(shop) || { accessToken: '', cloudToken: '', webhookSecret: '' };
  installation.cloudToken = req.body.cloudToken || '';
  installation.webhookSecret = req.body.webhookSecret || '';
  shopInstallations.set(shop, installation);
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`U.CASH Pay Shopify App running on port ${PORT}`);
  console.log(`  App URL: ${APP_URL}`);
  console.log(`  OAuth start: ${APP_URL}/auth?shop=your-store.myshopify.com`);
  console.log(`  pay.u.cash webhook: ${APP_URL}/webhooks/pay-ucash`);
  console.log(`  Shopify webhook: ${APP_URL}/webhooks/shopify`);
});
