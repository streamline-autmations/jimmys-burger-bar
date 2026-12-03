// Database tests: the Restaurant Direct baseline, applied to a throwaway
// Postgres with Jimmy's generated settings and menu, exercised as the roles the
// real site uses. No network, no Supabase project, no Docker.
import assert from 'node:assert/strict';
import { test, before } from 'node:test';
import fs from 'node:fs';
import { createDatabase, fingerprint, asRole, migrationFiles } from './db/harness.mjs';
import { dailyCronUtc, validateTenant, settingsSql, tradingHoursJson } from '../scripts/lib/tenant-settings.mjs';
import { buildCompareSql, currentFingerprint } from '../scripts/db-fingerprint.mjs';

const STAFF_ID = '5a000000-0000-4000-8000-000000000001';
const STRANGER_ID = '5a000000-0000-4000-8000-000000000002';

let db;
// This suite covers the pay-on-collection path every restaurant without payments runs.
// Jimmy's settings switch Paystack on, so the payments rows come out again here; the
// pay-first path is tests/payments.test.mjs and tests/paystack.test.mjs.
const payOnCollection = () => db.exec(`delete from public.app_settings where key like 'payments.%'`);
before(async () => {
  db = await createDatabase({ files: ['supabase/seed/settings.jimmys.sql', 'supabase/seed/menu.jimmys.sql'] });
  await payOnCollection();
  await db.exec(`
    insert into auth.users (id, email) values ('${STAFF_ID}', 'staff@example.com'), ('${STRANGER_ID}', 'stranger@example.com');
    insert into public.staff (user_id, email, role) values ('${STAFF_ID}', 'staff@example.com', 'owner');
  `);
});

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const sastDate = (offsetDays) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg', year: 'numeric', month: '2-digit', day: '2-digit' })
  .format(new Date(Date.now() + offsetDays * 86400000));
const weekday = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();
/** `offset` days from today, moved later past a Sunday: Jimmy's is closed then, and the database refuses it. */
const openDay = (offset) => {
  let days = offset;
  while (weekday(sastDate(days)) === 0) days += 1;
  return sastDate(days);
};
/** The first date at least two days ahead that falls on `day` (0 = Sunday). */
const nextWeekday = (day) => {
  let days = 2;
  while (weekday(sastDate(days)) !== day) days += 1;
  return sastDate(days);
};
const at = (date, hhmm) => new Date(`${date}T${hhmm}:00+02:00`).toISOString();
const tomorrowAt = (hhmm) => at(openDay(1), hhmm);
let contactSeq = 0;
const order = (overrides = {}) => ({
  ref: `JB-TEST${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
  name: 'Test Example',
  // A fresh contact per order, so the per-contact rate limit only trips where a test means it to.
  email: `test${(contactSeq += 1)}@example.com`, phone: `082 100 ${String(contactSeq).padStart(4, '0')}`,
  type: 'collection', time: tomorrowAt('18:00'), total: 200,
  items: [{ name: 'Beef Burger', qty: 2, unit_price: 100 }],
  ...overrides,
});
const createOrder = (o) => db.query(
  `select * from public.create_order($1, $2, $3, $4, $5, null, null, null, $6, $7, false, $8::jsonb)`,
  [o.ref, o.name, o.email, o.phone, o.type, o.time, o.total, JSON.stringify(o.items)],
);

// ---------------------------------------------------------------------------
// The baseline matches the committed snapshot of Jimmy's live project.
// ---------------------------------------------------------------------------

test('migrations match the committed snapshot (run npm run db:fingerprint after changing a migration)', async () => {
  const actual = await currentFingerprint();
  const committed = JSON.parse(fs.readFileSync('supabase/snapshot/baseline.fingerprint.json', 'utf8'));
  assert.deepEqual(actual, committed);
  assert.equal(fs.readFileSync('supabase/snapshot/compare.sql', 'utf8'), buildCompareSql(committed), 'compare.sql is stale');
});

test('the fingerprint notices drift that keeps definitions identical', async () => {
  const drifted = await createDatabase();
  const before = await fingerprint(drifted);
  await drifted.exec(`
    alter table public.bookings disable trigger bookings_throttle;
    alter table public.customers force row level security;
    grant select (email) on table public.customers to anon;
  `);
  const after = await fingerprint(drifted);
  const changed = after.filter((row, index) => row.fingerprint !== before[index].fingerprint).map((row) => `${row.kind} ${row.name}`);
  assert.ok(changed.includes('trigger bookings.bookings_throttle'), 'disabled trigger');
  assert.ok(changed.includes('table customers'), 'forced RLS');
  assert.ok(changed.includes('column_grant customers anon'), 'column grant');
});

test('generated seed files apply cleanly, twice', async () => {
  await db.exec(fs.readFileSync('supabase/seed/settings.jimmys.sql', 'utf8'));
  await db.exec(fs.readFileSync('supabase/seed/menu.jimmys.sql', 'utf8'));
  const jobs = (await db.query(`select schedule, command from cron.job where jobname='restaurant-direct-review-requests'`)).rows;
  assert.deepEqual(jobs, [{ schedule: '0 18 * * *', command: 'select public.send_review_requests()' }], 'exactly one review job');
  assert.equal((await one(`select value from public.app_settings where key = 'timezone'`)).value, 'Africa/Johannesburg');
  assert.ok((await one(`select count(*)::int n from public.menu_items where available`)).n >= 40);
  assert.equal((await one(`select value from public.app_settings where key = 'payments.provider'`)).value, 'paystack');
  await payOnCollection();
});

// ---------------------------------------------------------------------------
// Access. The anon key ships in every browser, so this is the real boundary.
// ---------------------------------------------------------------------------

test('the public can request a booking and nothing else directly', async () => {
  await asRole(db, 'anon', async () => {
    await db.query(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time)
      values ('Anon Example', 'anon@example.com', '082 000 0002', 2, '${openDay(2)}', '19:00')`);
    for (const table of ['bookings', 'orders', 'order_items', 'customers', 'staff', 'app_settings', 'menu_items', 'notification_log']) {
      await db.exec('savepoint probe');
      await assert.rejects(db.query(`select * from public.${table} limit 1`), /permission denied/, `anon must not read ${table}`);
      await db.exec('rollback to savepoint probe');
    }
    await db.exec('savepoint probe');
    await assert.rejects(db.query(`insert into public.orders (order_no, customer_name, email, phone, order_type, total) values ('X', 'X', 'x@example.com', '1', 'collection', 1)`), /permission denied/);
    await db.exec('rollback to savepoint probe');
  });
});

