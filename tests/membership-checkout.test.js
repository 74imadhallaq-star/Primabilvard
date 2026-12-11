'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { reserveMembershipCheckout, membershipIsActive, membershipCanBeCancelled, membershipMinimumTermEnd, addCalendarMonths, createInstallmentSchedule, createFixedTermScheduleFromSubscription, createStripeMembershipSession, activateMembershipCheckout, expireMembershipCheckout } = require('../membership-checkout');

function databaseFixture(initial = {}) {
  const documents = new Map(Object.entries(initial));
  let queue = Promise.resolve();
  return {
    documents,
    collection: collection => ({ doc: id => `${collection}/${id}` }),
    runTransaction(callback) {
      const run = queue.then(() => callback({
        get: async ref => ({ exists: documents.has(ref), data: () => documents.get(ref) }),
        set: (ref, data) => documents.set(ref, data)
      }));
      queue = run.catch(() => {});
      return run;
    }
  };
}

const request = { uid: 'user', planId: 'standard', period: '6', paymentOption: 'upfront', now: 1000000 };
const verified = { 'membershipCheckoutState/user': { newMemberVerified: true } };

test('concurrent identical checkouts share one reservation and different choices are rejected', async () => {
  const database = databaseFixture(verified);
  const [first, second] = await Promise.all([
    reserveMembershipCheckout({ ...request, database }),
    reserveMembershipCheckout({ ...request, database })
  ]);
  assert.equal(first.attemptId, second.attemptId);
  assert.equal(first.newMember, true);
  await assert.rejects(reserveMembershipCheckout({ ...request, planId: 'plus', database }), /pågår/);
});

test('past memberships cannot claim the new-member discount', async () => {
  const database = databaseFixture({ 'customers/user': { membership: { status: 'inactive' } } });
  const reservation = await reserveMembershipCheckout({ ...request, database });
  assert.equal(reservation.newMember, false);
});

test('accounts without protected membership history qualify for the first-member offer', async () => {
  const standard = await reserveMembershipCheckout({ ...request, database: databaseFixture() });
  assert.equal(standard.newMember, true);
  const start = await reserveMembershipCheckout({ ...request, planId: 'start', database: databaseFixture() });
  assert.equal(start.newMember, true);
});

test('active memberships, unresolved subscriptions and old pending sessions fail closed', async () => {
  for (const customer of [
    { membership: { status: 'active', period: 'monthly' } },
    { membership: { status: 'active', period: '6' } },
    { membership: { status: 'inactive', stripeSubscriptionId: 'sub_old' } },
    { membershipCheckout: { status: 'pending' } }
  ]) {
    await assert.rejects(reserveMembershipCheckout({ ...request, database: databaseFixture({ 'customers/user': customer }) }));
  }
});

test('installments can be reserved and fixed-term access expires at its recorded end', async () => {
  const reservation = await reserveMembershipCheckout({ ...request, paymentOption: 'installments', database: databaseFixture() });
  assert.equal(reservation.paymentOption, 'installments');
  assert.equal(membershipIsActive({ status: 'active', period: '6', currentPeriodEnd: { toMillis: () => 100 } }, 100), false);
  assert.equal(membershipIsActive({ status: 'active', period: '6' }), false);
  assert.equal(new Date(addCalendarMonths(Date.parse('2024-08-31T12:00:00Z'), 6)).toISOString(), '2025-02-28T12:00:00.000Z');
});

test('monthly memberships can be cancelled only after the three-month minimum term', () => {
  const startedAt = new Date('2026-01-31T12:00:00Z');
  const membership = { period: 'monthly', startedAt };
  assert.equal(new Date(membershipMinimumTermEnd(membership)).toISOString(), '2026-04-30T12:00:00.000Z');
  assert.equal(membershipCanBeCancelled(membership, Date.parse('2026-04-29T12:00:00Z')), false);
  assert.equal(membershipCanBeCancelled(membership, Date.parse('2026-04-30T12:00:00Z')), true);
  assert.equal(membershipCanBeCancelled({ period: 'monthly' }, Date.parse('2026-12-11T00:00:00Z')), false);
  assert.equal(membershipCanBeCancelled({ period: '3' }), false);
  assert.equal(membershipCanBeCancelled({ period: '6' }), false);
  assert.equal(membershipCanBeCancelled({ period: '12' }), false);
  assert.equal(membershipCanBeCancelled({ period: '6', status: 'active' }), false);
});

