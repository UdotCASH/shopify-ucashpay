# U.CASH Pay Shopify App

Accept crypto (BTC, ETH, USDT, USDC, Solana, Tron, UCASH + custom tokens) and cards (via your own Stripe) through U.CASH Pay on your Shopify store. Non-custodial: funds settle direct to your wallet.

## Set up your pay.u.cash account

You need a free U.CASH Pay account and a store before this plugin can accept payments. Settlement is non-custodial: crypto goes straight to addresses you control.

1. **Sign up** at [pay.u.cash](https://pay.u.cash) with your email and password, then click the verification link in the email U.CASH Pay sends you.
2. **Set your receive addresses.** Go to **Settings → Addresses** and enter a wallet address for each coin you want to accept. You can also use ENS, Unstoppable Domains, or FIO names instead of raw addresses. This is where crypto payments settle.
3. **Create a store.** Go to **Account → Stores**, click **+ Add Store**, name it (for example, after this platform), and create it.
4. **Copy the store credentials.** In that store's row, copy the **Store Cloud Token** and the **Store Webhook Secret**. Use the store-level token, not the account-wide one.
5. **Set the webhook URL.** Paste this plugin's webhook callback URL (shown in the plugin settings below) into the store's **Store Webhook URL** field, save, then click **Test Webhook** to confirm U.CASH Pay can reach your store.

Then paste the **Store Cloud Token** and **Store Webhook Secret** into the plugin configuration fields described below.

> To also accept fiat cards, connect your own Stripe account under **Settings → Payment processors**. Cards run non-custodially through Stripe.

## Architecture

```
Shopify checkout (buyer selects U.CASH Pay)
  → Shopify sends payment_sessions/request to this app server
  → App creates a pay.u.cash checkout (external_reference = shopify_{order_id})
  → App returns the pay.u.cash hosted checkout URL
  → Buyer pays (crypto on-chain or card via Stripe)
  → pay.u.cash settles:
      → EXISTING capture code (pay.u.cash functions.php) captures the payment
        on the Shopify order via the Admin REST API (already built-in!)
      → This app server resolves the Shopify payment session (buyer sees "complete")
```

The existing pay.u.cash Shopify capture integration (functions.php:1061) already captures payments against Shopify orders when `external_reference` starts with `shopify_`. This app server adds the **checkout flow** (Shopify checkout → pay.u.cash redirect) + the **session resolution** (tells Shopify the payment is complete).

## Prerequisites

1. A **Shopify Partner account** (free): https://partners.shopify.com
2. A **pay.u.cash store** with a Cloud token + Webhook secret
3. A **hosting provider** for this app server (any Node.js 18+ host with HTTPS):
   - Heroku, Railway, Fly.io, Render, a VPS, etc.
4. Shopify store on the **Shopify Plus** plan (custom payment methods require Plus) OR use the storefront embed alternative (see below).

## Setup

### 1. Create the Shopify App

1. Go to https://partners.shopify.com → Apps → Create app.
2. Name it "U.CASH Pay". Set the app URL to your hosted app server.
3. Set the redirect URI to `https://YOUR_APP_URL/auth/callback`.
4. Add webhook subscription: `payment_sessions/request` → `https://YOUR_APP_URL/webhooks/shopify`.
5. Copy the **API key** and **API secret**.

### 2. Deploy the app server

```bash
git clone https://github.com/UdotCASH/shopify-ucashpay.git
cd shopify-ucashpay
npm install
```

Set environment variables:
```bash
export SHOPIFY_API_KEY="your_api_key"
export SHOPIFY_API_SECRET="your_api_secret"
export PAY_UCASH_URL="https://pay.u.cash"
export APP_URL="https://your-app-server.com"
export PORT=3000
```

Run:
```bash
npm start
```

### 3. Install on a store

Visit: `https://your-app-server.com/auth?shop=your-store.myshopify.com`

### 4. Configure

In the app's admin UI, paste your pay.u.cash **Cloud token** and **Webhook secret**. Copy the **pay.u.cash webhook URL** (`https://your-app-server.com/webhooks/pay-ucash`) and set it as the store Webhook URL in pay.u.cash admin.

### 5. Enable in Shopify

In the Shopify admin, the U.CASH Pay payment method will appear under Settings → Payments → Alternative payment methods.

## Storefront Embed (alternative — no Plus required)

If your Shopify store is NOT on Plus (custom payment methods require Plus), use the **storefront embed** instead:

1. In your Shopify admin, go to Online Store → Themes → Edit Code.
2. Add this snippet to `cart.liquid` (or a custom liquid block):

```html
<a href="https://pay.u.cash/payment/ajax.php?function=create-transaction&amount={{cart.total_price|money_without_currency}}&currency_code={{cart.currency}}&external_reference=shopify_{{cart.item_count}}&cloud=YOUR_CLOUD_TOKEN&redirect={{shop.url}}/cart" class="btn">
  Pay with U.CASH (Crypto + Card)
</a>
```

3. The existing capture code in pay.u.cash handles the payment automatically.

This creates a "Pay with U.CASH" button on the cart page that redirects to pay.u.cash. When payment settles, the capture fires against Shopify (via the existing functions.php integration).

## Files

- `src/index.js` — Express app server (OAuth, payment sessions, webhooks, admin UI).
- `src/payucash.js` — JS SDK (PayUCashIntegration — createCheckout + verifyWebhook).
- `shopify.app.toml` — Shopify app config (for the Partner Dashboard / Shopify CLI).
- `package.json` — Dependencies (express only; zero crypto deps — uses Node built-ins).

## Existing pay.u.cash Shopify integration

pay.u.cash already has a built-in Shopify capture (functions.php:1061):
- Settings: pay.u.cash admin → E-Commerce Integrations → Shopify → Store URL + Access token.
- When a transaction with `external_reference=shopify_{order_id}` settles, it sends a capture to Shopify's Admin API automatically.
- This app server creates the checkout with that prefix → the existing capture fires automatically.

License: MIT.