test('the public cannot call internal functions', async () => {
  await asRole(db, 'anon', async () => {
    for (const call of [`public.setting('timezone')`, `public.upsert_customer('a', 'a@example.com', '1', false)`, `public.send_review_requests()`, `public.normalise_phone('1')`, `public.set_updated_at()`, `public.sanitise_booking_insert()`]) {
      await db.exec('savepoint probe');
      await assert.rejects(db.query(`select ${call}`), /permission denied/, call);
      await db.exec('rollback to savepoint probe');
    }
  });
});

test('signed-in non-staff see nothing; staff see everything', async () => {
  await createOrder(order());
  const count = () => one(`select (select count(*) from public.orders)::int orders, (select count(*) from public.customers)::int customers`);
  const stranger = await asRole(db, 'authenticated', count, { userId: STRANGER_ID });
  assert.deepEqual(stranger, { orders: 0, customers: 0 });
  const staff = await asRole(db, 'authenticated', count, { userId: STAFF_ID });
  assert.ok(staff.orders >= 1 && staff.customers >= 1);
});

// ---------------------------------------------------------------------------
// Orders: the server is the price authority and a retry is not a second order.
// ---------------------------------------------------------------------------

test('an order is priced from the menu, linked to a guest and queued for notification', async () => {
  const o = order({ items: [{ name: 'Beef Burger', qty: 2, unit_price: 100 }, { name: 'Coke', qty: 1, unit_price: 22 }], total: 222 });
  const asPublic = await asRole(db, 'anon', async () => (await createOrder({ ...o, ref: `${o.ref}X` })).rows[0]);
  assert.ok(asPublic.id, 'the public can place an order through create_order');

  const placed = (await createOrder(o)).rows[0];
  const row = await one(`select total, customer_id, status from public.orders where id = $1`, [placed.id]);
  assert.equal(Number(row.total), 222);
  assert.equal(row.status, 'new');
  assert.ok(row.customer_id);
  const queued = await one(`select q.url, q.body from public.notification_log l join net.http_request_queue q on q.id = l.request_id where l.reference = $1`, [o.ref]);
  assert.match(queued.url, /jimmys-order$/);
  assert.equal(queued.body.items.length, 2);

  const retry = (await createOrder(o)).rows[0];
  assert.equal(retry.id, placed.id, 'same reference and email returns the existing order');
  assert.equal((await one(`select count(*)::int n from public.notification_log where reference = $1`, [o.ref])).n, 1, 'no second notification');
});

test('orders the menu does not allow are refused', async () => {
  const refused = async (o, pattern, label) => {
    await db.exec('savepoint probe');
    await assert.rejects(createOrder(order(o)), pattern, label);
    await db.exec('rollback to savepoint probe');
  };
  await db.exec('begin');
  try {
    await refused({ items: [{ name: 'Beef Burger', qty: 2, unit_price: 0.01 }], total: 0.02 }, /menu price changed/, 'underpriced');
    await refused({ items: [{ name: 'Free Lobster', qty: 1, unit_price: 10 }], total: 10 }, /menu item unavailable/, 'invented item');
    await refused({ items: [{ name: 'Windhoek Draught', qty: 1, unit_price: 40 }], total: 40 }, /menu item unavailable/, 'alcohol is listed only on the drinks board');
    await refused({ items: [{ name: 'Breakfast Bun', qty: 1, unit_price: 70 }], total: 70 }, /not served at that time/, 'breakfast in the evening');
    await refused({ total: 199.99 }, /does not match/, 'total a cent short');
    await refused({ time: new Date(Date.now() - 3600000).toISOString() }, /in the past/, 'past time');
    await refused({ items: [] , total: 0 }, /at least one item/, 'empty');
  } finally {
    await db.exec('rollback');
  }
  const breakfast = await createOrder(order({ items: [{ name: 'Breakfast Bun', qty: 1, unit_price: 70 }], total: 70, time: tomorrowAt('10:00') }));
  assert.ok(breakfast.rows[0].id, 'breakfast before 12:00 is fine');
});

