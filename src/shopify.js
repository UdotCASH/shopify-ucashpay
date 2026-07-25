/**
 * Shopify Admin REST + OAuth helpers.
 *
 * The app only needs read_orders (to list/fetch orders so it can tag a pay.u.cash
 * checkout with shopify_{order.id}). No payment_sessions, no GraphQL mutations.
 *
 * HMAC verification follows Shopify's documented scheme: the signature is computed
 * over the raw query string (values still URL-encoded as received) with the hmac
 * parameter removed, params sorted, joined with '&', HMAC-SHA256 with the API secret.
 */
const crypto = require('crypto');

const API_VERSION = process.env.SHOPIFY_API_VERSION || '2024-10';
const SCOPES = 'read_orders';

function authorizeUrl(shop, apiKey, appUrl, state) {
  const redirect = encodeURIComponent(`${appUrl}/auth/callback`);
  const scope = encodeURIComponent(SCOPES);
  const s = encodeURIComponent(state);
  return `https://${shop}/admin/oauth/authorize?client_id=${apiKey}&scope=${scope}&redirect_uri=${redirect}&state=${s}&grant_options[]=per-user`;
}

async function exchangeCodeForToken(shop, code, apiKey, apiSecret) {
  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ client_id: apiKey, client_secret: apiSecret, code }),
  });
  if (!res.ok) throw new Error('token exchange failed: HTTP ' + res.status);
  const data = await res.json();
  return { accessToken: data.access_token, scope: data.scope };
}

// Verify the Shopify HMAC over a raw query string (hmac param removed, sorted).
function verifyHmac(rawQuery, apiSecret) {
  if (!rawQuery) return false;
  const pairs = rawQuery.split('&').filter(p => p && p.indexOf('hmac=') !== 0);
  const hmacPair = rawQuery.split('&').find(p => p.indexOf('hmac=') === 0);
  const hmac = hmacPair ? hmacPair.slice(5) : '';
  if (!hmac) return false;
  pairs.sort();
  const message = pairs.join('&');
  const digest = crypto.createHmac('sha256', apiSecret).update(message, 'utf8').digest('hex');
  if (digest.length !== hmac.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(hmac));
  } catch (e) {
    return false;
  }
}

// Verify a Shopify webhook (X-Shopify-Hmac-Sha256, base64, over the raw body).
function verifyWebhook(rawBody, hmacHeader, apiSecret) {
  if (!hmacHeader) return false;
  const digest = crypto.createHmac('sha256', apiSecret).update(rawBody, 'utf8').digest('base64');
  if (digest.length !== hmacHeader.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(hmacHeader));
  } catch (e) {
    return false;
  }
}

async function listOrders(shop, accessToken) {
  const res = await fetch(`https://${shop}/admin/api/${API_VERSION}/orders.json?status=any&limit=50`, {
    headers: { 'X-Shopify-Access-Token': accessToken },
  });
  if (!res.ok) throw new Error('list orders failed: HTTP ' + res.status);
  const data = await res.json();
  return (data.orders || []).map(o => ({
    id: o.id,
    name: o.name,
    order_number: o.order_number,
    total_price: o.total_price,
    currency: o.currency,
    financial_status: o.financial_status,
    created_at: o.created_at,
  }));
}

async function getOrder(shop, accessToken, orderId) {
  const res = await fetch(`https://${shop}/admin/api/${API_VERSION}/orders/${orderId}.json`, {
    headers: { 'X-Shopify-Access-Token': accessToken },
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data.order || null;
}

module.exports = {
  API_VERSION,
  SCOPES,
  authorizeUrl,
  exchangeCodeForToken,
  verifyHmac,
  verifyWebhook,
  listOrders,
  getOrder,
};
