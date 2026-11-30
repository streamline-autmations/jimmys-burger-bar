// Paystack hosted checkout for Jimmy's PRODUCTION project, TEST KEYS ONLY (sk_test_).
// Any other project is refused (PRODUCTION_ONLY), and so is a live key (SANDBOX_ONLY):
// taking real money is a separate reviewed change (docs/restaurant-direct/PAYSTACK-ROLLOUT.md).
//
// Reference decision (2026-11-29). Paystack refuses a transaction reference it has
// seen before, but our checkout contract (PAYMENTS.md) is that a repeated checkout
// for one order returns the same order reference and deadline. So the ORDER
// reference stays the single key the guest, the database and the kitchen use, and
// each checkout call opens a fresh Paystack transaction under a per-attempt
// reference "<order>-<8 hex>" (verification.mjs attemptReference), with the order
// reference also in metadata for the dashboard. The webhook strips the suffix to
// find the order. Why not one deterministic reference: a guest who closes the
// Paystack page and taps Pay again would be refused, and storing the first
// authorization URL needs a new column for no benefit. What it costs: a guest
// can open two sessions and pay both. mark_order_paid already handles that: the
// first payment is the order, the second is recorded and flags
// payment_review_required for a refund, never a second ticket.
// begin_payment still records one checkout event per order, as for Payfast.
import { createClient } from 'npm:@supabase/supabase-js@2.109.0';
import { attemptReference, checkKey, checkProject, checkTransaction, initialize, isOrderReference, orderReference, parseEvent, verifySignature, verifyTransaction } from './verification.mjs';