test('staff move orders one stage at a time', async () => {
  const placed = (await createOrder(order())).rows[0];
  await asRole(db, 'authenticated', async () => {
    await db.exec('savepoint probe');
    await assert.rejects(db.query(`update public.orders set status = 'completed' where id = $1`, [placed.id]), /illegal order status transition/);
    await db.exec('rollback to savepoint probe');
    for (const status of ['accepted', 'preparing', 'ready', 'completed']) {
      const result = await db.query(`update public.orders set status = $2 where id = $1 and status <> $2 returning status`, [placed.id, status]);
      assert.equal(result.rows[0]?.status, status);
    }
    assert.ok((await one(`select completed_at from public.orders where id = $1`, [placed.id])).completed_at);
    await db.exec('savepoint probe');
    await assert.rejects(db.query(`update public.orders set status = 'new' where id = $1`, [placed.id]), /illegal/);
    await db.exec('rollback to savepoint probe');
  }, { userId: STAFF_ID });
});

// ---------------------------------------------------------------------------
// Guests, lookup, throttling and reviews.
// ---------------------------------------------------------------------------

test('a returning guest with a new email is recognised by phone in any format', async () => {
  const first = (await createOrder(order({ email: 'guest.one@example.com', phone: '083 111 2222' }))).rows[0];
  const second = (await createOrder(order({ email: 'guest.new@example.com', phone: '+27 83 111 2222' }))).rows[0];
  const ids = (await db.query(`select customer_id from public.orders where id in ($1, $2)`, [first.id, second.id])).rows.map((r) => r.customer_id);
  assert.equal(ids[0], ids[1]);
});

test('a guest can check a request with the reference and their own contact only', async () => {
  const o = order({ email: 'lookup@example.com', phone: '084 555 6666' });
  await createOrder(o);
  const lookup = (contact) => asRole(db, 'anon', async () => (await one(`select public.lookup_request($1, $2) r`, [o.ref.toLowerCase(), contact])).r);
  assert.equal((await lookup('LOOKUP@example.com')).status, 'new');
  assert.equal((await lookup('+27 84 555 6666')).kind, 'order');
  assert.equal(await lookup('+44 84 555 6666'), null, 'same digits, different country');
  assert.equal(await lookup('someone@example.com'), null);
  assert.ok(!('email' in (await lookup('lookup@example.com'))), 'returns no contact details');
});

test('only staff can accept an order with an ETA, once, and the guest sees it', async () => {
  const o = order({ email: 'eta@example.com' });
  const { id } = (await createOrder(o)).rows[0];
  const eta = tomorrowAt('18:20');
  const accept = (userId) => asRole(db, 'authenticated', async () =>
    (await db.query(`update public.orders set status = 'accepted', eta = $2 where id = $1 and status = 'new' returning id`, [id, eta])).rows.length,
  { userId });
  assert.equal(await accept(STRANGER_ID), 0, 'a signed-in non-staff user moves nothing');
  await db.exec('begin');
  try {
    await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [STAFF_ID]);
    await db.exec('set local role authenticated');
    const first = await db.query(`update public.orders set status = 'accepted', eta = $2 where id = $1 and status = 'new' returning id`, [id, eta]);
    const second = await db.query(`update public.orders set status = 'accepted', eta = now() where id = $1 and status = 'new' returning id`, [id]);
    assert.equal(first.rows.length, 1);
    assert.equal(second.rows.length, 0, 'the second screen loses the compare-and-set');
    await db.exec('set local role anon');
    const seen = (await one(`select public.lookup_request($1, $2) r`, [o.ref, o.email])).r;
    assert.equal(new Date(seen.eta).toISOString(), eta);
  } finally {
    await db.exec('rollback');
  }
});

test('a failing or timed-out live signal never loses the order', async () => {
  await db.exec('begin');
  try {
    // Stand-in for Supabase's realtime.send, failing the way a statement timeout does.
    await db.exec(`create schema realtime;
      create function realtime.send(jsonb, text, text, boolean) returns void language plpgsql as $$
      begin raise exception using errcode = 'query_canceled'; end $$;`);
    const placed = (await createOrder(order({ email: 'signal@example.com' }))).rows[0];
    assert.ok(placed.id, 'the order is saved');
    await db.query(`update public.orders set status = 'accepted' where id = $1`, [placed.id]);
  } finally {
    await db.exec('rollback');
  }
});

