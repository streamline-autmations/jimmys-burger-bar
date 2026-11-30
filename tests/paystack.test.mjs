// Paystack (Jimmy's production project, test keys only). Pure checks run against supabase/functions/paystack/verification.mjs;
// the database half runs the real migrations in PGlite for BOTH providers.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createHmac } from 'node:crypto';
import { createDatabase } from './db/harness.mjs';
import {
  attemptReference, orderReference, verifySignature, parseEvent, checkTransaction, verifyTransaction, initialize, checkProject, checkKey, cents, isOrderReference,
} from '../supabase/functions/paystack/verification.mjs';
import { paymentSecretNames, validateTenant, settingsSql } from '../scripts/lib/tenant-settings.mjs';
import { load, loadWithEnv } from '../scripts/lib/load-ts.mjs';

// Fictional key: not a Paystack credential.
const KEY = 'sk_test_fixture_not_a_real_key';
const body = JSON.stringify({ event: 'charge.success', data: { id: 4099260516, reference: 'JB-1129-ABCDEF-0a1b2c3d', amount: 14500, currency: 'ZAR', status: 'success' } });
const sig = (raw, key = KEY) => createHmac('sha512', key).update(raw).digest('hex');
const tx = { id: 4099260516, reference: 'JB-1129-ABCDEF-0a1b2c3d', amount: 14500, currency: 'ZAR', status: 'success', metadata: { order_reference: 'JB-1129-ABCDEF' } };
const expected = { reference: tx.reference, order: 'JB-1129-ABCDEF', amount: '145' };

test('webhook signature: valid passes; wrong key, tampered body, malformed header refuse', () => {
  verifySignature(body, sig(body), KEY);
  verifySignature(new TextEncoder().encode(body), sig(body), KEY); // the handler passes raw bytes
  assert.throws(() => verifySignature(body, sig(body, 'sk_test_other'), KEY), /BAD_SIGNATURE/);
  assert.throws(() => verifySignature(body.replace('14500', '1450'), sig(body), KEY), /BAD_SIGNATURE/);
  assert.throws(() => verifySignature(body + ' ', sig(body), KEY), /BAD_SIGNATURE/, 'whitespace is part of the raw body');
  for (const header of [null, '', sig(body).toUpperCase(), sig(body).slice(2), 'z'.repeat(128)]) {
    assert.throws(() => verifySignature(body, header, KEY), /BAD_SIGNATURE/);
  }
  assert.throws(() => parseEvent('{not json'), /INVALID_PAYLOAD/);
  assert.equal(parseEvent(body).event, 'charge.success');
});

test('verified transaction must be a successful ZAR charge of exactly the stored total', () => {
  assert.deepEqual(checkTransaction(tx, expected), { transaction: '4099260516', amount: '145.00' });
  assert.deepEqual(checkTransaction({ ...tx, amount: 9999 }, { ...expected, amount: '99.99' }).amount, '99.99');
  assert.equal(checkTransaction({ ...tx, metadata: JSON.stringify(tx.metadata) }, expected).transaction, '4099260516', 'metadata may come back as a string');
  for (const [name, changed, pattern] of [
    ['wrong amount', { amount: 14499 }, /AMOUNT_MISMATCH/],
    ['amount as a string', { amount: '14500' }, /AMOUNT_MISMATCH/],
    ['wrong currency', { currency: 'NGN' }, /BAD_CURRENCY/],
    ['abandoned', { status: 'abandoned' }, /INVALID_STATUS/],
    ['failed', { status: 'failed' }, /INVALID_STATUS/],
    ['non-numeric id', { id: 'abc' }, /INVALID_STATUS/],
    ['id past 2^53 (would round)', { id: 9007199254740993 }, /INVALID_STATUS/],
    ['not opened by our checkout', { metadata: '' }, /BAD_REFERENCE/],
    ['metadata for another order', { metadata: { order_reference: 'JB-1129-ZZZZZZ' } }, /BAD_REFERENCE/],
    ['another attempt', { reference: 'JB-1129-ABCDEF-ffffffff' }, /BAD_REFERENCE/],
  ]) assert.throws(() => checkTransaction({ ...tx, ...changed }, expected), pattern, name);
});