const json = (body: unknown, status = 200, origin?: string) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    ...(origin ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info', 'Access-Control-Allow-Methods': 'POST, OPTIONS' } : {}) },
});
const env = (name: string) => { const value = Deno.env.get(name); if (!value) throw Error('SERVER_CONFIGURATION'); return value; };
Deno.serve(async (request: Request) => {
  let origin: string | undefined; let route: string | undefined; let note = '';
  try {
    const base = env('SUPABASE_URL');
    checkProject(base);
    const db = createClient(base, env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: settings, error: settingsError } = await db.from('app_settings').select('key,value').in('key', ['payments.provider','payments.mode','payments.restaurant','payments.site_url','payments.secret_names']);
    if (settingsError) throw Error('DATABASE_UNAVAILABLE');
    const settingsMap = Object.fromEntries((settings ?? []).map(({key,value}) => [key,value]));
    // Environment variable NAMES only; the value never touches the database.
    const name = JSON.parse(settingsMap['payments.secret_names'] ?? '{}').secret_key;
    if (!/^[A-Z][A-Z0-9_]+$/.test(name ?? '')) throw Error('SERVER_CONFIGURATION');
    const secret = env(name);
    checkKey(secret);
    const mode = 'sandbox';
    const url = new URL(request.url);
    route = url.pathname.split('/').pop();
    if (route === 'checkout') {
      const site = new URL(settingsMap['payments.site_url']);
      if (site.protocol !== 'https:' || site.hostname.endsWith('.invalid') || site.origin !== settingsMap['payments.site_url']) throw Error('SERVER_CONFIGURATION');
      origin = site.origin;
      if (request.headers.get('origin') !== origin) return json({error:'BAD_ORIGIN'},403);
      if (request.method === 'OPTIONS') return json({},200,origin);
    }
    if (request.method !== 'POST') return json({error:'METHOD_NOT_ALLOWED'},405,origin);
    if (settingsMap['payments.provider'] !== 'paystack' || settingsMap['payments.mode'] !== mode || settingsMap['payments.restaurant'] !== 'jimmys') throw Error('PAYMENTS_DISABLED');
    // Bound reads even when Content-Length is absent or dishonest.
    const reader = request.body?.getReader();
    if (!reader) throw Error('INVALID_PAYLOAD');
    let size = 0; const chunks: Uint8Array[] = [];
    while (true) { const {value,done} = await reader.read(); if (done) break; size += value.length; if (size > 16384) { await reader.cancel(); throw Error('INVALID_PAYLOAD'); } chunks.push(value); }
    const bytes = new Uint8Array(size); let offset=0; for (const chunk of chunks) { bytes.set(chunk,offset); offset+=chunk.length; }
    if (route === 'checkout') {
      let input;
      try { input = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw Error('INVALID_PAYLOAD'); }
      if (typeof input?.reference !== 'string' || input.reference.length > 100 || typeof input.contact !== 'string' || input.contact.length > 254 || input.restaurant !== 'jimmys') throw Error('INVALID_PAYLOAD');
      if (!isOrderReference(input.reference)) throw Error('BAD_REFERENCE');
      const {data,error} = await db.rpc('begin_payment', {p_reference:input.reference,p_contact:input.contact,p_restaurant:input.restaurant,p_mode:mode});
      if (error) throw Error(error.message.match(/PAYMENT_[A-Z_]+|PAYMENTS_DISABLED|ORDERING_PAUSED/)?.[0] ?? 'DATABASE_UNAVAILABLE');
      const track = `${origin}/track?ref=${encodeURIComponent(data.reference)}`;
      const action = await initialize({
        email: input.contact.trim(), amount: data.amount, reference: attemptReference(data.reference), order: data.reference,
        // Paystack appends &trxref=&reference= to this; /track ignores both.
        callbackUrl: `${track}&pay=return`, cancelUrl: `${track}&pay=cancelled`,
      }, secret);
      return json({action,method:'GET',fields:{},expires_at:data.expires_at},200,origin);
    }
    if (route !== 'webhook') return json({error:'NOT_FOUND'},404);
    verifySignature(bytes, request.headers.get('x-paystack-signature'), secret);
    const event = parseEvent(new TextDecoder().decode(bytes));
    note = event.event;
    // Acknowledged so Paystack stops retrying; nothing else changes payment truth here.
    if (event.event !== 'charge.success') return json({result:'ignored'});
    const reference = String(event.data.reference ?? '');
    let orderNo: string;
    // Signed by Paystack but not one of our checkouts (another sale on the account): retrying cannot help.
    try { orderNo = orderReference(reference); } catch { return json({result:'ignored'}); }
    const {data:order,error:orderError} = await db.from('orders').select('order_no,total').eq('order_no',orderNo).maybeSingle();
    if (orderError) throw Error('DATABASE_UNAVAILABLE');
    if (!order) throw Error('PAYMENT_NOT_FOUND');
    // The signed event is not enough on its own: ask Paystack, then hold it to the stored total.
    const verified = checkTransaction(await verifyTransaction(reference, secret), {reference, order: order.order_no, amount: String(order.total)});
    const raw = {reference, transaction: verified.transaction, amount: verified.amount, currency: 'ZAR', status: 'success'};
    const {data,error} = await db.rpc('mark_order_paid',{p_reference:order.order_no,p_transaction:verified.transaction,p_status:'COMPLETE',p_amount:verified.amount,p_raw:raw});
    if (error) throw Error(error.message.match(/PAYMENT_[A-Z_]+/)?.[0] ?? 'DATABASE_UNAVAILABLE');
    console.log('paystack webhook', order.order_no, verified.transaction, data?.result);
    return json(data);
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    // The code only (plus Paystack's own refusal text): never the payload, which carries guest details.
    console.error('paystack', route, code, note, (error as { detail?: string })?.detail ?? '');
    const safe = /^(BAD_SIGNATURE|BAD_REFERENCE|BAD_CURRENCY|AMOUNT_MISMATCH|INVALID_AMOUNT|INVALID_STATUS|INVALID_PAYLOAD|PAYMENT_[A-Z_]+|PAYMENTS_DISABLED|ORDERING_PAUSED|PRODUCTION_ONLY|SANDBOX_ONLY|SERVER_CONFIGURATION|SERVER_VALIDATION_FAILED|PROVIDER_REFUSED)$/.test(code);
    return json({error:safe ? code : 'TEMPORARY_FAILURE'}, safe ? 400 : 503, origin);
  }
});
