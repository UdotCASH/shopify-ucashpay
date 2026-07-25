# Native Shopify Payment App (future path)

This document captures the verified design for a native Shopify checkout
integration, for when U.CASH becomes an approved Shopify Payments Partner. The
shipped app (`../src`) uses the order pay-link model instead, because the native
path is gated on Shopify partnership and cannot reuse pay.u.cash's built-in
capture.

## Why this is not the shipped path

Two hard facts, verified against Shopify's docs (July 2026):

1. **Payments Partner approval is required.** The Payments Apps API is available
   only to approved Payments Partners with a signed revenue-share agreement.
   Payments extensions are not visible or installable in the Shopify App Store.
   (Source: shopify.dev/docs/apps/build/payments/requirements.) This is a
   business gate, not a Shopify Plus gate.

2. **The order id is not exposed.** The payment-session request payload has a
   payment session `gid` but explicitly no order, checkout, or line-item id.
   Shopify docs: "Line items, order ID, and checkout ID aren't available through
   the Payments Apps APIs." So a payment app cannot tag a checkout
   `shopify_{order.id}` to drive pay.u.cash's REST capture at
   `functions.php:1125`, which keys on a real Shopify order id.

## How a native app would work (for when approval lands)

The payment flow is a direct HTTP POST from Shopify to a "payment session URL"
you configure on the offsite payments extension in the Partner Dashboard, not a
webhook subscription.

- **Request:** Shopify POSTs a flat body with `id`, `gid` (use this in
  mutations), `amount` (decimal string), `currency`, `kind` (`sale` or
  `authorization`), `test`, `payment_method.data.cancel_url`, and `customer`.
  Headers: `Shopify-Shop-Domain`, `Shopify-Request-Id`, `Shopify-Api-Version`.
  No HMAC on payment operation requests (HMAC applies only to OAuth).
- **Response:** HTTP 2xx with `{"redirect_url": "<url>"}` (under 8192 bytes).
  The app redirects the buyer to pay.u.cash hosted checkout.
- **Settlement:** on the pay.u.cash webhook, the app calls
  `paymentSessionResolve(id: $gid)` (or `paymentSessionReject`) against
  `https://{shop}/payments_apps/api/2026-04/graphql.json` with the
  `X-Shopify-Access-Token` header. Scope: `write_payment_sessions`. Shopify then
  creates the order with the payment applied.

Because the app never sees the order id, it tags the pay.u.cash checkout with the
**payment session `gid`** as `external_reference` and resolves by `gid` on
settlement. This is a separate flow from the existing pay.u.cash REST capture
(which remains useful for merchants who manually tag `shopify_{order.id}`
checkouts).

Configure the extension for `kind = sale` (instant) so `paymentSessionResolve`
alone finalizes the payment. For `authorization` you would later need a capture
session URL and `paymentSessionCapture`.

## Mandatory webhooks (any public app)

`customers/redact`, `customers/data_request`, `shop/redact`, and
`app/uninstalled`. There is no `payment_sessions/cancel` webhook; refund,
capture, and void arrive as direct POSTs to the extension's session URLs.

## References

- shopify.dev/docs/apps/build/payments/request-reference
- shopify.dev/docs/api/payments-apps/latest
- shopify.dev/docs/api/payments-apps/latest/mutations/paymentSessionResolve
- shopify.dev/docs/api/payments-apps/latest/mutations/paymentSessionReject
- shopify.dev/docs/apps/build/payments/processing
- shopify.dev/docs/apps/build/payments/requirements
- shopify.dev/docs/apps/build/compliance/privacy-law-compliance
