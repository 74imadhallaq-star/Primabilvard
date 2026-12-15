'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { membershipPeriodUsage } = require('../membership-benefits');

// Emails go to Resend through fetch; tests must never reach the network.
global.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });

// In-memory Firestore: enough of the API surface for the booking endpoints (docs, equality queries, transactions).
function createDatabase(initial = {}) {
  const documents = new Map(Object.entries(initial));
  const snapshot = path => ({ exists: documents.has(path), id: path.split('/')[1], data: () => documents.get(path) });
  const reference = (collection, id) => ({
    path: `${collection}/${id}`, id,
    get: async () => snapshot(`${collection}/${id}`),
    set: async (value, options = {}) => documents.set(`${collection}/${id}`, options.merge ? { ...(documents.get(`${collection}/${id}`) || {}), ...value } : value),
    update: async value => documents.set(`${collection}/${id}`, { ...(documents.get(`${collection}/${id}`) || {}), ...value }),
    delete: async () => documents.delete(`${collection}/${id}`)
  });
  const runQuery = query => ({
    docs: [...documents.keys()].filter(path => path.startsWith(`${query.collection}/`) && documents.get(path)?.[query.field] === query.value).map(snapshot)
  });
  return {
    documents,
    collection: collection => ({
      doc: id => reference(collection, id),
      where: (field, op, value) => ({ isQuery: true, collection, field, value, get: async () => runQuery({ collection, field, value }) })
    }),
    runTransaction: callback => callback({
      get: async target => (target.isQuery ? runQuery(target) : snapshot(target.path)),
      set: (ref, value, options = {}) => documents.set(ref.path, options.merge ? { ...(documents.get(ref.path) || {}), ...value } : value),
      update: (ref, value) => documents.set(ref.path, { ...(documents.get(ref.path) || {}), ...value }),
      delete: ref => documents.delete(ref.path)
    })
  };
}

function loadEndpoints({ database, stripeClass }) {
  const firestore = () => database;
  firestore.Timestamp = { fromMillis: value => ({ toMillis: () => value, toDate: () => new Date(value) }) };
  firestore.FieldValue = { serverTimestamp: () => 'now' };
  const admin = { initializeApp() {}, firestore, auth: () => ({ verifyIdToken: async () => ({ uid: 'user', email: 'kund@example.test' }) }) };
  const originalLoad = Module._load;
  delete require.cache[require.resolve('../index')];
  try {
    Module._load = function (requested, parent, isMain) {
      if (requested === 'firebase-functions/v2/https') return { onRequest: (options, handler) => handler };
      if (requested === 'firebase-functions/params') return { defineSecret: () => ({ value: () => 'test' }), defineString: () => ({ value: () => 'test' }) };
      if (requested === 'firebase-admin') return admin;
      if (requested === 'stripe') return stripeClass;
      return originalLoad.call(this, requested, parent, isMain);
    };
    return require('../index');
  } finally {
    Module._load = originalLoad;
  }
}

const respond = () => ({
  statusCode: 200,
  set() { return this; },
  status(value) { this.statusCode = value; return this; },
  json(value) { this.body = value; return this; },
  send() { return this; }
});

const PLAN_RATE = { start: 0.05, standard: 0.10, plus: 0.15, premium: 0.20, family: 0.30 };
const startedAt = { toDate: () => new Date('2026-12-01T12:00:00Z'), toMillis: () => Date.parse('2026-12-01T12:00:00Z') };
const futureDay = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);