test('installment schedule has a fixed term, one-time discount and stable idempotency keys', async () => {
  const calls = [];
  const stripe = {
    paymentMethods: { retrieve: async () => ({ customer: 'cus_1' }) },
    prices: { create: async (params, options) => { calls.push({ operation: 'price', params, options }); return { id: 'price_1' }; } },
    coupons: { create: async (params, options) => { calls.push({ operation: 'coupon', params, options }); return { id: 'coupon_1' }; } },
    subscriptionSchedules: { create: async (params, options) => { calls.push({ operation: 'schedule', params, options }); return { id: 'sched_1' }; } }
  };
  const reservation = { planId: 'standard', period: '6', paymentOption: 'installments', newMember: true, attemptId: 'attempt' };
  const schedule = await createInstallmentSchedule({ stripe, uid: 'user', reservation, customerId: 'cus_1', paymentMethodId: 'pm_1' });
  assert.equal(schedule.id, 'sched_1');
  assert.equal(calls[0].params.unit_amount, 62550);
  assert.equal(calls[1].params.amount_off, 10000);
  assert.equal(calls[1].params.duration, 'once');
  assert.equal(calls[2].params.end_behavior, 'cancel');
  assert.equal(calls[2].params.phases[0].iterations, 6);
  assert.equal(calls[2].params.phases[0].discounts[0].coupon, 'coupon_1');
  assert.equal(calls[2].params.default_settings.default_payment_method, 'pm_1');
  assert.equal(calls[2].options.idempotencyKey, 'membership-installment-schedule-attempt');
  await assert.rejects(createInstallmentSchedule({ stripe, uid: 'user', reservation, customerId: 'cus_1' }), /verifieras/);
  await assert.rejects(createInstallmentSchedule({ stripe, uid: 'user', reservation, customerId: 'cus_other', paymentMethodId: 'pm_1' }), /tillhör inte/);
  assert.equal(calls.length, 3);
});

test('twelve-month schedules stop after twelve payments and Start has no coupon', async () => {
  const calls = [];
  const stripe = {
    paymentMethods: { retrieve: async () => ({ customer: 'cus_1' }) },
    prices: { create: async (params, options) => { calls.push({ operation: 'price', params, options }); return { id: 'price_1' }; } },
    coupons: { create: async (params, options) => { calls.push({ operation: 'coupon', params, options }); return { id: 'coupon_1' }; } },
    subscriptionSchedules: { create: async (params, options) => { calls.push({ operation: 'schedule', params, options }); return { id: 'sched_1' }; } }
  };
  const reservation = { planId: 'start', period: '12', paymentOption: 'installments', newMember: true, attemptId: 'annual' };
  await createInstallmentSchedule({ stripe, uid: 'user', reservation, customerId: 'cus_1', paymentMethodId: 'pm_1' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].params.unit_amount, 44550);
  assert.equal(calls[1].params.end_behavior, 'cancel');
  assert.equal(calls[1].params.phases[0].iterations, 12);
  assert.equal(calls[1].params.phases[0].discounts, undefined);
  assert.equal(calls[1].params.phases[0].metadata.paymentOption, 'installments');
});