test('booking spam from one contact is throttled', async () => {
  await asRole(db, 'anon', async () => {
    const insert = () => db.query(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time)
      values ('Spam Example', 'spam@example.com', '082 999 0000', 2, '${openDay(3)}', '19:00')`);
    for (let i = 0; i < 3; i += 1) await insert();
    await assert.rejects(insert(), /too many booking requests/);
  });
});

test('the nightly job sends one review request per completed order', async () => {
  const placed = (await createOrder(order({ email: 'review@example.com' }))).rows[0];
  await db.query(`update public.orders set status = 'completed', completed_at = now() where id = $1`, [placed.id]);
  const sent = async () => (await one(`select count(*)::int n from public.notification_email_queue where event_key = 'review.order' and subject_id = $1`, [placed.id])).n;
  await db.query(`select public.send_review_requests()`);
  assert.equal(await sent(), 1);
  await db.query(`select public.send_review_requests()`);
  assert.equal(await sent(), 1, 'never twice');
});

test('an order completed after the nightly run is asked the next night, and old ones never', async () => {
  const late = (await createOrder(order({ email: 'late-review@example.com' }))).rows[0];
  const old = (await createOrder(order({ email: 'old-review@example.com' }))).rows[0];
  await db.query(`update public.orders set status = 'completed' where id = any($1)`, [[late.id, old.id]]);
  // 21:00 last night, after the 20:00 run; and three days ago, long past.
  await db.query(`update public.orders set completed_at = now() - interval '23 hours' where id = $1`, [late.id]);
  await db.query(`update public.orders set completed_at = now() - interval '3 days' where id = $1`, [old.id]);
  await db.query(`select public.send_review_requests()`);
  const asked = async (id) => (await one(`select review_sent_at is not null as asked from public.orders where id = $1`, [id])).asked;
  assert.equal(await asked(late.id), true, 'late order is asked');
  assert.equal(await asked(old.id), false, 'an order older than 48 hours is left alone');
});

test('a booking review waits two hours after the booking, in the restaurant\'s time', async () => {
  const booked = await one(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time)
    values ('Review Booking', 'booking-review@example.com', '082 500 0001', 2, '${openDay(2)}', '19:00') returning id`);
  await db.query(`update public.bookings set status = 'confirmed' where id = $1`, [booked.id]);
  // Two and a half hours ago, local. Read as UTC it would still be in the future.
  await db.query(`update public.bookings set
      booking_date = ((now() - interval '150 minutes') at time zone 'Africa/Johannesburg')::date,
      booking_time = ((now() - interval '150 minutes') at time zone 'Africa/Johannesburg')::time
    where id = $1`, [booked.id]);
  await db.query(`select public.send_review_requests()`);
  assert.equal((await one(`select review_sent_at is not null as asked from public.bookings where id = $1`, [booked.id])).asked, true);
});

// ---------------------------------------------------------------------------
// Trading hours (migration 20260929120000): nothing is accepted while closed.
// ---------------------------------------------------------------------------

test('orders and bookings are refused outside trading hours', async () => {
  const sunday = nextWeekday(0);
  const monday = nextWeekday(1);
  const friday = nextWeekday(5);
  const refusedOrder = (time, why) => assert.rejects(createOrder(order({ time })), /outside trading hours/, why);
  await refusedOrder(at(sunday, '12:00'), 'closed on Sunday');
  await refusedOrder(at(monday, '08:45'), 'before opening');
  await refusedOrder(at(monday, '20:00'), 'closing time itself');
  assert.ok((await createOrder(order({ time: at(monday, '19:45') }))).rows[0].id, 'just before closing');
  assert.ok((await createOrder(order({ time: at(friday, '23:45') }))).rows[0].id, 'a midnight close includes 23:45');

  await asRole(db, 'anon', async () => {
    const book = (date, time) => db.query(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time)
      values ('Hours Example', 'hours${date}${time}@example.com', '082 600 ${time.replace(':', '')}', 2, $1, $2)`, [date, time]);
    for (const [date, time, why] of [[sunday, '12:00', 'Sunday'], [monday, '20:00', 'closing time'], [monday, '07:30', 'before opening']]) {
      await db.exec('savepoint probe');
      await assert.rejects(book(date, time), /outside trading hours/, why);
      await db.exec('rollback to savepoint probe');
    }
    await book(monday, '19:30');
  });
});

test('dated exceptions open or close a day, and a missing setting refuses nothing', async () => {
  const sunday = nextWeekday(0);
  const monday = nextWeekday(1);
  await db.exec('begin');
  try {
    await db.query(`update public.app_settings set value = jsonb_set(value::jsonb, '{exceptions}', $1::jsonb)::text where key = 'trading_hours'`,
      [JSON.stringify({ [sunday]: ['09:00', '14:00'], [monday]: null })]);
    assert.ok((await createOrder(order({ time: at(sunday, '12:00') }))).rows[0].id, 'a special Sunday opening');
    await db.exec('savepoint probe');
    await assert.rejects(createOrder(order({ time: at(sunday, '15:00') })), /outside trading hours/, 'after the special closing');
    await db.exec('rollback to savepoint probe');
    await assert.rejects(createOrder(order({ time: at(monday, '12:00') })), /outside trading hours/, 'a closure on a normal day');
    await db.exec('rollback to savepoint probe');
    await db.query(`delete from public.app_settings where key = 'trading_hours'`);
    assert.ok((await createOrder(order({ time: at(sunday, '18:00') }))).rows[0].id, 'no setting: nothing refused');
  } finally {
    await db.exec('rollback');
  }
});

test('trading hours come from the tenant config, with a midnight close', () => {
  const { json, problems } = tradingHoursJson({
    hours: [{ days: [1, 2, 3, 4, 5], label: 'Weekdays', open: '09:00', close: '00:00' }, { days: [6], label: 'Sat', open: '10:00', close: '14:00' }, { days: [0], label: 'Sun' }],
    closures: [{ date: '2026-12-25' }, { date: '2026-12-27', open: '09:00', close: '12:00' }],
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(JSON.parse(json), {
    weekly: { 0: null, 1: ['09:00', '24:00'], 2: ['09:00', '24:00'], 3: ['09:00', '24:00'], 4: ['09:00', '24:00'], 5: ['09:00', '24:00'], 6: ['10:00', '14:00'] },
    exceptions: { '2026-12-25': null, '2026-12-27': ['09:00', '12:00'] },
  });
  assert.equal(tradingHoursJson({ hours: [{ days: [1], label: 'Mon', open: '9:00', close: '17:00' }, { days: [2], label: 'Tue', open: '09:00', close: '17:00' }] }).problems.length, 1, 'unpadded time');
  assert.equal(tradingHoursJson({ hours: [{ days: [0], label: 'Sun' }] }).problems.length, 1, 'never open');
});

// ---------------------------------------------------------------------------
// Tenant settings generation.
// ---------------------------------------------------------------------------

test('review schedules convert to UTC and flag daylight-saving zones', () => {
  assert.deepEqual(dailyCronUtc('20:00', 'Africa/Johannesburg'), { expression: '0 18 * * *', observesDst: false });
  assert.deepEqual(dailyCronUtc('01:30', 'Africa/Johannesburg'), { expression: '30 23 * * *', observesDst: false });
  assert.equal(dailyCronUtc('20:00', 'Europe/London').observesDst, true);
  assert.equal(dailyCronUtc('20:00', 'Asia/Dubai').expression, '0 16 * * *');
});

test('tenant infrastructure files are validated before any SQL is written', () => {
  const config = { slug: 'newplace', timezone: 'Africa/Johannesburg', venue: { hours: [{ days: [1, 2, 3, 4, 5], label: 'Weekdays', open: '09:00', close: '17:00' }] } };
  const good = { slug: 'newplace', supabaseProjectRef: 'abcdefghijklmnopqrst', phoneCountryCode: '27', webhooks: { order: 'https://n8n.example.com/a', booking: null, review: null }, reviewRequests: { localTime: null } };
  assert.deepEqual(validateTenant(good, config), []);
  assert.match(settingsSql(good, config), /delete from public\.app_settings where key in \('webhook\.booking', 'webhook\.review', 'booking\.floor'\)/);
  assert.match(settingsSql(good, config), /Review requests are switched off/);
  const bad = { ...good, phoneCountryCode: '+27', webhooks: { order: 'http://PLACEHOLDER', booking: null, review: null }, reviewRequests: { localTime: '20:00' } };
  assert.equal(validateTenant(bad, config).length, 3);
});

// ---------------------------------------------------------------------------
// Hardening (migration 20260915130000): what the public can write, and how often.
// ---------------------------------------------------------------------------

test('the public cannot forge a confirmed or back-dated booking', async () => {
  await asRole(db, 'anon', async () => {
    await db.exec('savepoint probe');
    await assert.rejects(db.query(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time, status)
      values ('Forge Example', 'forge@example.com', '082 300 0001', 2, '${openDay(2)}', '19:00', 'confirmed')`), /permission denied/, 'status');
    await db.exec('rollback to savepoint probe');
    await assert.rejects(db.query(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time, created_at)
      values ('Forge Example', 'forge@example.com', '082 300 0001', 2, '${openDay(2)}', '19:00', now() - interval '1 day')`), /permission denied/, 'created_at');
    await db.exec('rollback to savepoint probe');
  });
});

test('booking requests outside what the form allows are refused', async () => {
  const bad = [
    `9999, '${openDay(2)}'`,
    `2, '${openDay(-5)}'`,
    `2, '${openDay(400)}'`,
  ];
  await asRole(db, 'anon', async () => {
    for (const values of bad) {
      await db.exec('savepoint probe');
      await assert.rejects(db.query(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time)
        values ('Bounds Example', 'bounds@example.com', '082 300 0002', ${values}, '19:00')`), /invalid booking request/, values);
      await db.exec('rollback to savepoint probe');
    }
  });
  const staffInsert = await asRole(db, 'postgres', async () => (await one(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time, status)
    values ('Import Example', 'import@example.com', '082 300 0003', 2, '${openDay(2)}', '19:00', 'confirmed') returning status`)).status);
  assert.equal(staffInsert, 'confirmed', 'the project owner can still import confirmed bookings');
});

test('the public can name an occasion, bounded, and it reaches the booking webhook', async () => {
  await asRole(db, 'anon', async () => {
    const ref = crypto.randomUUID();
    await db.query(`insert into public.bookings (id, name, email, phone, guests, booking_date, booking_time, occasion)
      values ($1, 'Occasion Example', 'occasion@example.com', '082 300 0010', 6, '${openDay(3)}', '19:00', 'Birthday')`, [ref]);
    await db.exec('savepoint probe');
    await assert.rejects(db.query(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time, occasion)
      values ('Long Example', 'long@example.com', '082 300 0011', 2, '${openDay(3)}', '19:00', $1)`, ['x'.repeat(61)]), /invalid booking request/, 'over 60');
    await db.exec('rollback to savepoint probe');
    await assert.rejects(db.query(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time, occasion, status)
      values ('Forge Example', 'forge2@example.com', '082 300 0012', 2, '${openDay(3)}', '19:00', 'Birthday', 'confirmed')`), /permission denied/, 'status');
    await db.exec('rollback to savepoint probe');
    // asRole rolls back on exit, so read the saved row in the same transaction.
    await db.exec('reset role');
    assert.deepEqual(await one(`select occasion, status from public.bookings where id = $1`, [ref]), { occasion: 'Birthday', status: 'pending' });
    const queued = await one(`select q.body from public.notification_log l join net.http_request_queue q on q.id = l.request_id where l.reference = $1`, [ref]);
    assert.equal(queued.body.occasion, 'Birthday');
  });
  // The column check holds even for the owner, whom the sanitiser trusts.
  await assert.rejects(asRole(db, 'postgres', () => db.query(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time, occasion)
    values ('Owner Example', 'owner@example.com', '082 300 0013', 2, '${openDay(3)}', '19:00', $1)`, ['x'.repeat(61)])), /bookings_occasion_length/);
});