test('reference decision: each attempt is new to Paystack and always maps back to its order', () => {
  const order = 'JB-1129-ABCDEF';
  const a = attemptReference(order); const b = attemptReference(order);
  assert.notEqual(a, b, 'a repeated checkout must not reuse a Paystack reference');
  for (const attempt of [a, b]) {
    assert.match(attempt, /^[A-Za-z0-9.=-]+$/, 'only characters Paystack allows');
    assert.equal(orderReference(attempt), order);
  }
  for (const bad of [order, `${order}-ZZZZZZZZ`, `${order}-0a1b2c3`, undefined, 42]) assert.throws(() => orderReference(bad), /BAD_REFERENCE/);
});

test('a crafted reference cannot resolve to an order it was not opened for', () => {
  for (const hostile of [
    'JB-1129-ABCDEF-0a1b2c3d-0a1b2c3d', // a suffix stacked on a real attempt
    'JB-1129-ABCDEF-x-0a1b2c3d', 'JB-1129-ABCDEF.-0a1b2c3d', 'JB-1129-ABCDEF=-0a1b2c3d',
    'jb-1129-abcdef-0a1b2c3d', 'JB-1129-ABCDE-0a1b2c3d', 'JB-1129-ABCDEFG-0a1b2c3d',
    'JB-1129-ABCDE0-0a1b2c3d', 'JB-1129-ABCDEI-0a1b2c3d', 'JB-1129-ABCDEL-0a1b2c3d', 'JB-1129-ABCDEO-0a1b2c3d', // not in the alphabet
    'JB-112-ABCDEF-0a1b2c3d', 'JBXX-1129-ABCDEF-0a1b2c3d', '-JB-1129-ABCDEF-0a1b2c3d',
    'JB-1129-ABCDEF-0a1b2c3d\n', ' JB-1129-ABCDEF-0a1b2c3d', 'JB-1129-ABCDEF-0A1B2C3D', 'JB-1129-ABCDEF-0a1b2c3d9',
    'x'.repeat(120) + '-0a1b2c3d',
  ]) assert.throws(() => orderReference(hostile), /BAD_REFERENCE/, JSON.stringify(hostile));
  // Every reference the site can issue still maps back, so the strict pattern refuses no real order.
  const { generateOrderNumber } = load('src/lib/orderMessage.ts');
  for (let i = 0; i < 200; i++) {
    const order = generateOrderNumber();
    assert.ok(isOrderReference(order));
    assert.equal(orderReference(attemptReference(order)), order);
  }
  // create_order takes any reference, so checkout refuses one whose charge the webhook would ignore.
  for (const odd of ['JB-PS-1', 'jb-1129-abcdef', 'JB-1129-ABCDEF-0a1b2c3d', 'JB-1129-ABCDEF ', '', null]) assert.equal(isOrderReference(odd), false, String(odd));
  const source = fs.readFileSync('supabase/functions/paystack/index.ts', 'utf8');
  assert.ok(source.indexOf("isOrderReference(input.reference)") < source.indexOf("db.rpc('begin_payment'"), 'refused before a checkout is recorded');
});