test('adopts the paid subscription and limits it to the remaining fixed-term payments', async () => {
  const calls = [];
  const startDate = Date.parse('2026-01-31T12:00:00Z') / 1000;
  const stripe = {
    subscriptionSchedules: {
      create: async (params, options) => {
        calls.push({ operation: 'create', params, options });
        return { id: 'sched_1', phases: [{ start_date: startDate, items: [{ price: { id: 'price_1' }, quantity: 1 }] }] };
      },
      update: async (id, params, options) => {
        calls.push({ operation: 'update', id, params, options });
        return { id, ...params, phases: [{ ...params.phases[0], end_date: addCalendarMonths(startDate * 1000, 5) / 1000 }] };
      }
    }
  };
  const reservation = { planId: 'standard', period: '6', paymentOption: 'installments', attemptId: 'fixed-term' };
  const subscription = {
    id: 'sub_1', status: 'active', metadata: {
      firebaseUid: 'user', planId: 'standard', period: '6', paymentOption: 'installments', membershipAttemptId: 'fixed-term'
    }
  };
  const schedule = await createFixedTermScheduleFromSubscription({ stripe, uid: 'user', reservation, subscription });
  assert.equal(calls[0].params.from_subscription, 'sub_1');
  assert.equal(calls[0].options.idempotencyKey, 'membership-schedule-adopt-fixed-term');
  assert.equal(calls[1].params.end_behavior, 'cancel');
  assert.equal(calls[1].params.phases[0].iterations, 5);
  assert.equal(calls[1].params.phases[0].items[0].price, 'price_1');
  assert.equal(calls[1].options.idempotencyKey, 'membership-schedule-lock-fixed-term');
  assert.equal(schedule.phases[0].end_date, addCalendarMonths(startDate * 1000, 5) / 1000);
});

test('Stripe receives a one-time 100 SEK coupon and stable idempotency keys', async () => {
  const calls = [];
  const stripe = {
    coupons: { create: async (params, options) => { calls.push({ params, options }); return { id: 'coupon' }; } },
    checkout: { sessions: { create: async (params, options) => { calls.push({ params, options }); return { id: 'cs_1' }; } } }
  };
  const reservation = { planId: 'plus', period: 'monthly', paymentOption: 'monthly', newMember: true, attemptId: 'attempt', expiresAt: 12345 };
  await createStripeMembershipSession({ stripe, uid: 'user', reservation, siteUrl: 'https://example.test' });
  assert.equal(calls[0].params.amount_off, 10000);
  assert.equal(calls[0].params.duration, 'once');
  assert.equal(calls[0].options.idempotencyKey, 'membership-coupon-attempt');
  assert.equal(calls[1].params.line_items[0].price_data.unit_amount, 99500);
  assert.equal(calls[1].params.subscription_data.metadata.membershipAttemptId, 'attempt');
  assert.equal(calls[1].options.idempotencyKey, 'membership-session-attempt');
  calls.length = 0;
  await createStripeMembershipSession({ stripe, uid: 'user', reservation: { ...reservation, period: '6', paymentOption: 'upfront' }, siteUrl: 'https://example.test' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].params.line_items[0].price_data.unit_amount, 527300);
  assert.equal(calls[1].params.mode, 'payment');
  assert.deepEqual(calls[1].params.discounts, [{ coupon: 'coupon' }]);
  calls.length = 0;
  await createStripeMembershipSession({ stripe, uid: 'user', reservation: { ...reservation, period: '6', paymentOption: 'installments' }, siteUrl: 'https://example.test' });
  assert.equal(calls[1].params.mode, 'subscription');
  assert.equal(calls[1].params.line_items[0].price_data.unit_amount, 89550);
  assert.equal(calls[1].params.subscription_data.metadata.paymentOption, 'installments');
});

test('only the paid matching session activates, and retries do not restart the term', async () => {
  const database = databaseFixture(verified);
  const state = await reserveMembershipCheckout({ ...request, database });
  const session = {
    id: 'cs_1', client_reference_id: 'user', mode: 'payment', payment_status: 'paid', currency: 'sek', amount_total: 365300,
    metadata: { firebaseUid: 'user', membershipAttemptId: state.attemptId, planId: 'standard', period: '6', paymentOption: 'upfront' }
  };
  const options = { database, session, eventCreated: 1704067200, timestamp: value => value, serverTimestamp: () => 'now' };
  assert.equal(await activateMembershipCheckout({ ...options, session: { ...session, payment_status: 'unpaid' } }), false);
  assert.equal(await activateMembershipCheckout({ ...options, session: { ...session, metadata: { ...session.metadata, membershipAttemptId: 'wrong' } } }), false);
  await assert.rejects(activateMembershipCheckout({ ...options, session: { ...session, amount_total: 1 } }), /stämmer inte/);
  assert.equal(await activateMembershipCheckout(options), true);
  const original = database.documents.get('customers/user').membership.currentPeriodEnd;
  assert.equal(await activateMembershipCheckout({ ...options, eventCreated: 1800000000 }), true);
  assert.equal(database.documents.get('customers/user').membership.currentPeriodEnd, original);
  assert.equal(await expireMembershipCheckout({ database, session }), false);
});