// ---------------------------------------------------------------------------
// Table picker: a guest's pick is a request; confirmed bookings hold tables for 2 hours.
// ---------------------------------------------------------------------------

test('a guest may ask for a table that seats the party, and never assigns one', async () => {
  const day = openDay(4);
  await asRole(db, 'anon', async () => {
    const ref = crypto.randomUUID();
    await db.query(`insert into public.bookings (id, name, email, phone, guests, booking_date, booking_time, requested_table)
      values ($1, 'Table Example', 'table1@example.com', '082 400 0001', 4, $2, '19:00', 'T5')`, [ref, day]);
    for (const [guests, table, why] of [[5, 'T5', 'T5 seats 4'], [2, 'T99', 'not on the plan']]) {
      await db.exec('savepoint probe');
      await assert.rejects(db.query(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time, requested_table)
        values ('Refused Example', 'table2@example.com', '082 400 0002', $1, $2, '19:00', $3)`, [guests, day, table]), /invalid table request/, why);
      await db.exec('rollback to savepoint probe');
    }
    await db.exec('savepoint probe');
    await assert.rejects(db.query(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time, tables)
      values ('Forge Example', 'table3@example.com', '082 400 0003', 2, $1, '19:00', '{T6}')`, [day]), /permission denied/, 'anon cannot send tables');
    await db.exec('rollback to savepoint probe');
    await db.exec('reset role');
    assert.deepEqual(await one(`select requested_table, tables, status from public.bookings where id = $1`, [ref]), { requested_table: 'T5', tables: [], status: 'pending' });
    const webhook = await one(`select q.body from public.notification_log l join net.http_request_queue q on q.id = l.request_id where l.reference = $1`, [ref]);
    assert.equal(webhook.body.table, 'T5');
  });
});