for (const planId of Object.keys(PLAN_RATE)) {
  test(`${planId}: server charges only what is not included, reserves the balance and returns it on cancellation`, async () => {
    const rate = PLAN_RATE[planId];
    const database = createDatabase({
      'customers/user': { name: 'Kund', email: 'kund@example.test', vehicles: ['ABC123'], membership: { status: 'active', planId, period: 'monthly', startedAt } },
      'pendingBookings/b1': {
        id: 'b1', customerUid: 'user', name: 'Kund', email: 'kund@example.test', phone: '0701234567', registration: 'ABC123',
        services: ['premium', 'brake-service'], service: 'premium', size: 'medium', seatAddon: 'none', asphaltAddon: 'none',
        extras: ['window-repellent'], date: futureDay, time: '08:00', sortKey: Date.now() + 5 * 86400000
      }
    });
    const stripeCalls = { sessions: [], refunds: [] };
    class StripeStub {
      constructor() {
        this.customers = { create: async () => ({ id: 'cus_1' }), update: async () => ({ id: 'cus_1' }) };
        this.checkout = { sessions: { create: async params => { stripeCalls.sessions.push(params); return { id: 'cs_1', url: 'https://checkout.test/1' }; } } };
        this.refunds = { create: async (params, options) => { stripeCalls.refunds.push({ params, options }); return { id: 're_1', status: 'succeeded', amount: params.amount }; } };
      }
    }
    const endpoints = loadEndpoints({ database, stripeClass: StripeStub });

    // The included wash is free; the service (1 200 kr) and the extra (149 kr) get the member rate.
    const booked = respond();
    await endpoints.createBookingCheckout({ method: 'POST', headers: { authorization: 'Bearer t' }, body: { bookingId: 'b1' } }, booked);
    assert.equal(booked.statusCode, 200, JSON.stringify(booked.body));
    const expectedCents = Math.round(1200 * (1 - rate) * 100) + Math.round(149 * (1 - rate) * 100);
    const chargedCents = stripeCalls.sessions[0].line_items.reduce((sum, item) => sum + item.price_data.unit_amount * item.quantity, 0);
    assert.equal(chargedCents, expectedCents, 'amount sent to Stripe');
    assert.equal(Math.round(booked.body.amountDue * 100), expectedCents, 'amount shown to the customer');
    assert.ok(!stripeCalls.sessions[0].line_items.some(item => /Komplett/.test(item.price_data.product_data.name)), 'included wash is not charged');

    // The balance drops as soon as the booking is reserved.
    const plan = require('../membership-pricing').MEMBERSHIP_CATALOG[planId];
    const usageOf = bookings => membershipPeriodUsage({ planId, membershipStartedAt: startedAt, date: futureDay, bookings });
    const reservedBookings = [database.documents.get('pendingBookings/b1')];
    assert.equal(usageOf(reservedBookings).complete.remaining, plan.completeWashes - 1, 'balance reserved');

    // Paid booking -> the customer cancels more than 24 h ahead.
    database.documents.set('bookings/b1', { ...database.documents.get('pendingBookings/b1'), paymentStatus: 'paid', stripePaymentIntentId: 'pi_1' });
    database.documents.delete('pendingBookings/b1');
    const cancelled = respond();
    await endpoints.manageCustomerBooking({ method: 'POST', headers: { authorization: 'Bearer t' }, body: { bookingId: 'b1', action: 'cancel' } }, cancelled);
    assert.equal(cancelled.statusCode, 200, JSON.stringify(cancelled.body));
    assert.equal(stripeCalls.refunds[0].params.amount, expectedCents, 'refund equals what was paid');
    const after = database.documents.get('bookings/b1');
    assert.equal(after.paymentStatus, 'cancelled');
    assert.equal(usageOf([after]).complete.remaining, plan.completeWashes, 'balance restored after cancellation');
  });
}