test('a fixed-term membership activates only after the first payment and valid Stripe schedule', async () => {
  const database = databaseFixture(verified);
  const state = await reserveMembershipCheckout({ ...request, period: '6', paymentOption: 'installments', database });
  const startDate = Date.parse('2026-01-31T12:00:00Z') / 1000;
  const endDate = addCalendarMonths(startDate * 1000, 5) / 1000;
  const session = {
    id: 'cs_installment', client_reference_id: 'user', mode: 'subscription', payment_status: 'paid',
    currency: 'sek', amount_total: 52550, subscription: 'sub_installment', customer: 'cus_1',
    metadata: { firebaseUid: 'user', membershipAttemptId: state.attemptId, planId: 'standard', period: '6', paymentOption: 'installments' }
  };
  const subscription = {
    id: 'sub_installment', status: 'active',
    metadata: { firebaseUid: 'user', membershipAttemptId: state.attemptId, planId: 'standard', period: '6', paymentOption: 'installments' }
  };
  const schedule = {
    id: 'sched_installment', status: 'active', end_behavior: 'cancel',
    metadata: { firebaseUid: 'user', membershipAttemptId: state.attemptId },
    phases: [{ start_date: startDate, end_date: endDate }]
  };
  const options = {
    database, session, subscription, schedule, eventCreated: startDate,
    timestamp: value => ({ toMillis: () => value }), serverTimestamp: () => 'now'
  };
  assert.equal(await activateMembershipCheckout({ ...options, session: { ...session, payment_status: 'unpaid' } }), false);
  await assert.rejects(activateMembershipCheckout({ ...options, schedule: { ...schedule, end_behavior: 'release' } }), /bindningstid/);
  assert.equal(await activateMembershipCheckout(options), true);
  const membership = database.documents.get('customers/user').membership;
  assert.equal(membership.period, '6');
  assert.equal(membership.paymentOption, 'installments');
  assert.equal(membership.stripeSubscriptionScheduleId, 'sched_installment');
  assert.equal(membership.currentPeriodEnd.toMillis(), endDate * 1000);
});

test('expired attempts cannot activate after a new checkout starts', async () => {
  const database = databaseFixture(verified);
  const first = await reserveMembershipCheckout({ ...request, database });
  const session = { id: 'cs_old', metadata: { firebaseUid: 'user', membershipAttemptId: first.attemptId } };
  assert.equal(await expireMembershipCheckout({ database, session }), true);
  const next = await reserveMembershipCheckout({ ...request, database });
  assert.notEqual(first.attemptId, next.attemptId);
  assert.equal(await activateMembershipCheckout({ database, session: { ...session, client_reference_id: 'user', payment_status: 'paid' } }), false);
});

test('a completed first membership permanently prevents another new-member discount', async () => {
  const database = databaseFixture(verified);
  const state = await reserveMembershipCheckout({ ...request, database });
  const session = {
    id: 'cs_1', client_reference_id: 'user', mode: 'payment', payment_status: 'paid', currency: 'sek', amount_total: 365300,
    metadata: { firebaseUid: 'user', membershipAttemptId: state.attemptId, planId: 'standard', period: '6', paymentOption: 'upfront' }
  };
  await activateMembershipCheckout({ database, session, eventCreated: 1704067200, timestamp: value => ({ toMillis: () => value }), serverTimestamp: () => 'now' });
  const next = await reserveMembershipCheckout({ ...request, database, now: Date.parse('2025-01-01T00:00:00Z') });
  assert.equal(next.newMember, false);
});