test('booking status emails carry the assigned tables and occasion', async () => {
  await asRole(db, 'postgres', async () => {
    const { id } = await one(`insert into public.bookings (name, email, phone, guests, booking_date, booking_time, requested_table, occasion)
      values ('Email Example', 'tablemail@example.com', '082 400 0004', 4, $1, '18:00', 'T7', 'Birthday') returning id`, [openDay(4)]);
    await db.query(`update public.bookings set status = 'confirmed', tables = '{T5,T6}' where id = $1`, [id]);
    await db.query(`update public.bookings set status = 'cancelled' where id = $1`, [id]);
    for (const kind of ['booking.confirmed', 'booking.cancelled']) {
      const { event } = await one(`select event from public.notification_email_queue where subject_id = $1 and event_key = $2`, [id, kind]);
      assert.equal(event.kind, kind);
      assert.deepEqual(event.booking.tables, ['T5', 'T6']);
      assert.equal(event.booking.occasion, 'Birthday');
    }
  });
});

test('confirmed bookings lock their tables for two hours, and only staff assign them', async () => {
  const day = nextWeekday(5); // Friday: open until midnight, so a 20:00 booking is valid
  const ids = [];
  await db.exec('begin');
  try {
    for (const [n, time] of [[1, '18:00'], [2, '19:30'], [3, '20:00'], [4, '18:30']]) {
      const id = crypto.randomUUID();
      ids.push(id);
      await db.query(`insert into public.bookings (id, name, email, phone, guests, booking_date, booking_time)
        values ($1, 'Lock Example', $2, $3, 4, $4, $5)`, [id, `lock${n}@example.com`, `082 410 000${n}`, day, time]);
    }
    const [first, overlap, touching, other] = ids;
    await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [STAFF_ID]);
    await db.exec('set local role authenticated');
    const update = (sql, params) => db.query(sql, params);

    await update(`update public.bookings set status = 'confirmed', tables = '{T5,T6}' where id = $1`, [first]);
    await db.exec('savepoint probe');
    await assert.rejects(update(`update public.bookings set status = 'confirmed', tables = '{T6}' where id = $1`, [overlap]), /table already booked: T6/, '19:30 is inside 18:00 + 2h');
    await db.exec('rollback to savepoint probe');
    await assert.rejects(update(`update public.bookings set tables = '{T99}' where id = $1`, [other]), /unknown table/);
    await db.exec('rollback to savepoint probe');
    await assert.rejects(update(`update public.bookings set tables = '{T7,T7}' where id = $1`, [other]), /unknown table/, 'duplicates');
    await db.exec('rollback to savepoint probe');
    // A pending booking may name a held table: only confirming locks.
    await update(`update public.bookings set tables = '{T6}' where id = $1`, [overlap]);
    await db.exec('savepoint probe');
    await assert.rejects(update(`update public.bookings set status = 'confirmed' where id = $1`, [overlap]), /table already booked: T6/, 'confirming with tables already set');
    await db.exec('rollback to savepoint probe');
    // 20:00 starts exactly when the 18:00 hold ends, so T6 is free again.
    await update(`update public.bookings set status = 'confirmed', tables = '{T6}' where id = $1`, [touching]);
    // Re-seating a confirmed booking onto a held table is refused too.
    await update(`update public.bookings set status = 'confirmed', tables = '{T7}' where id = $1`, [other]);
    await db.exec('savepoint probe');
    await assert.rejects(update(`update public.bookings set tables = '{T5}' where id = $1`, [other]), /table already booked: T5/);
    await db.exec('rollback to savepoint probe');

    // A real anonymous caller has no user id.
    await db.query(`select set_config('request.jwt.claim.sub', '', true)`);
    await db.exec('set local role anon');
    const locked = async (time, exclude = null) => (await one(`select public.locked_tables($1, $2, $3) as t`, [day, time, exclude])).t;
    assert.deepEqual(await locked('19:00'), ['T5', 'T6', 'T7'], 'ids only, every booking in reach');
    assert.deepEqual(await locked('16:00'), [], '16:00 + 2h only touches 18:00');
    assert.deepEqual(await locked('21:30'), ['T6'], 'the 20:00 booking holds T6 until 22:00');
    assert.deepEqual(await locked('19:00', first), ['T5', 'T6', 'T7'], 'the public cannot exclude a booking: a reference would reveal its tables');
    await db.exec('savepoint probe');
    await assert.rejects(db.query(`select tables from public.bookings`), /permission denied/, 'the public still cannot read bookings');
    await db.exec('rollback to savepoint probe');
    await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [STAFF_ID]);
    await db.exec('set local role authenticated');
    assert.deepEqual(await locked('19:00', first), ['T6', 'T7'], 'staff can leave out the booking they are editing');
  } finally {
    await db.exec('rollback');
  }
  // Cancelling frees the table.
  await db.exec('begin');
  try {
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    await db.query(`insert into public.bookings (id, name, email, phone, guests, booking_date, booking_time, status)
      values ($1, 'Cancel Example', 'cancel1@example.com', '082 420 0001', 2, $3, '12:00', 'pending'),
             ($2, 'Cancel Example', 'cancel2@example.com', '082 420 0002', 2, $3, '12:30', 'pending')`, [a, b, day]);
    await db.query(`update public.bookings set status = 'confirmed', tables = '{T11}' where id = $1`, [a]);
    await db.query(`update public.bookings set status = 'cancelled' where id = $1`, [a]);
    await db.query(`update public.bookings set status = 'confirmed', tables = '{T11}' where id = $1`, [b]);
  } finally {
    await db.exec('rollback');
  }
});