test('the receipt shows the wash deduction on a service that contains a wash', async () => {
  const database = createDatabase({
    'customers/user': { name: 'Kund', email: 'kund@example.test', vehicles: ['ABC123'], membership: { status: 'active', planId: 'premium', period: 'monthly', startedAt } },
    'pendingBookings/b3': {
      id: 'b3', customerUid: 'user', name: 'Kund', email: 'kund@example.test', phone: '0701234567', registration: 'ABC123',
      services: ['interior'], service: 'interior', size: 'medium', seatAddon: 'none', asphaltAddon: 'none',
      extras: [], date: futureDay, time: '08:00', sortKey: Date.now() + 5 * 86400000
    }
  });
  const sessions = [];
  class StripeStub {
    constructor() {
      this.customers = { create: async () => ({ id: 'cus_1' }), update: async () => ({ id: 'cus_1' }) };
      this.checkout = { sessions: { create: async params => { sessions.push(params); return { id: 'cs_3', url: 'https://checkout.test/3' }; } } };
    }
  }
  const endpoints = loadEndpoints({ database, stripeClass: StripeStub });
  const response = respond();
  await endpoints.createBookingCheckout({ method: 'POST', headers: { authorization: 'Bearer t' }, body: { bookingId: 'b3' } }, response);
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  // Rekond 1 700 kr - included wash 449 kr = 1 251 kr, -20 % = 1 000,80 kr
  assert.equal(sessions[0].line_items[0].price_data.unit_amount, 100080);
  assert.doesNotMatch(sessions[0].line_items[0].price_data.product_data.name, /ingår|dras av/i);
  const pending = database.documents.get('pendingBookings/b3');
  assert.equal(pending.membershipCredit, 449);
  assert.equal(pending.membershipPricingLines[0].creditAmount, 449);
});

test('premium: an all-included booking is confirmed without payment and uses up the included extras', async () => {
  const database = createDatabase({
    'customers/user': { name: 'Kund', email: 'kund@example.test', vehicles: ['ABC123'], membership: { status: 'active', planId: 'premium', period: 'test', startedAt } },
    'pendingBookings/b2': {
      id: 'b2', customerUid: 'user', name: 'Kund', email: 'kund@example.test', phone: '0701234567', registration: 'ABC123',
      services: ['premium'], service: 'premium', size: 'medium', seatAddon: 'none', asphaltAddon: 'none',
      extras: ['wax', 'seats-2'], date: futureDay, time: '08:00', sortKey: Date.now() + 5 * 86400000
    }
  });
  let stripeUsed = false;
  class StripeStub { constructor() { stripeUsed = true; } }
  const endpoints = loadEndpoints({ database, stripeClass: StripeStub });
  const emails = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => { emails.push({ url, body: JSON.parse(options.body) }); return { ok: true, status: 200, json: async () => ({ id: 'email_1' }), text: async () => '' }; };
  const result = respond();
  try {
    await endpoints.createBookingCheckout({ method: 'POST', headers: { authorization: 'Bearer t' }, body: { bookingId: 'b2' } }, result);
  } finally {
    global.fetch = originalFetch;
  }
  assert.equal(result.statusCode, 200, JSON.stringify(result.body));
  assert.equal(result.body.confirmed, true);
  assert.equal(result.body.amountDue, 0);
  assert.equal(stripeUsed, false, 'Stripe is never contacted for 0 kr');
  assert.equal(emails.length, 2, 'confirmation to the customer + notice to the owner');
  const confirmation = emails.find(email => email.body.to[0] === 'kund@example.test');
  assert.match(confirmation.body.text, /Ingår i ditt medlemskap/, 'receipt lists included rows');
  assert.match(confirmation.body.text, /0 kr/, 'receipt shows the real amount');
  assert.ok(emails.some(email => /^Ny bokning/.test(email.body.subject)), 'owner is notified');
  const saved = database.documents.get('bookings/b2');
  assert.equal(saved.membershipWaxCreditCount, 1);
  assert.equal(saved.membershipSteamCreditCount, 1);
  const usage = membershipPeriodUsage({ planId: 'premium', membershipStartedAt: startedAt, date: futureDay, bookings: [saved] });
  assert.deepEqual(usage.extras.map(extra => [extra.key, extra.remaining]), [['steam', 0], ['wax', 0]]);
});