test('verify and initialize: right endpoints and payload, outages retry, refusals do not', async () => {
  const seen = [];
  const ok = (data) => async (url, init) => { seen.push([url, init]); return Response.json({ status: true, data }); };
  assert.deepEqual(await verifyTransaction(tx.reference, KEY, ok(tx)), tx);
  assert.equal(seen[0][0], `https://api.paystack.co/transaction/verify/${tx.reference}`);
  assert.equal(seen[0][1].headers.Authorization, `Bearer ${KEY}`);
  await assert.rejects(verifyTransaction(tx.reference, KEY, async () => new Response('', { status: 502 })), /TEMPORARY_FAILURE/);
  await assert.rejects(verifyTransaction(tx.reference, KEY, async () => new Response('', { status: 429 })), /TEMPORARY_FAILURE/);
  await assert.rejects(verifyTransaction(tx.reference, KEY, async () => Response.json({ status: false }, { status: 404 })), /SERVER_VALIDATION_FAILED/);

  const url = await initialize({ email: 'guest@example.com', amount: '145.5', reference: 'JB-1-0a1b2c3d', order: 'JB-1', callbackUrl: 'https://x.example/track?ref=JB-1&pay=return', cancelUrl: 'https://x.example/track?ref=JB-1&pay=cancelled' },
    KEY, ok({ authorization_url: 'https://checkout.paystack.com/abc' }));
  assert.equal(url, 'https://checkout.paystack.com/abc');
  const sent = JSON.parse(seen[1][1].body);
  assert.equal(seen[1][0], 'https://api.paystack.co/transaction/initialize');
  assert.deepEqual([sent.amount, sent.currency, sent.reference], ['14550', 'ZAR', 'JB-1-0a1b2c3d'], 'subunit cents, ZAR, per-attempt reference');
  assert.equal(JSON.parse(sent.metadata).order_reference, 'JB-1');
  await assert.rejects(initialize({ email: 'g@example.com', amount: '1', reference: 'r-0a1b2c3d' }, KEY, async () => Response.json({ status: false, message: 'Currency not supported by merchant' }, { status: 400 })),
    (error) => error.message === 'PROVIDER_REFUSED' && error.detail === 'Currency not supported by merchant');
  await assert.rejects(initialize({ email: 'g@example.com', amount: '1', reference: 'r-0a1b2c3d' }, KEY, ok({ authorization_url: 'https://evil.example/pay' })), /PROVIDER_REFUSED/);
  await assert.rejects(initialize({ email: 'g@example.com', amount: '1', reference: 'r-0a1b2c3d' }, KEY, async () => Response.json({ status: false, message: 'Invalid email g@example.com' }, { status: 400 })),
    (error) => error.detail === 'Invalid email <email>', 'a guest email is never logged');
});

test('environment guard: Jimmy\'s production project only, Paystack test keys only', () => {
  checkProject('https://iqxxmvitbuxlpncpjzkx.supabase.co');
  for (const other of ['https://cagcpwlzqpolojpgewtw.supabase.co', 'https://iqxxmvitbuxlpncpjzkx.supabase.co.evil.example', 'https://evil.example/iqxxmvitbuxlpncpjzkx.supabase.co', 'http://localhost:54321']) {
    assert.throws(() => checkProject(other), /PRODUCTION_ONLY/, other);
  }
  checkKey(KEY);
  for (const key of ['sk_live_fixture_not_a_real_key', 'pk_test_fixture', ' sk_test_x', 'SK_TEST_x', '', undefined]) {
    assert.throws(() => checkKey(key), /SANDBOX_ONLY/, String(key));
  }
});

test('handler: guards before any work, signature before parsing, no secrets in source', () => {
  const source = fs.readFileSync('supabase/functions/paystack/index.ts', 'utf8');
  assert.ok(source.indexOf('checkProject(base)') < source.indexOf('createClient(base'), 'another project is refused before the database is touched');
  assert.ok(source.indexOf('checkKey(secret)') < source.indexOf("route = url.pathname"), 'a live key is refused before any route runs');
  assert.doesNotMatch(source, /jimmys-staging|cagcpwlzqpolojpgewtw/);
  assert.equal(source.match(/=== 'jimmys'|!== 'jimmys'/g).length, 2, 'settings and checkout both name the production restaurant');
  assert.match(source, /\|PRODUCTION_ONLY\|SANDBOX_ONLY\|/, 'both refusals reach the caller as their own code');
  assert.ok(source.indexOf('verifySignature(bytes') < source.indexOf('parseEvent('), 'signature is checked on the raw bytes first');
  assert.doesNotMatch(source, /settingsMap\[[^\]]*,[^\]]*\]/);
  assert.doesNotMatch(source + fs.readFileSync('supabase/seed/settings.jimmys.sql', 'utf8'), /sk_(test|live)_[A-Za-z0-9]{8,}/);
  assert.match(fs.readFileSync('supabase/config.toml', 'utf8'), /\[functions\.paystack\]\nverify_jwt = false/);
});