// ---------------------------------------------------------------------------
// Extras ("Extra Bacon") are priced by the server, like dishes.
// ---------------------------------------------------------------------------

const BACON = { name: 'Extra Bacon', price: 25 };
const EGG = { name: 'Extra Egg', price: 20 };
const withExtras = (extras, extra = {}) => order({ items: [{ name: 'Beef Burger', qty: 2, unit_price: 100, extras }], total: 2 * (100 + extras.reduce((sum, e) => sum + e.price, 0)), ...extra });

test('an extra is accepted at the database price and charged on every unit', async () => {
  await db.exec(fs.readFileSync('supabase/seed/menu.jimmys-staging.sql', 'utf8'));
  const o = withExtras([BACON, EGG]);
  const placed = (await createOrder(o)).rows[0];
  assert.equal(Number((await one(`select total from public.orders where id = $1`, [placed.id])).total), 290, '2 x (100 + 25 + 20)');
  const line = await one(`select unit_price, extras from public.order_items where order_id = $1`, [placed.id]);
  assert.equal(Number(line.unit_price), 100, 'unit_price stays the dish price');
  assert.deepEqual(line.extras, [BACON, EGG]);
  const queued = await one(`select q.body from public.notification_log l join net.http_request_queue q on q.id = l.request_id where l.reference = $1`, [o.ref]);
  assert.deepEqual(queued.body.items[0].extras, [BACON, EGG], 'the order webhook carries the extras');
  assert.equal(Number(queued.body.total), 290);

  const plain = (await createOrder(order())).rows[0];
  assert.deepEqual((await one(`select extras from public.order_items where order_id = $1`, [plain.id])).extras, [], 'a dish without extras stores none');
});

test('extras the database does not allow are refused', async () => {
  await db.exec(fs.readFileSync('supabase/seed/menu.jimmys-staging.sql', 'utf8'));
  const refused = async (o, pattern, label) => {
    await db.exec('savepoint probe');
    await assert.rejects(createOrder(o), pattern, label);
    await db.exec('rollback to savepoint probe');
  };
  await db.exec('begin');
  try {
    await refused(withExtras([{ name: 'Extra Bacon', price: 0.01 }]), /extra price changed/, 'a R0.01 extra');
    await refused(withExtras([{ name: 'Extra Bacon' }]), /extra price changed/, 'an extra with no price');
    await refused(withExtras([{ name: 'Extra Bacon', price: '25' }]), /extra price changed/, 'a price sent as text');
    await refused(withExtras([{ name: 'Extra Lobster', price: 10 }]), /extra unavailable/, 'an invented extra');
    await refused(order({ items: [{ name: 'Coke', qty: 1, unit_price: 22, extras: [BACON] }], total: 47 }), /extra unavailable/, 'an extra on a dish that offers none');
    await refused(order({ items: [{ name: '200g Rump Steak', qty: 1, unit_price: 140, extras: [BACON] }], total: 165 }), /extra unavailable/, 'a burger extra on a steak');
    await refused(withExtras([BACON, BACON], { total: 250 }), /extra repeated/, 'the same extra twice');
    await refused(order({ items: [{ name: 'Beef Burger', qty: 1, unit_price: 100, extras: 'Extra Bacon' }], total: 125 }), /invalid extras/, 'extras that are not a list');
    await refused(order({ items: [{ name: 'Beef Burger', qty: 2, unit_price: 100, extras: [BACON] }], total: 200 }), /does not match/, 'extras left out of the total');
    await refused(order({ items: [{ name: 'Beef Burger', qty: 2, unit_price: 100, extras: [BACON] }], total: 225 }), /does not match/, 'extras charged once instead of per unit');
    await db.exec("update public.menu_items set available = false where name = 'Extra Bacon'");
    await refused(withExtras([BACON]), /extra unavailable/, 'a sold-out board extra');
  } finally {
    await db.exec('rollback');
  }
});