test('members can only book a registered car; manageVehicles keeps to the plan limit', async () => {
  const booking = registration => ({
    id: 'bv', customerUid: 'user', name: 'Kund', email: 'kund@example.test', phone: '0701234567', registration,
    services: ['premium'], service: 'premium', size: 'medium', seatAddon: 'none', asphaltAddon: 'none',
    extras: [], date: futureDay, time: '08:00', sortKey: Date.now() + 5 * 86400000
  });
  const database = createDatabase({
    'customers/user': { name: 'Kund', email: 'kund@example.test', vehicles: ['ABC123', 'DEF45G'], membership: { status: 'active', planId: 'premium', period: 'monthly', startedAt } },
    'pendingBookings/bv': booking('XYZ999')
  });
  class StripeStub { constructor() { this.customers = { create: async () => ({ id: 'cus_1' }), update: async () => ({ id: 'cus_1' }) }; this.checkout = { sessions: { create: async () => ({ id: 'cs_1', url: 'https://checkout.test/1' }) } }; } }
  const endpoints = loadEndpoints({ database, stripeClass: StripeStub });
  const call = async (handler, body) => { const result = respond(); await handler({ method: 'POST', headers: { authorization: 'Bearer t' }, body }, result); return result; };

  const unregistered = await call(endpoints.createBookingCheckout, { bookingId: 'bv' });
  assert.equal(unregistered.statusCode, 400);
  assert.match(unregistered.body.error, /inte registrerat/);

  database.documents.set('pendingBookings/bv', booking('ABC123'));
  const registered = await call(endpoints.createBookingCheckout, { bookingId: 'bv' });
  assert.equal(registered.statusCode, 200, JSON.stringify(registered.body));

  // Premium: 2 cars at most; one plate can be replaced.
  const tooMany = await call(endpoints.manageVehicles, { vehicles: ['ABC123', 'DEF45G', 'HJK678'] });
  assert.equal(tooMany.statusCode, 400);
  assert.match(tooMany.body.error, /h\u00f6gst 2/);
  const changed = await call(endpoints.manageVehicles, { vehicles: ['ABC123', 'hjk 678'] });
  assert.equal(changed.statusCode, 200, JSON.stringify(changed.body));
  assert.deepEqual(database.documents.get('customers/user').vehicles, ['ABC123', 'HJK678']);
  assert.equal((await call(endpoints.manageVehicles, { vehicles: ['ABC123', 'ABC123'] })).statusCode, 400, 'duplicates');
  assert.equal((await call(endpoints.manageVehicles, { vehicles: [] })).statusCode, 400, 'at least one car');
});

test('a member without a registered car must register one before booking', async () => {
  const database = createDatabase({
    'customers/user': { name: 'Kund', email: 'kund@example.test', membership: { status: 'active', planId: 'start', period: 'monthly', startedAt } },
    'pendingBookings/bn': {
      id: 'bn', customerUid: 'user', name: 'Kund', email: 'kund@example.test', phone: '0701234567', registration: 'ABC123',
      services: ['premium'], service: 'premium', size: 'medium', seatAddon: 'none', asphaltAddon: 'none',
      extras: [], date: futureDay, time: '08:00', sortKey: Date.now() + 5 * 86400000
    }
  });
  class StripeStub { constructor() {} }
  const endpoints = loadEndpoints({ database, stripeClass: StripeStub });
  const result = respond();
  await endpoints.createBookingCheckout({ method: 'POST', headers: { authorization: 'Bearer t' }, body: { bookingId: 'bn' } }, result);
  assert.equal(result.statusCode, 400);
  assert.match(result.body.error, /Registrera din bil/);
});

