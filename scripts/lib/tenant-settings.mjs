// Builds a restaurant's settings SQL from its infrastructure file
// (supabase/tenants/<slug>.json) and its site config (timezone).

const sqlText = (value) => (value === null || value === undefined ? 'null' : `'${String(value).replace(/'/g, "''")}'`);

/** Minutes the zone is ahead of UTC at `instant`. */
export function zoneOffsetMinutes(instant, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(instant);
  const read = (type) => Number(parts.find((part) => part.type === type)?.value ?? '0');
  return (Date.UTC(read('year'), read('month') - 1, read('day'), read('hour') % 24, read('minute')) - Math.floor(instant.getTime() / 60000) * 60000) / 60000;
}

/**
 * pg_cron runs in UTC. Converts a restaurant-local "HH:MM" into a daily cron
 * expression, and reports whether the zone observes daylight saving (pg_cron
 * cannot follow it, so the job would drift an hour for part of the year).
 */
export function dailyCronUtc(localTime, timeZone, year = new Date().getUTCFullYear()) {
  const [hours, minutes] = localTime.split(':').map(Number);
  const offsets = Array.from({ length: 12 }, (_, month) =>
    zoneOffsetMinutes(new Date(Date.UTC(year, month, 15, 12)), timeZone));
  const counts = new Map();
  for (const sample of offsets) counts.set(sample, (counts.get(sample) ?? 0) + 1);
  const offset = [...counts].reduce((mostCommon, candidate) =>
    candidate[1] > mostCommon[1] ? candidate : mostCommon)[0];
  const utc = (((hours * 60 + minutes - offset) % 1440) + 1440) % 1440;
  return {
    expression: `${utc % 60} ${Math.floor(utc / 60)} * * *`,
    observesDst: counts.size > 1,
  };
}

const SECRET_KEYS = { payfast: ['merchant_id', 'merchant_key', 'passphrase', 'mode'], paystack: ['secret_key'] };
const PAY_FIRST = Object.keys(SECRET_KEYS);

/** The environment variable NAMES for the tenant's provider (Payfast when payments is off). */
export function paymentSecretNames(infra) {
  const provider = infra.payments?.provider === 'paystack' ? 'paystack' : 'payfast';
  const field = `${provider}SecretNames`;
  const names = infra[field];
  if (!names || SECRET_KEYS[provider].some(key => !/^[A-Z][A-Z0-9_]+$/.test(names[key] ?? ''))) {
    throw new Error(`${field} must supply ${provider === 'payfast' ? 'four environment variable NAMES' : 'secret_key as an environment variable NAME'}`);
  }
  // Only the expected keys reach the seed: an extra property could be a pasted credential.
  return Object.fromEntries(SECRET_KEYS[provider].map((key) => [key, names[key]]));
}