test('a retry with extras is a no-op, and the guest and staff see the extras', async () => {
  await db.exec(fs.readFileSync('supabase/seed/menu.jimmys-staging.sql', 'utf8'));
  const o = withExtras([BACON]);
  const first = (await createOrder(o)).rows[0];
  const again = (await createOrder(o)).rows[0];
  assert.equal(again.id, first.id, 'same reference and email returns the existing order');
  assert.equal((await one(`select count(*)::int n from public.order_items where order_id = $1`, [first.id])).n, 1, 'no second set of lines');
  assert.equal(Number((await one(`select total from public.orders where id = $1`, [first.id])).total), 250);
  assert.equal((await one(`select count(*)::int n from public.notification_log where reference = $1`, [o.ref])).n, 1, 'no second notification');

  const tracked = (await one(`select public.lookup_request($1, $2) r`, [o.ref, o.email])).r;
  assert.deepEqual(tracked.items, [{ name: 'Beef Burger', qty: 2, extras: [BACON] }]);
  const staffSees = await asRole(db, 'authenticated', async () => (await one(`select extras from public.order_items where order_id = $1`, [first.id])).extras, { userId: STAFF_ID });
  assert.deepEqual(staffSees, [BACON]);
});

test('legacy Jimmy’s accepts a plain order before the extras migrations and upgrades without payment functions', async () => {
  const bare = await createDatabase({
    baseline: false,
    files: [migrationFiles()[0], 'supabase/seed/menu.jimmys.sql'],
  });
  try {
    const plain = order();
    await bare.query(`select * from public.create_order($1,$2,$3,$4,'collection',null,null,null,$5,$6,false,$7::jsonb)`,
      [plain.ref, plain.name, plain.email, plain.phone, plain.time, plain.total, JSON.stringify(plain.items)]);
    for (const file of [
      'supabase/migrations/20261120120000_order_extras.sql',
      'supabase/migrations/20261120130000_extra_availability.sql',
    ]) {
      await bare.exec(fs.readFileSync(file, 'utf8'));
    }
    await bare.exec(fs.readFileSync('supabase/seed/menu.jimmys-staging.sql', 'utf8'));
    const o = withExtras([BACON]);
    const placed = (await bare.query(`select * from public.create_order($1,$2,$3,$4,'collection',null,null,null,$5,$6,false,$7::jsonb)`,
      [o.ref, o.name, o.email, o.phone, o.time, o.total, JSON.stringify(o.items)])).rows[0];
    assert.equal(Number((await bare.query(`select total from public.orders where id = $1`, [placed.id])).rows[0].total), 250);
    await assert.rejects(bare.query(`select * from public.create_order($1,$2,$3,$4,'collection',null,null,null,$5,$6,false,$7::jsonb)`,
      ['JB-BARE0001', o.name, 'bare@example.com', o.phone, o.time, 2, JSON.stringify([{ name: 'Beef Burger', qty: 2, unit_price: 100, extras: [{ name: 'Extra Bacon', price: 0.01 }] }])]), /extra price changed/);
  } finally {
    await bare.close();
  }
});

test('orders are rate limited per contact, and a retry is never throttled', async () => {
  const contact = { email: 'rush@example.com', phone: '082 400 0001' };
  const placed = [];
  for (let i = 0; i < 5; i += 1) placed.push(order(contact));
  for (const o of placed) await createOrder(o);
  // Outside a transaction a failed call rolls itself back.
  await assert.rejects(createOrder(order(contact)), /too many orders from this contact/);
  const retry = (await createOrder(placed[0])).rows[0];
  assert.ok(retry.id, 'retrying an order that already landed still returns it');
});

test('future objects in public start closed to the public', async () => {
  const fresh = await createDatabase();
  await fresh.exec(`create table public.later_table (id int); create function public.later_fn() returns int language sql as 'select 1';`);
  const grants = (await fresh.query(`select has_table_privilege('anon', 'public.later_table', 'SELECT') t,
    has_function_privilege('anon', 'public.later_fn()', 'EXECUTE') f`)).rows[0];
  assert.deepEqual(grants, { t: false, f: false });
});

test('the health check passes its security rows on a correctly built project', async () => {
  const rows = (await db.query(fs.readFileSync('supabase/verify.sql', 'utf8'))).rows;
  const byName = Object.fromEntries(rows.map((row) => [row.check_name, row]));
  for (const name of [
    'timezone setting is a real zone', 'phone country code setting', 'menu loaded', 'at least one staff member',
    'row level security on every table', 'the public has no table-wide privileges',
    'the public can only insert booking form columns', 'only expected guest and email ticket functions are public',
    'future tables and functions start closed', 'no duplicate or inactive review jobs',
  ]) {
    assert.ok(byName[name], `missing check: ${name}`);
    assert.equal(byName[name].ok, true, `${name}: ${byName[name].detail}`);
  }
  assert.equal(byName['pg_cron extension installed'].ok, false, 'PGlite has no pg_cron, and the check says so instead of erroring');
});