test('guest booking (not logged in): Komplett In- & Utvändig, medium, is charged 449 kr through Stripe', async () => {
  const database = createDatabase({
    'pendingBookings/g1': {
      id: 'g1', customerUid: null, customerEmail: 'gast@example.com', name: 'Gäst', email: 'gast@example.com', phone: '0701234567', registration: 'ABC123',
      services: ['premium'], service: 'premium', size: 'medium', seatAddon: 'none', asphaltAddon: 'none',
      extras: [], date: futureDay, time: '13:00', sortKey: Date.now() + 5 * 86400000, paymentStatus: 'Pending'
    }
  });
  const sessions = [];
  class StripeStub {
    constructor() {
      this.customers = { create: async () => ({ id: 'cus_g' }), update: async () => ({ id: 'cus_g' }) };
      this.checkout = { sessions: { create: async params => { sessions.push(params); return { id: 'cs_g', url: 'https://checkout.test/g' }; } } };
    }
  }
  const endpoints = loadEndpoints({ database, stripeClass: StripeStub });
  const result = respond();
  await endpoints.createBookingCheckout({ method: 'POST', headers: {}, body: { bookingId: 'g1' } }, result);
  assert.equal(result.statusCode, 200, JSON.stringify(result.body));
  assert.equal(result.body.url, 'https://checkout.test/g');
  assert.equal(sessions[0].line_items.reduce((sum, item) => sum + item.price_data.unit_amount * item.quantity, 0), 44900);
});

// A weekday far enough ahead (the campaign checks opening hours and that the time has not passed).
const campaignDay = (() => { const day = new Date(Date.now() + 7 * 86400000); while ([0, 6].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() + 1); return day.toISOString().slice(0, 10); })();

for (const [label, customer, uid] of [
  ['guest', null, false],
  ['premium member', { name: 'Kund', email: 'kund@example.test', vehicles: ['ABC123'], membership: { status: 'active', planId: 'premium', period: 'monthly', startedAt } }, true]
]) {
  test(`Rekond campaign price is 995 kr for every size and gets no extra member discount (${label})`, async () => {
    for (const size of ['small', 'medium', 'large']) {
      const database = createDatabase({
        ...(customer ? { 'customers/user': customer } : {}),
        'pendingBookings/c1': {
          id: 'c1', customerUid: uid ? 'user' : null, customerEmail: 'kund@example.test', name: 'Kund', email: 'kund@example.test', phone: '0701234567', registration: 'ABC123',
          services: ['rekond-kampanj'], service: 'rekond-kampanj', size, seatAddon: 'none', asphaltAddon: 'none',
          extras: [], duration: 180, price: 995, date: campaignDay, time: '10:00', sortKey: Date.now() + 5 * 86400000, paymentStatus: 'Pending'
        }
      });
      const sessions = [];
      class StripeStub {
        constructor() {
          this.customers = { create: async () => ({ id: 'cus_c' }), update: async () => ({ id: 'cus_c' }) };
          this.checkout = { sessions: { create: async params => { sessions.push(params); return { id: 'cs_c', url: 'https://checkout.test/c' }; } } };
        }
      }
      const endpoints = loadEndpoints({ database, stripeClass: StripeStub });
      const result = respond();
      await endpoints.createBookingCheckout({ method: 'POST', headers: uid ? { authorization: 'Bearer t' } : {}, body: { bookingId: 'c1' } }, result);
      assert.equal(result.statusCode, 200, JSON.stringify(result.body));
      assert.equal(sessions[0].line_items.reduce((sum, item) => sum + item.price_data.unit_amount * item.quantity, 0), 99500, `${size}: 995 kr to Stripe`);
      assert.doesNotMatch(sessions[0].line_items[0].price_data.product_data.name, /rabatt/i);
    }
  });
}

