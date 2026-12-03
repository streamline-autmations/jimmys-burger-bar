import { config } from '../../config';
import { supabase } from '../../lib/supabase';
import { payFirst, restaurantDate, restaurantDayBounds } from '../tenant';
import { withTimeout } from './timeout';
import { classifySubmission } from './submission';
import { salesWindow, summariseSales } from './sales';
import type {
  Booking, Customer, CustomerHistory, DashboardSnapshot, DataAdapter, ListOptions,
  LookupResult, NewBooking, NewOrder, OrderingState, OrderWithItems,
} from './types';

import { ConflictError, TableTakenError } from './errors';

/** enforce_booking_tables refuses a clash as "table already booked: T5, T6". */
function throwIfTableTaken(error: { message?: string } | null) {
  const clash = error?.message?.match(/table already booked: (.+)/);
  if (clash) throw new TableTakenError(clash[1]);
}

// One private channel per page, shared by every staff list on it. realtime-js
// hands back the same channel object for a repeated topic, so each list cannot
// own its own. Only staff can join it (20261117130000); the payload is an order
// id that is never read, only taken as "re-read now".
type Subscriber = { listener: () => void; onLive?: (live: boolean) => void };
const subscribers = new Set<Subscriber>();
let orderSignal: ReturnType<typeof supabase.channel> | null = null;
let signalLive = false;

function joinOrderSignal() {
  orderSignal = supabase.channel('staff:orders', { config: { private: true } })
    .on('broadcast', { event: 'changed' }, () => subscribers.forEach((s) => s.listener()))
    // SUBSCRIBED fires again after every automatic rejoin, so a reconnect re-reads too.
    .subscribe((status) => {
      signalLive = status === 'SUBSCRIBED';
      subscribers.forEach((s) => {
        s.onLive?.(signalLive);
        if (signalLive) s.listener();
      });
    });
}