test('webhook activates only paid fixed-term checkouts and ignores stale subscription events', async () => {
  const documents = new Map([['membershipCheckoutState/user', {
    attemptId: 'attempt', planId: 'standard', period: '6', paymentOption: 'installments',
    newMember: true, status: 'pending', createdAtMs: Date.now()
  }]]);
  const reference = (collection, id) => ({
    key: `${collection}/${id}`,
    get: async () => ({ exists: documents.has(`${collection}/${id}`), data: () => documents.get(`${collection}/${id}`) }),
    set: async value => documents.set(`${collection}/${id}`, { ...(documents.get(`${collection}/${id}`) || {}), ...value }),
    delete: async () => documents.delete(`${collection}/${id}`)
  });
  const database = {
    collection: collection => ({ doc: id => reference(collection, id) }),
    runTransaction: callback => callback({
      get: async ref => ({ exists: documents.has(ref.key), data: () => documents.get(ref.key) }),
      set: (ref, value) => documents.set(ref.key, value)
    })
  };
  const startDate = Date.parse('2026-01-31T12:00:00Z') / 1000;
  const endDate = addCalendarMonths(startDate * 1000, 5) / 1000;
  const session = {
    id: 'cs_installment', client_reference_id: 'user', mode: 'subscription', payment_status: 'unpaid',
    currency: 'sek', amount_total: 52550, subscription: 'sub_current', customer: 'cus_1',
    metadata: { firebaseUid: 'user', membershipAttemptId: 'attempt', planId: 'standard', period: '6', paymentOption: 'installments' }
  };
  let event = { type: 'checkout.session.completed', created: 1704067200, data: { object: session } };
  const subscription = {
    id: 'sub_current', status: 'active',
    metadata: { firebaseUid: 'user', membershipAttemptId: 'attempt', planId: 'standard', period: '6', paymentOption: 'installments' }
  };
  class StripeStub {
    constructor() {
      this.webhooks = { constructEvent: () => event };
      this.subscriptions = { retrieve: async () => subscription };
      this.subscriptionSchedules = {
        create: async () => ({ id: 'sched_current', phases: [{ start_date: startDate, items: [{ price: { id: 'price_1' }, quantity: 1 }] }] }),
        update: async (id, params) => ({ id, status: 'active', ...params, phases: [{ ...params.phases[0], end_date: endDate }] })
      };
    }
  }
  const firestore = () => database;
  firestore.Timestamp = { fromMillis: value => ({ toMillis: () => value }) };
  firestore.FieldValue = { serverTimestamp: () => 'now' };
  const admin = { initializeApp() {}, firestore };
  const originalLoad = Module._load;
  let webhook;
  try {
    Module._load = function(requested, parent, isMain) {
      if (requested === 'firebase-functions/v2/https') return { onRequest: (options, handler) => handler };
      if (requested === 'firebase-functions/params') return { defineSecret: () => ({ value: () => 'test' }), defineString: () => ({ value: () => 'test' }) };
      if (requested === 'firebase-admin') return admin;
      if (requested === 'stripe') return StripeStub;
      return originalLoad.call(this, requested, parent, isMain);
    };
    webhook = require('../index').stripeWebhook;
  } finally {
    Module._load = originalLoad;
  }
  const response = { status() { return this; }, send() { return this; } };
  const invoke = () => webhook({ method: 'POST', headers: { 'stripe-signature': 'test' }, rawBody: Buffer.alloc(0) }, response);
  await invoke();
  assert.equal(documents.has('customers/user'), false);
  session.payment_status = 'paid';
  await invoke();
  const activeMembership = documents.get('customers/user').membership;
  assert.equal(activeMembership.stripeSubscriptionId, 'sub_current');
  assert.equal(activeMembership.stripeSubscriptionScheduleId, 'sched_current');
  assert.equal(activeMembership.period, '6');
  event = { type: 'customer.subscription.updated', data: { object: { id: 'sub_old', status: 'active', metadata: { firebaseUid: 'user' } } } };
  await invoke();
  assert.equal(documents.get('customers/user').membership.stripeSubscriptionId, 'sub_current');
});