function campaignFixture(extra = {}, pendingOverrides = {}) {
  const pending = id => ({
    id, customerUid: null, customerEmail: 'kund@example.test', name: 'Kund', email: 'kund@example.test', phone: '0701234567', registration: 'ABC123',
    services: ['rekond-kampanj'], service: 'rekond-kampanj', size: 'medium', seatAddon: 'none', asphaltAddon: 'none', extras: [],
    duration: 5, price: 995, date: campaignDay, time: '10:00', sortKey: Date.now() + 7 * 86400000, paymentStatus: 'Pending',
    carModel: 'Volvo V70', comment: 'Ring innan', ...pendingOverrides
  });
  const database = createDatabase({ 'pendingBookings/c1': pending('c1'), 'pendingBookings/c2': pending('c2'), 'pendingBookings/c3': pending('c3'), ...extra });
  const sessions = [];
  class StripeStub {
    constructor() {
      this.customers = { create: async () => ({ id: 'cus_c' }), update: async () => ({ id: 'cus_c' }) };
      this.checkout = { sessions: { create: async params => { sessions.push(params); return { id: `cs_${sessions.length}`, url: 'https://checkout.test/c' }; } } };
    }
  }
  const endpoints = loadEndpoints({ database, stripeClass: StripeStub });
  const checkout = async bookingId => { const result = respond(); await endpoints.createBookingCheckout({ method: 'POST', headers: {}, body: { bookingId } }, result); return result; };
  return { database, sessions, endpoints, checkout };
}

test('campaign booking holds the time while paying; at most 2 bookings at once; abandoned holds expire', async () => {
  const { database, sessions, checkout } = campaignFixture();
  const first = await checkout('c1');
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  const hold = database.documents.get('pendingBookings/c1');
  assert.equal(hold.duration, 180, 'the server decides the length');
  assert.ok(hold.holdExpiresAt.toMillis() > Date.now() + 30 * 60 * 1000, 'time is held for the payment window');
  assert.ok(sessions[0].expires_at - Math.floor(Date.now() / 1000) >= 30 * 60, 'Stripe session lasts at least 30 minutes (Stripe minimum)');
  assert.ok(sessions[0].expires_at * 1000 < hold.holdExpiresAt.toMillis(), 'hold outlives the checkout session');
  assert.equal(sessions[0].metadata.holdBooking, 'true');

  assert.equal((await checkout('c2')).statusCode, 200, 'second booking fits (2 may run at once)');
  const third = await checkout('c3');
  assert.equal(third.statusCode, 400);
  assert.match(third.body.error, /inte längre ledig/);

  // c2 is abandoned: once its hold has expired the time is free again; the unpaid booking never became a booking.
  database.documents.set('pendingBookings/c2', { ...database.documents.get('pendingBookings/c2'), holdExpiresAt: { toMillis: () => Date.now() - 1000 } });
  assert.equal((await checkout('c3')).statusCode, 200, 'time is released after an abandoned payment');
  assert.equal([...database.documents.keys()].filter(path => path.startsWith('bookings/')).length, 0, 'no booking before payment');
  assert.equal([...database.documents.keys()].filter(path => path.startsWith('availability/')).length, 0, 'nothing is permanently blocked');
});

test('campaign booking is checked against availability, blocked times and opening hours', async () => {
  const taken = id => ({ date: campaignDay, time: '10:00', service: 'interior', duration: 180, id });
  const busy = campaignFixture({ 'availability/a1': taken('a1'), 'availability/a2': taken('a2') });
  assert.match((await busy.checkout('c1')).body.error, /inte längre ledig/, 'two paid bookings already occupy the time');

  const blocked = campaignFixture({ [`blockedTimes/${campaignDay}_10-00`]: { dateId: campaignDay, time: '10:00' } });
  assert.match((await blocked.checkout('c1')).body.error, /inte längre ledig/, 'owner-blocked time');
  const blockedDay = campaignFixture({ [`blockedDates/${campaignDay}`]: {} });
  assert.match((await blockedDay.checkout('c1')).body.error, /inte längre ledig/, 'owner-blocked date');

  const late = campaignFixture({}, { time: '16:00' });
  assert.match((await late.checkout('c1')).body.error, /öppettider/, 'must finish before closing time');
  const sunday = new Date(`${campaignDay}T00:00:00Z`); sunday.setUTCDate(sunday.getUTCDate() + (7 - sunday.getUTCDay()));
  const closed = campaignFixture({}, { date: sunday.toISOString().slice(0, 10) });
  assert.match((await closed.checkout('c1')).body.error, /Ogiltigt datum eller tid/, 'closed on Sundays');
  const past = campaignFixture({}, { date: '2020-01-06' });
  assert.match((await past.checkout('c1')).body.error, /passerat/, 'cannot book the past');
});

