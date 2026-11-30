// Paystack, retrieved 2026-11-29 through Context7 (/websites/paystack), because
// paystack.com refuses automated fetches (403):
//   https://paystack.com/docs/api/transaction/        initialize + verify
//   https://paystack.com/docs/payments/webhooks/      x-paystack-signature
//   https://paystack.com/docs/payments/verify-payments/
import { Buffer } from 'node:buffer'; // not a global in the Edge runtime
import { createHmac, timingSafeEqual } from 'node:crypto';

export const API = 'https://api.paystack.co';

// Jimmy's production project only, with a Paystack TEST key only. Lifting either
// (another restaurant, or sk_live_) is a separate reviewed change: PAYSTACK-ROLLOUT.md.
export const PRODUCTION = 'iqxxmvitbuxlpncpjzkx';
export function checkProject(supabaseUrl) {
  if (new URL(supabaseUrl).hostname !== `${PRODUCTION}.supabase.co`) throw Error('PRODUCTION_ONLY');
}
export function checkKey(secret) {
  if (typeof secret !== 'string' || !secret.startsWith('sk_test_')) throw Error('SANDBOX_ONLY');
}

// Paystack refuses a reused transaction reference, but our checkout is repeatable
// under one order reference (see index.ts). Each attempt gets "<order>-<8 hex>":
// only - . = and alphanumerics, which Paystack allows, and never ambiguous with
// an order reference (those are upper case without a lower-case hex tail).
export const attemptReference = (order, random = crypto.randomUUID()) => `${order}-${random.replace(/-/g, '').slice(0, 8)}`;
// Exactly generateOrderNumber's shape (src/lib/orderMessage.ts): prefix, MMDD, six of
// REFERENCE_ALPHABET. Anything looser could map a crafted reference onto an order
// it was not opened for; tests/paystack.test.mjs holds the two in step.
const ORDER = '[A-Z]{2,3}-[0-9]{4}-[2-9A-HJKMNP-Z]{6}';
const ATTEMPT = new RegExp(`^(${ORDER})-[a-f0-9]{8}$`);
/** Checkout refuses any other reference: its charge could never be matched back by the webhook. */
export const isOrderReference = (reference) => typeof reference === 'string' && new RegExp(`^${ORDER}$`).test(reference);
export function orderReference(attempt) {
  const match = ATTEMPT.exec(typeof attempt === 'string' ? attempt : '');
  if (!match) throw Error('BAD_REFERENCE');
  return match[1];
}

export function cents(value) {
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(String(value))) throw Error('INVALID_AMOUNT');
  const [whole, fraction = ''] = String(value).split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}
export const rands = (minor) => `${minor / 100n}.${String(minor % 100n).padStart(2, '0')}`;

/** HMAC-SHA512 (hex) of the raw body bytes, keyed with the secret key. Call before parsing. */
export function verifySignature(raw, header, secret) {
  const expected = createHmac('sha512', secret).update(raw).digest();
  if (!/^[0-9a-f]{128}$/.test(header ?? '') || !timingSafeEqual(expected, Buffer.from(header, 'hex'))) throw Error('BAD_SIGNATURE');
}

export function parseEvent(raw) {
  let event;
  try { event = JSON.parse(raw); } catch { throw Error('INVALID_PAYLOAD'); }
  if (!event || typeof event.event !== 'string' || typeof event.data !== 'object' || event.data === null) throw Error('INVALID_PAYLOAD');
  return event;
}

const metadataOf = (tx) => {
  if (typeof tx.metadata !== 'string') return tx.metadata ?? {};
  try { return JSON.parse(tx.metadata) ?? {}; } catch { return {}; }
};

/**
 * The server's own answer for this attempt must be a charge this checkout opened (our metadata),
 * successful, in ZAR, for exactly the order total.
 */
export function checkTransaction(tx, { reference, order, amount }) {
  if (!tx || tx.reference !== reference || metadataOf(tx).order_reference !== order) throw Error('BAD_REFERENCE');
  if (tx.status !== 'success') throw Error('INVALID_STATUS');
  // shortcut: ids above 2^53 would round in JSON.parse, so they are refused; Paystack's are ~10 digits today.
  if (!Number.isSafeInteger(tx.id) || tx.id <= 0) throw Error('INVALID_STATUS');
  if (tx.currency !== 'ZAR') throw Error('BAD_CURRENCY');
  if (!Number.isSafeInteger(tx.amount) || BigInt(tx.amount) !== cents(amount)) throw Error('AMOUNT_MISMATCH');
  return { transaction: String(tx.id), amount: rands(BigInt(tx.amount)) };
}

export async function verifyTransaction(reference, secret, fetcher = fetch) {
  const response = await fetcher(`${API}/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${secret}` }, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  // A Paystack outage or rate limit is worth a retry; a refusal of this reference is not.
  if (response.status >= 500 || response.status === 429) throw Error('TEMPORARY_FAILURE');
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== true || !body.data) throw Error('SERVER_VALIDATION_FAILED');
  return body.data;
}

export async function initialize({ email, amount, reference, callbackUrl, cancelUrl, order }, secret, fetcher = fetch) {
  const response = await fetcher(`${API}/transaction/initialize`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email, amount: String(cents(amount)), currency: 'ZAR', reference, callback_url: callbackUrl,
      metadata: JSON.stringify({ order_reference: order, cancel_action: cancelUrl }),
    }),
  });
  if (response.status >= 500) throw Error('TEMPORARY_FAILURE');
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== true) {
    // Paystack's own wording (e.g. a currency the account is not enabled for), for the logs.
    // It never echoes the key; an echoed email is masked.
    const error = Error('PROVIDER_REFUSED');
    error.detail = String(body?.message ?? response.status).replace(/\S+@\S+/g, '<email>').slice(0, 200);
    throw error;
  }
  let url;
  try { url = new URL(body.data?.authorization_url); } catch { throw Error('PROVIDER_REFUSED'); }
  if (url.protocol !== 'https:' || !(url.hostname === 'paystack.com' || url.hostname.endsWith('.paystack.com'))) throw Error('PROVIDER_REFUSED');
  return url.href;
}
