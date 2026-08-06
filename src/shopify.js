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
const SCOPES = 'read_orders write_orders';

function authorizeUrl(shop, apiKey, appUrl, state) {
  const redirect = encodeURIComponent(`${appUrl}/auth/callback`);
  const scope = encodeURIComponent(SCOPES);
  const s = encodeURIComponent(state);
  return `https://${shop}/admin/oauth/authorize?client_id=${apiKey}&scope=${scope}&redirect_uri=${redirect}&state=${s}`;
}

async function exchangeCodeForToken(shop, code, apiKey, apiSecret) {
  // expiring=1 -> Shopify returns a short-lived (60m) access token + a 90-day refresh token
  // (rotated on each refresh). Non-expiring offline tokens are rejected by the Admin API (2025).
  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ client_id: apiKey, client_secret: apiSecret, code, expiring: 1 }),
  });
  if (!res.ok) throw new Error('token exchange failed: HTTP ' + res.status);
  const data = await res.json();
  return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresIn: data.expires_in, scope: data.scope };
}

async function refreshAccessToken(shop, refreshToken, apiKey, apiSecret) {
  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ client_id: apiKey, client_secret: apiSecret, grant_type: 'refresh_token', refresh_token: refreshToken }),
  });
  if (!res.ok) throw new Error('token refresh failed: HTTP ' + res.status);
  const data = await res.json();
  return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresIn: data.expires_in, scope: data.scope };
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

// Run an Admin GraphQL query. GraphQL lets us select ONLY non-customer order
// fields, so the app never needs Shopify's "Protected Customer Data Access"
// approval (the REST orders endpoint always returns customer fields and is 403'd
// without it). Only order-level fields are requested here: id, name, number,
// status, totals.
async function gql(shop, accessToken, query, variables) {
  const res = await fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': accessToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: variables || {} }),
  });
  if (!res.ok) {
    let detail = '';
    try { detail = ' ' + (await res.text()).slice(0, 200); } catch (e) {}
    throw new Error('Shopify GraphQL HTTP ' + res.status + detail);
  }
  const body = await res.json();
  if (body.errors && body.errors.length) {
    throw new Error('Shopify GraphQL: ' + body.errors.map(e => e.message).join('; '));
  }
  return body.data;
}

function moneyFrom(moneyBag) {
  const m = (moneyBag && moneyBag.shopMoney) || {};
  return { total_price: m.amount || '0.00', currency: m.currencyCode || '' };
}

async function listOrders(shop, accessToken) {
  const data = await gql(shop, accessToken, `query {
    orders(first: 50, reverse: true, sortKey: CREATED_AT, query: "status:any") {
      edges { node {
        legacyResourceId name number createdAt displayFinancialStatus
        totalPriceSet { shopMoney { amount currencyCode } }
      } }
    }
  }`);
  return (data && data.orders ? data.orders.edges : []).map(e => {
    const o = e.node;
    const m = moneyFrom(o.totalPriceSet);
    return {
      id: o.legacyResourceId,
      name: o.name,
      order_number: o.number,
      total_price: m.total_price,
      currency: m.currency,
      financial_status: o.displayFinancialStatus ? o.displayFinancialStatus.toLowerCase() : '',
      created_at: o.createdAt,
    };
  });
}

async function getOrder(shop, accessToken, orderId) {
  const gid = `gid://shopify/Order/${orderId}`;
  const data = await gql(shop, accessToken, `query($id: ID!) {
    order(id: $id) {
      legacyResourceId name number
      totalPriceSet { shopMoney { amount currencyCode } }
    }
  }`, { id: gid });
  const o = data && data.order;
  if (!o) return null;
  const m = moneyFrom(o.totalPriceSet);
  return {
    id: o.legacyResourceId,
    name: o.name,
    order_number: o.number,
    total_price: m.total_price,
    currency: m.currency,
  };
}

module.exports = {
  API_VERSION,
  SCOPES,
  authorizeUrl,
  exchangeCodeForToken,
  refreshAccessToken,
  verifyHmac,
  verifyWebhook,
  listOrders,
  getOrder,
};