test('webhook: paid campaign booking becomes a booking, blocks the time, emails the customer and notifies the owner; expired checkout releases the hold', async () => {
  const { database, endpoints, checkout } = campaignFixture();
  assert.equal((await checkout('c1')).statusCode, 200);
  const session = { id: 'cs_1', client_reference_id: 'c1', payment_status: 'paid', amount_total: 99500, currency: 'sek', created: 1, customer_details: { email: 'kund@example.test' }, payment_intent: 'pi_1', metadata: { holdBooking: 'true' } };
  const emails = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => { emails.push({ url, body: JSON.parse(options.body), headers: options.headers }); return { ok: true, status: 200, json: async () => ({}), text: async () => '' }; };
  const webhook = async type => {
    const Module = require('node:module');
    const original = Module._load;
    const result = respond();
    // The event verification is part of Stripe; deliver an already verified event through the stub.
    const stripeEndpoints = loadEndpoints({ database, stripeClass: class { constructor() { this.webhooks = { constructEvent: () => ({ type, created: 1, data: { object: session } }) }; } } });
    await stripeEndpoints.stripeWebhook({ method: 'POST', headers: { 'stripe-signature': 'sig' }, rawBody: '{}' }, result);
    Module._load = original;
    return result;
  };
  try {
    assert.equal((await webhook('checkout.session.completed')).statusCode, 200);
  } finally {
    global.fetch = originalFetch;
  }
  const booking = database.documents.get('bookings/c1');
  assert.equal(booking.paymentStatus, 'Paid');
  assert.equal(booking.amountPaid, 995);
  assert.equal(booking.holdExpiresAt, undefined, 'hold field is not kept on the booking');
  assert.equal(booking.carModel, 'Volvo V70');
  assert.equal(booking.comment, 'Ring innan');
  assert.equal(database.documents.get('availability/c1').duration, 180, 'the time is now permanently occupied');
  assert.equal(database.documents.has('pendingBookings/c1'), false);
  const owner = emails.find(email => /^Ny bokning/.test(email.body.subject));
  assert.ok(owner, 'owner notification sent');
  for (const expected of [/Bokningsnummer: c1/, /Gästbokning/, /Kund/, /ABC123/, /Volvo V70/, /Ring innan/, /Betald/, /0701234567/, /kund@example\.test/]) assert.match(owner.body.text, expected);
  const confirmation = emails.find(email => /Bokningsbekräftelse/.test(email.body.subject));
  assert.match(confirmation.body.text, /Bilmodell: Volvo V70/);
  assert.match(confirmation.body.text, /Kommentar: Ring innan/);
  assert.match(confirmation.body.text, /Storlek: Mellan/);

  // Abandoned checkout: Stripe tells us the session expired, so the held time is released.
  database.documents.set('pendingBookings/c2', { ...database.documents.get('pendingBookings/c2'), stripeCheckoutSessionId: 'cs_x', holdExpiresAt: { toMillis: () => Date.now() + 60000 } });
  const expired = respond();
  const expiredEndpoints = loadEndpoints({ database, stripeClass: class { constructor() { this.webhooks = { constructEvent: () => ({ type: 'checkout.session.expired', created: 1, data: { object: { id: 'cs_x', client_reference_id: 'c2', metadata: { holdBooking: 'true' } } } }) }; } } });
  await expiredEndpoints.stripeWebhook({ method: 'POST', headers: { 'stripe-signature': 'sig' }, rawBody: '{}' }, expired);
  assert.equal(database.documents.has('pendingBookings/c2'), false, 'held time released when the checkout expires');
});