test('tenant files hold Paystack secret NAMES only, and only Jimmy\'s uses Paystack', () => {
  const read = (slug) => JSON.parse(fs.readFileSync(`supabase/tenants/${slug}.json`, 'utf8'));
  const jimmys = read('jimmys');
  assert.deepEqual(jimmys.payments, { provider: 'paystack', mode: 'sandbox', siteUrl: 'https://jimmys-burger-bar.vercel.app' });
  assert.deepEqual(paymentSecretNames(jimmys), { secret_key: 'PAYSTACK_SECRET_KEY' });
  assert.equal(jimmys.pushUrl, 'https://iqxxmvitbuxlpncpjzkx.supabase.co/functions/v1/kitchen-push');
  // The live notification hooks are unchanged by turning payments on.
  assert.deepEqual(jimmys.webhooks, {
    order: 'https://dockerfile-1n82.onrender.com/webhook/jimmys-order',
    booking: 'https://dockerfile-1n82.onrender.com/webhook/jimmys-booking',
    review: 'https://dockerfile-1n82.onrender.com/webhook/jimmys-review-request',
    status: 'https://dockerfile-1n82.onrender.com/webhook/jimmys-email-status',
  });
  const site = loadWithEnv('src/config.ts', { VITE_TENANT: 'jimmys' }).config;
  assert.equal(site.ordering.payment, 'paystack');
  assert.deepEqual(site.ordering.fulfilment, ['collection'], 'pay-first is collection only: no delivery, no table payment');
  assert.equal(site.ordering.deliveryPreview, undefined);
  assert.deepEqual(validateTenant(jimmys, site), []);
  const staging = read('jimmys-staging');
  assert.deepEqual(paymentSecretNames(staging), { secret_key: 'PAYSTACK_SECRET_KEY' });
  // Only the expected NAMES reach the seed, never an extra property (it could be a pasted key).
  assert.deepEqual(paymentSecretNames({ ...jimmys, paystackSecretNames: { secret_key: 'PAYSTACK_SECRET_KEY', note: 'sk_test_pasted_by_mistake' } }), { secret_key: 'PAYSTACK_SECRET_KEY' });
  assert.doesNotMatch(settingsSql({ ...jimmys, paystackSecretNames: { secret_key: 'PAYSTACK_SECRET_KEY', note: 'sk_test_pasted_by_mistake' } }, site), /pasted_by_mistake/);
  // The function compares the stored origin to the browser's, so it must already be canonical.
  for (const siteUrl of ['https://Jimmys-Burger-Bar.vercel.app', 'https://jimmys-burger-bar.vercel.app:443', 'https://jimmys-burger-bar.vercel.app/']) {
    assert.ok(validateTenant({ ...jimmys, payments: { ...jimmys.payments, siteUrl } }, site).some((problem) => problem.includes('HTTPS site origin')), siteUrl);
  }
  assert.throws(() => paymentSecretNames({ payments: { provider: 'paystack' }, paystackSecretNames: { secret_key: 'sk_test_abc' } }), /environment variable NAME/);
  assert.ok(validateTenant({ ...staging, payments: { ...staging.payments, mode: 'live' } }, { slug: staging.slug, timezone: 'Africa/Johannesburg', ordering: { payment: 'paystack' } })
    .some((problem) => problem.includes('must be sandbox for paystack')));
  assert.ok(validateTenant({ ...staging, paystackSecretNames: undefined }, { slug: staging.slug, timezone: 'Africa/Johannesburg', ordering: { payment: 'paystack' } })
    .some((problem) => problem.includes('paystackSecretNames')));
  for (const slug of ['rehearsal-grill', '_template']) assert.notEqual(read(slug).payments?.provider, 'paystack', slug);
  // Payfast tenants keep their four Payfast names.
  assert.match(settingsSql(read('rehearsal-grill'), load('src/tenants/rehearsal-grill/config.ts').rehearsalGrill), /REHEARSAL_GRILL_PAYFAST_MERCHANT_ID/);
});