export const supabaseAdapter: DataAdapter = {
  storedWith: 'Supabase',
  subscribe(listener, onLive) {
    // Only pay-first projects have the order signal; elsewhere the console keeps
    // polling and says so.
    if (!payFirst) return () => {};
    const subscriber = { listener, onLive };
    subscribers.add(subscriber);
    if (orderSignal) onLive?.(signalLive);
    else joinOrderSignal();
    return () => {
      subscribers.delete(subscriber);
      if (subscribers.size === 0 && orderSignal) {
        void supabase.removeChannel(orderSignal);
        orderSignal = null;
        signalLive = false;
      }
    };
  },
  async beginPayment(reference, email) {
    // Plain fetch: the function checks the Origin itself and takes no Supabase JWT.
    const response = await withTimeout(fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/${config.ordering.payment}/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ restaurant: config.slug, reference, contact: email }),
    }));
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.fields) throw new Error(typeof body.error === 'string' ? body.error : 'TEMPORARY_FAILURE');
    return { action: body.action, fields: body.fields };
  },
  async pushPublicKey() {
    const response = await withTimeout(fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/kitchen-push`));
    const body = await response.json().catch(() => ({}));
    if (!response.ok || typeof body.publicKey !== 'string') throw new Error('PUSH_UNAVAILABLE');
    return body.publicKey;
  },
  async savePushSubscription(subscription) {
    const { error } = await withTimeout(Promise.resolve(supabase.from('staff_push_subscriptions').upsert(subscription)));
    if (error) throw error;
  },
  async deletePushSubscription(endpoint) {
    const { error } = await withTimeout(Promise.resolve(supabase.from('staff_push_subscriptions').delete().eq('endpoint', endpoint)));
    if (error) throw error;
  },
  async addGuestPush(reference, email, subscription) {
    if (!subscription) return false;
    const { data, error } = await withTimeout(Promise.resolve(supabase.rpc('add_guest_push', {
      p_reference: reference.trim(), p_email: email.trim(), p_endpoint: subscription.endpoint, p_p256dh: subscription.p256dh, p_auth: subscription.auth,
    })));
    if (error) throw error;
    return data === true;
  },
  async removeGuestPush(reference, email, endpoint) {
    const { error } = await withTimeout(Promise.resolve(supabase.rpc('remove_guest_push', { p_reference: reference.trim(), p_email: email.trim(), p_endpoint: endpoint })));
    if (error) throw error;
  },
  async orderingState() {
    const { data, error } = await withTimeout(Promise.resolve(supabase.rpc('ordering_state')));
    if (error) throw error;
    return data as unknown as OrderingState;
  },
  async setOrderingPaused(paused) {
    const { error } = await withTimeout(Promise.resolve(supabase.rpc('set_ordering_paused', { p_paused: paused })));
    if (error) throw error;
  },
  async markDeliveryFailed(id) {
    const { error } = await withTimeout(Promise.resolve(supabase.rpc('mark_delivery_failed', { p_order_id: id })));
    if (error) throw error;
  },
  async staffRole() {
    const { data: auth } = await supabase.auth.getUser();
    if (!auth.user) return null;
    const { data, error } = await withTimeout(Promise.resolve(supabase.from('staff').select('role').eq('user_id', auth.user.id).maybeSingle()));
    if (error) throw error;
    return data?.role ?? null;
  },
  // Pay-first projects only: the report function arrives with the payments migration.
  orderReport: payFirst ? async () => {
    // Paged: PostgREST caps one response (max-rows, 1,000 by default), and a short
    // read would show a month's total without its oldest orders.
    const PAGE = 1000;
    const rows = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await withTimeout(Promise.resolve(supabase.rpc('collection_commission_report')
        .order('month', { ascending: false }).order('reference', { ascending: false }).range(from, from + PAGE - 1)));
      if (error) throw error;
      rows.push(...(data ?? []));
      if (!data || data.length < PAGE) return rows;
    }
  } : undefined,
  async setItemAvailable(name, available) {
    const { error } = await withTimeout(Promise.resolve(supabase.rpc('set_menu_item_available', { p_name: name, p_available: available })));
    if (error) throw error;
  },
  async createOrder(order: NewOrder) {
    let result;
    try {
      // Pay-first delivery goes through create_delivery_order, which carries the
      // suburb the server prices the fee from. Everything else is unchanged.
      result = await withTimeout(
        Promise.resolve(order.orderType === 'delivery' && config.ordering.deliveryPreview
          ? supabase.rpc('create_delivery_order', {
            p_order_no: order.orderNo,
            p_customer_name: order.customerName,
            p_email: order.email,
            p_phone: order.phone,
            p_delivery_address: order.deliveryAddress ?? '',
            p_delivery_notes: order.deliveryNotes ?? '',
            p_requested_time: order.requestedTime,
            p_total: order.total,
            p_marketing_consent: order.marketingConsent,
            p_items: order.items,
            p_delivery_suburb: order.deliverySuburb ?? '',
          }) :
          supabase.rpc('create_order', {
            p_order_no: order.orderNo,
            p_customer_name: order.customerName,
            p_email: order.email,
            p_phone: order.phone,
            p_order_type: order.orderType,
            p_table_number: order.tableNumber,
            p_delivery_address: order.deliveryAddress,
            p_delivery_notes: order.deliveryNotes,
            p_requested_time: order.requestedTime,
            p_total: order.total,
            p_marketing_consent: order.marketingConsent,
            p_items: order.items,
          }),
        ),
      );
    } catch (error) {
      result = { data: null, error };
    }

    const { data, error } = result;
    if (!error && data?.[0]) return data[0];

    // create_order answers a same-reference retry with the existing order, so
    // a collision on the reference only surfaces in a concurrent race. Either
    // way it proves the order is saved.
    const outcome = classifySubmission(error ?? new Error('create_order returned no row'), 'orders_order_no_key');
    if (outcome === 'saved') {
      return { id: '', order_no: order.orderNo, created_at: new Date().toISOString() };
    }
    throw outcome;
  },

  async createBooking(booking: NewBooking) {
    // No .select() here on purpose: the anon insert-only policy makes a
    // RETURNING clause trigger an implicit SELECT check, which fails. The id is
    // generated client-side instead and doubles as the customer's reference,
    // which also makes a retry safe: a second insert collides on the key.
    let error: unknown;
    try {
      ({ error } = await withTimeout(
        Promise.resolve(
          supabase.from('bookings').insert({
            id: booking.id,
            name: booking.name,
            email: booking.email,
            phone: booking.phone,
            guests: booking.guests,
            booking_date: booking.bookingDate,
            booking_time: booking.bookingTime,
            seating_preference: booking.seatingPreference,
            notes: booking.notes,
            occasion: booking.occasion,
            requested_table: booking.requestedTable,
            marketing_consent: booking.marketingConsent,
          }),
        ),
      ));
    } catch (thrown) {
      error = thrown;
    }
    if (!error) return;

    const outcome = classifySubmission(error, 'bookings_pkey');
    if (outcome !== 'saved') throw outcome;
  },

  async listOrders({ view, limit, newestFirst = false }: ListOptions): Promise<OrderWithItems[]> {
    // Open work reads oldest-first so the queue is in service order; everything
    // else newest-first. The id is a deterministic tiebreak so the limit window
    // is stable between refreshes.
    let query = supabase
      .from('orders')
      .select('*, order_items(*)')
      .order('created_at', { ascending: view === 'active' && !newestFirst })
      .order('id')
      .limit(limit);

    if (payFirst && view !== 'history') query = query.in('payment_status', ['paid', 'not_required']).neq('status', 'cancelled');
    if (view === 'active') query = query.not('status', 'in', '(completed,cancelled)');
    if (view === 'history') query = query.in('status', ['completed', 'cancelled']);
    if (view === 'today') {
      const { start, end } = restaurantDayBounds();
      query = query.gte('requested_time', start).lt('requested_time', end);
    }

    const { data, error } = await withTimeout(Promise.resolve(query));
    if (error) throw error;
    return (data ?? []) as OrderWithItems[];
  },

  async listBookings({ view, limit }: ListOptions): Promise<Booking[]> {
    // Upcoming service is ordered by when the table is actually booked, not by
    // when the request happened to arrive.
    let query = supabase.from('bookings').select('*').limit(limit);

    if (view === 'active') {
      query = query
        .neq('status', 'cancelled')
        .gte('booking_date', restaurantDate())
        .order('booking_date', { ascending: true })
        .order('booking_time', { ascending: true });
    } else if (view === 'today') {
      query = query
        .eq('booking_date', restaurantDate())
        .order('booking_time', { ascending: true });
    } else if (view === 'history') {
      query = query
        .lt('booking_date', restaurantDate())
        .order('booking_date', { ascending: false })
        .order('booking_time', { ascending: false });
    } else {
      query = query.order('created_at', { ascending: false });
    }

    const { data, error } = await withTimeout(Promise.resolve(query.order('id')));
    if (error) throw error;
    return data ?? [];
  },

  async listCustomers({ limit }: { limit: number }): Promise<Customer[]> {
    const { data, error } = await withTimeout(
      Promise.resolve(
        supabase.from('customers').select('*')
          .order('created_at', { ascending: false }).order('id').limit(limit),
      ),
    );
    if (error) throw error;
    return data ?? [];
  },

  async loadCustomerHistory(customerId: string): Promise<CustomerHistory | null> {
    const [customer, orders, bookings] = await withTimeout(Promise.all([
      supabase.from('customers').select('*').eq('id', customerId).maybeSingle(),
      supabase.from('orders').select('*, order_items(*)')
        .eq('customer_id', customerId)
        .order('created_at', { ascending: false }).order('id').limit(100),
      supabase.from('bookings').select('*')
        .eq('customer_id', customerId)
        .order('booking_date', { ascending: false })
        .order('booking_time', { ascending: false }).order('id').limit(100),
    ]));

    const firstError = [customer.error, orders.error, bookings.error].find(Boolean);
    if (firstError) throw firstError;
    if (!customer.data) return null;

    return {
      customer: customer.data,
      orders: (orders.data ?? []) as OrderWithItems[],
      bookings: bookings.data ?? [],
    };
  },

  async lookupRequest(reference: string, contact: string): Promise<LookupResult | null> {
    const { data, error } = await withTimeout(
      Promise.resolve(
        supabase.rpc('lookup_request', { p_reference: reference.trim(), p_contact: contact.trim() }),
      ),
    );
    if (error) throw error;
    return (data as LookupResult | null) ?? null;
  },

  async loadDashboard(): Promise<DashboardSnapshot> {
    const today = restaurantDate();
    const { start, end } = restaurantDayBounds(today);

    const range = salesWindow();

    const payable = <T,>(query: T): T =>
      payFirst ? (query as T & { in: (column: string, values: string[]) => T }).in('payment_status', ['paid', 'not_required']) : query;

    const [
      todayBookingsCount, todayOrdersCount, pendingBookingsCount,
      newOrdersCount, todayBookings, newOrders, weekOrders,
    ] = await withTimeout(Promise.all([
      supabase.from('bookings').select('*', { count: 'exact', head: true })
        .eq('booking_date', today).neq('status', 'cancelled'),
      payable(supabase.from('orders').select('*', { count: 'exact', head: true }))
        .neq('status', 'cancelled').gte('requested_time', start).lt('requested_time', end),
      supabase.from('bookings').select('*', { count: 'exact', head: true })
        .gte('booking_date', today).eq('status', 'pending'),
      payable(supabase.from('orders').select('*', { count: 'exact', head: true })).eq('status', 'new'),
      supabase.from('bookings').select('*')
        .eq('booking_date', today).neq('status', 'cancelled')
        .order('booking_time', { ascending: true }).limit(8),
      payable(supabase.from('orders').select('*'))
        .eq('status', 'new').order('created_at', { ascending: true }).limit(8),
      // Two small columns for a week of orders. PostgREST caps a response at its
      // max-rows setting (1,000 by default), far above a week of collection orders.
      payable(supabase.from('orders').select('total, requested_time'))
        .neq('status', 'cancelled').gte('requested_time', range.weekStart).lt('requested_time', range.end),
    ]));

    const firstError = [
      todayBookingsCount.error, todayOrdersCount.error, pendingBookingsCount.error,
      newOrdersCount.error, todayBookings.error, newOrders.error, weekOrders.error,
    ].find(Boolean);
    if (firstError) throw firstError;

    return {
      todayBookingsCount: todayBookingsCount.count ?? 0,
      todayOrdersCount: todayOrdersCount.count ?? 0,
      pendingBookingsCount: pendingBookingsCount.count ?? 0,
      newOrdersCount: newOrdersCount.count ?? 0,
      todayBookings: todayBookings.data ?? [],
      newOrders: newOrders.data ?? [],
      sales: summariseSales(weekOrders.data ?? [], range),
    };
  },

  async advanceOrderStatus(id, from, to, eta) {
    // .eq('status', from) is the compare-and-set predicate; .select('id') forces
    // PostgREST to report affected rows so zero can be told from one. The ETA
    // rides in the same update, so the screen that wins also sets the time.
    const { data, error } = await withTimeout(
      Promise.resolve(
        // Flag-off projects keep the pre-payments schema, which has no orders.eta.
        supabase.from('orders').update(eta === undefined || !payFirst ? { status: to } : { status: to, eta })
          .eq('id', id).eq('status', from).select('id'),
      ),
    );
    // A refused or failed write is not "someone else got there first".
    if (error) throw error;
    if (data?.length !== 1) throw new ConflictError();
  },

  async advanceBookingStatus(id, from, to, tables) {
    const { data, error } = await withTimeout(
      Promise.resolve(
        supabase.from('bookings').update(tables ? { status: to, tables } : { status: to })
          .eq('id', id).eq('status', from).select('id'),
      ),
    );
    throwIfTableTaken(error);
    if (error || data?.length !== 1) throw new ConflictError();
  },

  async assignBookingTables(id, from, tables) {
    const { data, error } = await withTimeout(
      Promise.resolve(
        supabase.from('bookings').update({ tables })
          .eq('id', id).neq('status', 'cancelled')// Exact array match, as stored; ids are validated as plain text.
          .filter('tables', 'eq', `{${from.join(',')}}`).select('id'),
      ),
    );
    throwIfTableTaken(error);
    if (error || data?.length !== 1) throw new ConflictError();
  },

  async lockedTables(date, time, excludeBookingId) {
    const { data, error } = await withTimeout(
      Promise.resolve(supabase.rpc('locked_tables', { p_date: date, p_time: time, p_exclude: excludeBookingId ?? null })),
    );
    if (error) throw error;
    return data ?? [];
  },
};
