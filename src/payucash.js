/**
 * PayUCashIntegration — JS/Node.js SDK (mirrors the PHP PayUCashIntegration).
 * Zero-dependency (uses the built-in fetch in Node 18+). The shared core for JS-based plugins.
 */
class PayUCashIntegration {
  /**
   * @param {string} cloudToken The store's cloud token (publishable).
   * @param {string} baseUrl The pay.u.cash URL.
   */
  constructor(cloudToken, baseUrl = 'https://pay.u.cash') {
    this.cloudToken = cloudToken;
    this.baseUrl = baseUrl.replace(/\/+$/, '').replace(/\/(admin|ajax|api)\.php$/i, '');
  }

  /**
   * Create a pay.u.cash checkout + extract the hosted payment link.
   * @returns {Promise<{ok: boolean, paymentUrl?: string, transactionId?: number, error?: string}>}
   */
  async createCheckout(amount, currency, externalReference, title = '', redirectUrl = '') {
    const body = new URLSearchParams({
      function: 'create-transaction',
      amount: String(amount),
      currency_code: currency,
      cryptocurrency_code: '',
      external_reference: externalReference,
      title,
      redirect: redirectUrl,
      cloud: this.cloudToken,
      idempotent: '1',
    });
    try {
      const res = await fetch(this.baseUrl + '/payment/ajax.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
      const data = await res.json();
      if (!data || !data.success) {
        return { ok: false, error: (data && data.message) || 'API error' };
      }
      const response = data.response || [];
      let paymentUrl = '';
      let transactionId = 0;
      for (const v of response) {
        if (typeof v === 'string' && (v.startsWith('https://') || v.startsWith('http://'))) {
          paymentUrl = v;
        }
        if (transactionId === 0 && (typeof v === 'number' || /^\d+$/.test(v)) && Number(v) > 0) {
          transactionId = Number(v);
        }
      }
      if (!paymentUrl) {
        return { ok: false, error: 'payment link not found in the API response' };
      }
      return { ok: true, paymentUrl, transactionId };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  /**
   * Verify the HMAC-signed settlement webhook.
   * @returns {{verified: boolean, transaction?: object, error?: string}}
   */
  verifyWebhook(rawBody, signatureHeader, webhookSecret) {
    if (!signatureHeader || !webhookSecret) {
      return { verified: false, error: 'missing signature or secret' };
    }
    const parts = {};
    for (const chunk of signatureHeader.split(',')) {
      const [k, v] = chunk.split('=', 2);
      if (k && v) parts[k] = v;
    }
    if (!parts.t || !parts.v1 || Math.abs(Date.now() / 1000 - parseInt(parts.t)) > 300) {
      return { verified: false, error: 'timestamp missing or expired' };
    }
    const crypto = require('crypto');
    const expected = crypto.createHmac('sha256', webhookSecret).update(parts.t + '.' + rawBody).digest('hex');
    if (expected !== parts.v1) {
      return { verified: false, error: 'invalid HMAC' };
    }
    let data;
    try { data = JSON.parse(rawBody); } catch { data = {}; }
    return { verified: true, transaction: data.transaction || {}, eventId: data.event_id || '' };
  }
}

module.exports = PayUCashIntegration;
