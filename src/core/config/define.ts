import type { RestaurantConfig } from './types';
import { extrasProblems } from '../menu/extras';

/**
 * Validates a tenant at module load.
 *
 * The failure this prevents is quiet: a half-filled config used to render
 * "undefined" into a hero heading, or an empty hours array that made every day
 * read as closed and disabled ordering site-wide, with nothing in the console.
 * Failing loudly at boot is far cheaper than a client noticing.
 */
export function defineRestaurant(config: RestaurantConfig): RestaurantConfig {
  config = { ...config, ordering: { payment: 'on_collection', ...config.ordering } };
  const problems: string[] = [];
  const need = (value: unknown, path: string) => {
    if (value === undefined || value === null || value === '') problems.push(`${path} is required`);
  };
  const needString = (value: unknown, path: string) => {
    if (typeof value !== 'string' || !value.trim()) problems.push(`${path} must be a non-empty string`);
  };

  need(config.slug, 'slug');
  need(config.locale, 'locale');
  need(config.timezone, 'timezone');
  need(config.currency?.symbol, 'currency.symbol');
  need(config.venue?.name, 'venue.name');
  need(config.venue?.address, 'venue.address');
  need(config.venue?.email, 'venue.email');
  need(config.venue?.whatsapp, 'venue.whatsapp');
  need(config.assets?.logo, 'assets.logo');
  need(config.seo?.title, 'seo.title');

  for (const [path, media] of [
    ['venue.hero', config.venue?.hero],
    ['venue.ambience', config.venue?.ambience],
  ] as const) {
    if (media?.type === 'video') needString(media.video, `${path}.video`);
    else if (media?.type === 'image') needString(media.image, `${path}.image`);
    else problems.push(`${path}.type must be "video" or "image"`);
  }

  if (!config.venue?.hours?.length) problems.push('venue.hours must list at least one day');
  if (!config.menu?.categories?.length) problems.push('menu.categories must not be empty');
  if (!config.sections?.length) problems.push('sections must list at least one home page section');
  need(config.venue?.locality, 'venue.locality');
  need(config.pages?.visit?.heroImage?.src, 'pages.visit.heroImage.src');
  needString(config.pages?.menu?.food?.image?.src, 'pages.menu.food.image.src');
  const drinksMedia = config.pages?.menu?.drinks;
  const hasDrinksVideo = typeof drinksMedia?.video === 'string' && Boolean(drinksMedia.video.trim());
  const hasDrinksImage = typeof drinksMedia?.image?.src === 'string' && Boolean(drinksMedia.image.src.trim());
  if (!hasDrinksVideo && !hasDrinksImage) {
    problems.push('pages.menu.drinks needs a non-empty video or image.src');
  }
  if (!config.ordering?.fulfilment?.length) problems.push('ordering.fulfilment must enable at least one mode');
  if (!Number.isInteger(config.ordering?.maxDaysAhead) || config.ordering.maxDaysAhead < 0) {
    problems.push('ordering.maxDaysAhead must be a whole number of days, 0 or more');
  }
  if (!Number.isInteger(config.booking?.maxDaysAhead) || config.booking.maxDaysAhead < 0) {
    problems.push('booking.maxDaysAhead must be a whole number of days, 0 or more');
  }
  if (!config.booking?.seatingOptions?.length) problems.push('booking.seatingOptions must list at least one option');
  const occasions = config.booking?.occasionOptions ?? [];
  if (occasions.some((option) => !option.trim() || option.length > 60) || new Set(occasions).size !== occasions.length) {
    problems.push('booking.occasionOptions must be unique, non-empty and at most 60 characters each');
  }
  if (!(config.booking?.minGuests >= 1 && config.booking.maxGuests >= config.booking.minGuests)) {
    problems.push('booking.minGuests must be at least 1 and no more than booking.maxGuests');
  }
  const plan = config.booking?.floorPlan;
  if (plan) {
    const ids = plan.tables.map((table) => table.id);
    if (!ids.length || new Set(ids).size !== ids.length || ids.some((id) => !id.trim() || id.length > 20)) {
      problems.push('booking.floorPlan.tables need unique ids of at most 20 characters');
    }
    if (plan.tables.some((table) => !Number.isInteger(table.seats) || table.seats < 1)) problems.push('booking.floorPlan table seats must be whole numbers, 1 or more');
    // The database only compares bookings a day either side (20261202120000).
    if (!Number.isInteger(plan.holdMinutes) || plan.holdMinutes < 1 || plan.holdMinutes > 1440) problems.push('booking.floorPlan.holdMinutes must be a whole number from 1 to 1440');
  }

  // Every trading day needs both ends of its window, or it silently reads as closed.
  for (const row of config.venue?.hours ?? []) {
    if ((row.open && !row.close) || (!row.open && row.close)) {
      problems.push(`venue.hours "${row.label}" has only one of open/close`);
    }
  }

  // A priced item with a non-numeric price is the old string format leaking back.
  for (const category of config.menu?.categories ?? []) {
    for (const item of category.items) {
      if (item.price !== undefined && typeof item.price !== 'number') {
        problems.push(`menu item "${item.name}" price must be a number, not a string`);
      }
      problems.push(...extrasProblems(`menu item "${item.name}"`, item.extras));
    }
    problems.push(...extrasProblems(`menu category "${category.name}"`, category.extras));
  }

  if (/[^\d]/.test(config.venue?.whatsapp ?? '')) {
    problems.push('venue.whatsapp must be digits only, with no plus sign or spaces');
  }

  const delivery = config.ordering?.deliveryPreview;
  if ((config.ordering?.payment === 'payfast' || config.ordering?.payment === 'paystack') && config.ordering.fulfilment?.includes('delivery') && !delivery) {
    problems.push('ordering.fulfilment offers delivery with online payment, so ordering.deliveryPreview must say where and at what fee');
  }
  if (delivery) {
    const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
    const suburbs = delivery.bands.flatMap((band) => band.suburbs);
    if (!delivery.bands.length || delivery.bands.some((band) => !(band.fee >= 0) || !band.suburbs.length)) problems.push('ordering.deliveryPreview.bands each need a fee of 0 or more and at least one suburb');
    if (new Set(suburbs).size !== suburbs.length) problems.push('ordering.deliveryPreview lists a suburb in more than one band');
    if (!hhmm.test(delivery.hours.from) || !hhmm.test(delivery.hours.until) || delivery.hours.from >= delivery.hours.until) problems.push('ordering.deliveryPreview.hours must be "HH:MM" with from before until');
    if (!delivery.feeNote.trim()) problems.push('ordering.deliveryPreview.feeNote must say the fees are examples');
    if (!/^\+?[\d ]{9,20}$/.test(delivery.dispatcher.whatsapp)) problems.push('ordering.deliveryPreview.dispatcher.whatsapp must be a phone number');
  }

  const rate = config.reporting?.appCommissionRate;
  if (rate !== undefined && !(typeof rate === 'number' && rate > 0 && rate < 1)) {
    // 25 instead of 0.25 would report commission at 25 times the order value.
    problems.push('reporting.appCommissionRate must be a fraction between 0 and 1, e.g. 0.25');
  }

  if (problems.length) {
    throw new Error(
      `Restaurant config "${config.slug ?? 'unknown'}" is not valid:\n  - ${problems.join('\n  - ')}`,
    );
  }
  return config;
}