export function validateTenant(infra, config) {
  const problems = [];
  if (infra.slug !== config.slug) problems.push(`supabase/tenants/${infra.slug}.json slug does not match the site config slug "${config.slug}"`);
  if (!/^[a-z]{20}$/.test(infra.supabaseProjectRef ?? '')) {
    problems.push('supabaseProjectRef must be exactly 20 lowercase letters from the Supabase project URL (not a placeholder)');
  }
  try {
    if (typeof config.timezone !== 'string' || !config.timezone.trim()) throw new RangeError();
    new Intl.DateTimeFormat('en-US', { timeZone: config.timezone });
  } catch {
    problems.push(`timezone "${config.timezone ?? ''}" must be a valid IANA time zone`);
  }
  if (!/^[0-9]{1,3}$/.test(infra.phoneCountryCode ?? '')) problems.push('phoneCountryCode must be 1 to 3 digits, e.g. "27"');
  for (const kind of ['order', 'booking', 'review']) {
    const url = infra.webhooks?.[kind];
    if (url === undefined) problems.push(`webhooks.${kind} is missing (use null to switch it off)`);
    else if (url !== null && !/^https:\/\/\S+$/.test(url)) problems.push(`webhooks.${kind} must be an https URL or null`);
    else if (url && /PLACEHOLDER/i.test(url)) problems.push(`webhooks.${kind} is still a placeholder`);
  }
  for (const url of [infra.webhooks?.status, infra.reviewRequests?.optOutUrl]) {
    if (url != null && !/^https:\/\/[^\s]+$/.test(url)) problems.push('Email updates require an HTTPS webhook URL');
  }
  if (infra.reviewRequests?.optOutUrl && !infra.webhooks?.status) problems.push('Review opt-out needs the status email dispatcher');
  const localTime = infra.reviewRequests?.localTime;
  if (localTime !== null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(localTime ?? '')) problems.push('reviewRequests.localTime must be "HH:MM" or null');
  if (localTime && !infra.webhooks?.review) problems.push('reviewRequests.localTime is set but webhooks.review is null');
  const payment = config.ordering?.payment ?? 'on_collection';
  if ((infra.payments?.provider ?? 'on_collection') !== payment) problems.push('ordering.payment disagrees with infrastructure payments.provider');
  if (infra.payments && (!['sandbox', 'live'].includes(infra.payments.mode) || !/^https:\/\/[^/?#]+$/.test(infra.payments.siteUrl ?? '') || new URL(infra.payments.siteUrl).origin !== infra.payments.siteUrl)) problems.push('payments needs mode sandbox/live and an HTTPS site origin, written exactly as the browser sends it (lower case, no port)');
  // The Paystack function refuses anything but test keys until going live is reviewed.
  if (infra.payments?.provider === 'paystack' && infra.payments.mode !== 'sandbox') problems.push('payments.mode must be sandbox for paystack: live Paystack is not reviewed yet');
  if (infra.payfastSecretNames || infra.paystackSecretNames || infra.payments?.provider === 'paystack') {
    try { paymentSecretNames(infra); } catch (error) { problems.push(error.message); }
  }
  // A push URL on another project would send this restaurant's alerts to someone else's staff.
  if (infra.pushUrl && infra.pushUrl !== `https://${infra.supabaseProjectRef}.supabase.co/functions/v1/kitchen-push`) problems.push('pushUrl must be this project\'s kitchen-push function URL, or null');
  if (infra.pushUrl && !PAY_FIRST.includes(payment)) problems.push('pushUrl needs ordering.payment "payfast" or "paystack": the alert fires when an order is paid');
  if (infra.kitchen && JSON.stringify(infra.kitchen.escalation) !== JSON.stringify(config.ordering?.escalation)) problems.push('kitchen.escalation disagrees with ordering.escalation');
  return problems;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
// The site treats a close of "00:00" as midnight at the end of the day (src/core/domain/hours.ts).
const closeOf = (close) => (close === '00:00' ? '24:00' : close);

/**
 * The `trading_hours` setting the database checks orders and bookings against:
 * `weekly` by JS day number (0 = Sunday), `exceptions` by date. Each entry is
 * [open, close] or null for closed, with the site's rule open <= time < close.
 */
export function tradingHoursJson(venue) {
  const problems = [];
  const window = (entry, where) => {
    if (!entry?.open && !entry?.close) return null;
    if (!HHMM.test(entry.open ?? '') || !(HHMM.test(entry.close ?? '') || entry.close === '24:00')) {
      problems.push(`${where} must have both open and close as "HH:MM"`);
      return null;
    }
    const close = closeOf(entry.close);
    if (entry.open >= close) problems.push(`${where} opens at ${entry.open}, after it closes at ${entry.close}`);
    return [entry.open, close];
  };
  const weekly = {};
  for (let day = 0; day < 7; day += 1) {
    const rows = (venue?.hours ?? []).filter((row) => row.days?.includes(day));
    if (rows.length > 1) problems.push(`venue.hours lists day ${day} more than once`);
    weekly[day] = rows[0] ? window(rows[0], `venue.hours "${rows[0].label}"`) : null;
  }
  const exceptions = {};
  for (const closure of venue?.closures ?? []) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(closure.date ?? '')) problems.push(`venue.closures date "${closure.date}" must be YYYY-MM-DD`);
    exceptions[closure.date] = window(closure, `venue.closures ${closure.date}`);
  }
  if (!Object.values(weekly).some(Boolean) && !Object.values(exceptions).some(Boolean)) {
    problems.push('venue.hours has no open day, so every order and booking would be refused');
  }
  return { json: JSON.stringify({ weekly, exceptions }), problems };
}

export function settingsSql(infra, config) {
  const hours = tradingHoursJson(config.venue);
  const problems = [...validateTenant(infra, config), ...hours.problems];
  if (problems.length) throw new Error(`Tenant "${infra.slug}" is not ready:\n  - ${problems.join('\n  - ')}`);

  const rows = [
    ['timezone', config.timezone, 'IANA zone for restaurant-local rules such as breakfast cut-off'],
    ['phone.country_code', infra.phoneCountryCode, 'Country code used to match local and international forms of one phone number'],
    ['webhook.order', infra.webhooks.order, 'n8n webhook for new order notifications'],
    ['webhook.booking', infra.webhooks.booking, 'n8n webhook for new booking notifications'],
    ['webhook.review', infra.webhooks.review, 'n8n webhook for review request emails'],
    ['trading_hours', hours.json, 'Opening hours from venue.hours and venue.closures; orders and bookings outside them are refused'],
  ];
  const plan = config.booking?.floorPlan;
  rows.push(['booking.floor', plan ? JSON.stringify({
    hold_minutes: plan.holdMinutes,
    tables: Object.fromEntries(plan.tables.map(({ id, seats }) => [id, seats])),
  }) : null, 'Table picker: bookable table ids, their seats and how long a confirmed booking holds them']);
  if ('pushUrl' in infra) rows.push(['push.url', infra.pushUrl, 'kitchen-push Edge Function: lock-screen alerts for paid orders']);
  if ('status' in infra.webhooks) rows.push(['webhook.status', infra.webhooks.status, 'Single-use tickets for guest email updates']);
  if ('optOutUrl' in infra.reviewRequests) rows.push(['email.review_optout_url', infra.reviewRequests.optOutUrl, 'Review email preferences confirmation page']);
  if (infra.kitchen) rows.push(['kitchen.escalation', JSON.stringify(infra.kitchen.escalation), 'Tenant kitchen escalation contact']);
  if (infra.payfastSecretNames || infra.paystackSecretNames) rows.push(['payments.secret_names', JSON.stringify(paymentSecretNames(infra)), 'Environment variable names only, never credentials']);
  const delivery = config.ordering?.deliveryPreview;
  // Only pay-first tenants can have it, and only they get the delete when it is switched off.
  if (infra.payments) rows.push(['delivery.zone', delivery ? JSON.stringify({
    bands: delivery.bands.map(({ fee, suburbs }) => ({ fee, suburbs })),
    hours: [delivery.hours.from, delivery.hours.until],
    minimum: delivery.minimumOrder ?? null,
  }) : null, 'Delivery preview: suburbs, example fees and hours create_delivery_order prices from']);
  if (infra.payments) rows.push(
    ['payments.provider', infra.payments.provider, 'Hosted payment provider'],
    ['payments.mode', infra.payments.mode, 'Payfast: must match PAYFAST_MODE. Paystack: sandbox means test keys only'],
    ['payments.restaurant', infra.slug, 'Expected checkout restaurant'],
    ['payments.site_url', infra.payments.siteUrl, 'Trusted return/cancel origin'],
  );
  const set = rows.filter(([, value]) => value !== null);
  const unset = rows.filter(([, value]) => value === null).map(([key]) => key);
  if (infra.payments === null) unset.push('payments.provider', 'payments.mode', 'payments.restaurant', 'payments.site_url');

  const review = infra.reviewRequests.localTime ? dailyCronUtc(infra.reviewRequests.localTime, config.timezone) : null;
  const cron = review
    ? `${review.observesDst ? `-- WARNING: ${config.timezone} observes daylight saving. pg_cron runs in UTC, so\n-- review emails go out an hour later than ${infra.reviewRequests.localTime} for part of the year.\n` : ''}select cron.schedule('restaurant-direct-review-requests', '${review.expression}', 'select public.send_review_requests()');`
    : '-- Review requests are switched off for this restaurant.';

  return `-- GENERATED by \`npm run tenant:sql -- ${infra.slug}\` from supabase/tenants/${infra.slug}.json
-- and src/tenants/${infra.slug}/config.ts. Do not edit by hand.
--
-- Safe to run more than once. Apply after the baseline migration.

insert into public.app_settings (key, value, description)
values
${set.map(([key, value, description]) => `  (${sqlText(key)}, ${sqlText(value)}, ${sqlText(description)})`).join(',\n')}
on conflict (key) do update set
  value = excluded.value,
  description = excluded.description,
  updated_at = now();
${unset.length ? `
-- Switched off: without a setting the notification is skipped and logged, never an error.
delete from public.app_settings where key in (${unset.map(sqlText).join(', ')});
` : ''}
-- One review job per project, whatever it was named before${review ? ` (${infra.reviewRequests.localTime} ${config.timezone} is ${review.expression} UTC)` : ''}.
select cron.unschedule(jobid) from cron.job where command ~* 'send_review_requests';
${cron}
${infra.webhooks.status ? "select cron.schedule('notification-email-retry', '* * * * *', 'select public.post_notification_emails()');\n" : infra.webhooks.status === null ? "select cron.unschedule(jobid) from cron.job where jobname='notification-email-retry';\n" : ''}${infra.payments ? "-- Preserve a manager's runtime pause when regenerating settings.\ninsert into public.app_settings(key,value,description) values('ordering.paused','false','Pause new online payments') on conflict(key) do nothing;\nselect cron.schedule('restaurant-direct-payment-expiry', '*/5 * * * *', 'select public.expire_pending_payments()');\n" : ''}`;
}
