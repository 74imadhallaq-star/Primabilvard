'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { membershipPeriodUsage } = require('../membership-benefits');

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
  assert.equal(emails.length, 1, 'one confirmation email');
  assert.match(emails[0].body.text, /Ingår i ditt medlemskap/, 'receipt lists included rows');
  assert.match(emails[0].body.text, /0 kr/, 'receipt shows the real amount');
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