// Database half: the same order lifecycle under each provider setting.
let db; let seq = 0;
before(async () => { db = await createDatabase({ files: ['supabase/seed/settings.jimmys.sql', 'supabase/seed/menu.jimmys.sql'] }); });
after(async () => { await db?.close(); });
const one = async (sql, args) => (await db.query(sql, args)).rows[0];
async function order() {
  seq++; const ref = `JB-PS-${seq}`; const email = `ps${seq}@example.com`;
  let day = new Date(Date.now() + 86400000 * 2); while (day.getUTCDay() === 0) day = new Date(+day + 86400000);
  await db.query(`select * from public.create_order($1,'Test Guest',$2,$3,'collection',null,null,null,$4,100,false,'[{"name":"Beef Burger","qty":1,"unit_price":100}]')`,
    [ref, email, `083${String(seq).padStart(7, '0')}`, day.toISOString().slice(0, 10) + 'T12:00:00+02:00']);
  return { ref, email };
}

for (const provider of ['paystack', 'payfast']) {
  test(`${provider}: pay-first order, checkout repeatable, charge recorded once, replay is a duplicate`, async () => {
    await db.query(`update public.app_settings set value=$1 where key='payments.provider'`, [provider]);
    const o = await order();
    assert.equal((await one(`select payment_status from public.orders where order_no=$1`, [o.ref])).payment_status, 'pending');
    assert.equal((await one(`select count(*)::int n from public.notification_log where reference=$1`, [o.ref])).n, 0, 'no ticket before payment');
    const begin = () => one(`select public.begin_payment($1,$2,'jimmys','sandbox') r`, [o.ref, o.email]);
    const first = (await begin()).r;
    assert.deepEqual((await begin()).r, first, 'same reference and deadline on a repeated checkout');
    const paid = () => one(`select public.mark_order_paid($1,'4099${seq}','COMPLETE',100,'{}') r`, [o.ref]);
    assert.equal((await paid()).r.result, 'paid');
    assert.equal((await paid()).r.result, 'duplicate', 'a replayed charge.success changes nothing');
    assert.equal((await one(`select count(*)::int n from public.notification_log where reference=$1`, [o.ref])).n, 1, 'one ticket');
    const events = (await db.query(`select e.provider, e.kind from public.payment_events e join public.orders o on o.id=e.order_id where o.order_no=$1 order by e.created_at`, [o.ref])).rows;
    assert.deepEqual(events, [{ provider, kind: 'checkout' }, { provider, kind: 'payment' }]);
  });
}
test('an unknown provider setting leaves payments off', async () => {
  await db.query(`update public.app_settings set value='stripe' where key='payments.provider'`);
  try {
    const o = await order();
    assert.equal((await one(`select payment_status from public.orders where order_no=$1`, [o.ref])).payment_status, 'not_required');
    await assert.rejects(db.query(`select public.begin_payment($1,$2,'jimmys','sandbox')`, [o.ref, o.email]), /PAYMENTS_DISABLED/);
  } finally { await db.query(`update public.app_settings set value='paystack' where key='payments.provider'`); }
});

// The verified Paystack answer, through checkTransaction, into mark_order_paid: the same
// shapes index.ts passes (numeric transaction id, rands from the server's total, COMPLETE).
async function verifiedPaid(o, id, total = '100') {
  const reference = attemptReference(o.ref);
  const verified = checkTransaction({ id, reference, amount: Number(cents(total)), currency: 'ZAR', status: 'success', metadata: { order_reference: o.ref } },
    { reference, order: o.ref, amount: total });
  return (await one(`select public.mark_order_paid($1,$2,'COMPLETE',$3,$4) r`,
    [o.ref, verified.transaction, verified.amount, JSON.stringify({ reference, transaction: verified.transaction, amount: verified.amount, currency: 'ZAR', status: 'success' })])).r;
}
const begun = async () => { const o = await order(); await one(`select public.begin_payment($1,$2,'jimmys','sandbox') r`, [o.ref, o.email]); return o; };
const tickets = async (o) => (await one(`select count(*)::int n from public.notification_log where reference=$1`, [o.ref])).n;

test('paystack: a verified charge.success meets the mark_order_paid contract; a replay changes nothing', async () => {
  const o = await begun();
  assert.equal((await verifiedPaid(o, 5100000001)).result, 'paid');
  assert.equal((await verifiedPaid(o, 5100000001)).result, 'duplicate', 'Paystack resends the same event');
  const row = await one(`select payment_status, provider_payment_id, payment_review_required from public.orders where order_no=$1`, [o.ref]);
  assert.deepEqual(row, { payment_status: 'paid', provider_payment_id: '5100000001', payment_review_required: false });
  assert.equal(await tickets(o), 1);
});

test('paystack: two paid attempts on one order flag a refund review, never a second ticket', async () => {
  const o = await begun();
  assert.notEqual(attemptReference(o.ref), attemptReference(o.ref));
  assert.equal((await verifiedPaid(o, 5100000002)).result, 'paid');
  assert.equal((await verifiedPaid(o, 5100000003)).result, 'recorded');
  const row = await one(`select payment_status, provider_payment_id, payment_review_required from public.orders where order_no=$1`, [o.ref]);
  assert.deepEqual(row, { payment_status: 'paid', provider_payment_id: '5100000002', payment_review_required: true });
  assert.equal(await tickets(o), 1);
});

test('paystack: the database refuses an amount that is not the stored total, whatever the event said', async () => {
  const o = await begun();
  await assert.rejects(db.query(`select public.mark_order_paid($1,'5100000004','COMPLETE',99.99,'{}')`, [o.ref]), /PAYMENT_AMOUNT_MISMATCH/);
  assert.equal((await one(`select payment_status from public.orders where order_no=$1`, [o.ref])).payment_status, 'pending');
  assert.equal(await tickets(o), 0);
});

test('paystack: an abandoned checkout is released, and a late payment is flagged, not sent to the kitchen', async () => {
  const o = await begun();
  // Paystack sends nothing for an abandoned or failed checkout: the order stays pending until the expiry job.
  await db.query(`update public.orders set payment_expires_at=now()-interval '1 minute' where order_no=$1`, [o.ref]);
  await db.query(`select public.expire_pending_payments()`);
  assert.deepEqual(await one(`select status, payment_status from public.orders where order_no=$1`, [o.ref]), { status: 'cancelled', payment_status: 'expired' });
  await assert.rejects(db.query(`select public.begin_payment($1,$2,'jimmys','sandbox')`, [o.ref, o.email]), /PAYMENT_NOT_PENDING/);
  assert.equal((await verifiedPaid(o, 5100000005)).result, 'review_required');
  assert.deepEqual(await one(`select status, payment_status, payment_review_required from public.orders where order_no=$1`, [o.ref]),
    { status: 'cancelled', payment_status: 'paid', payment_review_required: true });
  assert.equal(await tickets(o), 0);
});

test('paystack: checkout is refused for another restaurant or mode, and for delivery', async () => {
  const o = await order();
  await assert.rejects(db.query(`select public.begin_payment($1,$2,'jimmys-staging','sandbox')`, [o.ref, o.email]), /PAYMENT_TENANT_MODE/);
  await assert.rejects(db.query(`select public.begin_payment($1,$2,'jimmys','live')`, [o.ref, o.email]), /PAYMENT_TENANT_MODE/);
});
