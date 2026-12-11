'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

function createDatabase(initial = {}) {
  const documents = new Map(Object.entries(initial));
  const reference = (collection, id) => ({
    path: `${collection}/${id}`,
    get: async () => ({ exists: documents.has(`${collection}/${id}`), data: () => documents.get(`${collection}/${id}`) }),
    set: async (value, options = {}) => documents.set(`${collection}/${id}`, options.merge
      ? { ...(documents.get(`${collection}/${id}`) || {}), ...value }
      : value),
    delete: async () => documents.delete(`${collection}/${id}`)
  });
  const database = {
    documents,
    collection: collection => ({
      doc: id => reference(collection, id),
      where: () => ({ get: async () => ({ docs: [] }) })
    }),
    runTransaction: callback => callback({
      get: async ref => ({ exists: documents.has(ref.path), data: () => documents.get(ref.path) }),
      set: (ref, value) => documents.set(ref.path, value)
    })
  };
  return database;
}

async function loadCheckoutHandler({ database, stripeClass }) {
  const firestore = () => database;
  firestore.Timestamp = { fromMillis: value => ({ toMillis: () => value }) };
  firestore.FieldValue = { serverTimestamp: () => 'now' };
  const admin = {
    initializeApp() {},
    firestore,
    auth: () => ({ verifyIdToken: async () => ({ uid: 'user', email: 'new@example.test', name: 'New Member' }) })
  };
  const originalLoad = Module._load;
  delete require.cache[require.resolve('../index')];
  try {
    Module._load = function(requested, parent, isMain) {
      if (requested === 'firebase-functions/v2/https') return { onRequest: (options, handler) => handler };
      if (requested === 'firebase-functions/params') return { defineSecret: () => ({ value: () => 'test' }), defineString: () => ({ value: () => 'test' }) };
      if (requested === 'firebase-admin') return admin;
      if (requested === 'stripe') return stripeClass;
      return originalLoad.call(this, requested, parent, isMain);
    };
    return require('../index').createMembershipCheckout;
  } finally {
    Module._load = originalLoad;
  }
}

test('active checkout derives the new-member discount server-side and creates monthly installments', async () => {
  const database = createDatabase();
  const calls = [];
  class StripeStub {
    constructor() {
      this.customers = {
        create: async () => ({ id: 'cus_test' }),
        update: async () => ({ id: 'cus_test' })
      };
      this.coupons = { create: async (params, options) => { calls.push({ type: 'coupon', params, options }); return { id: 'coupon_new_member' }; } };
      this.checkout = { sessions: { create: async (params, options) => {
        calls.push({ type: 'session', params, options });
        return { id: 'cs_test', url: 'https://checkout.stripe.test/session' };
      } } };
    }
  }
  const handler = await loadCheckoutHandler({ database, stripeClass: StripeStub });
  const response = {
    statusCode: 200,
    set() { return this; },
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; }
  };
  await handler({
    method: 'POST',
    headers: { authorization: 'Bearer test-token' },
      body: { planId: 'standard', period: '6', paymentOption: 'installments', firstMembershipMonth: false, vehicles: ['abc 123'] }
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.url, 'https://checkout.stripe.test/session');
  assert.equal(response.body.amountDue, 525.5);
  assert.equal(calls[0].type, 'coupon');
  assert.equal(calls[0].params.amount_off, 10000);
  assert.equal(calls[0].params.duration, 'once');
  assert.equal(calls[1].type, 'session');
  assert.equal(calls[1].params.mode, 'subscription');
  assert.equal(calls[1].params.line_items[0].price_data.unit_amount, 62550);
  assert.equal(calls[1].params.discounts[0].coupon, 'coupon_new_member');
  assert.equal(calls[1].params.subscription_data.metadata.paymentOption, 'installments');
  assert.ok(calls[1].params.metadata.membershipAttemptId);
  assert.equal(database.documents.get('membershipCheckoutState/user').newMember, true);
  assert.equal(database.documents.get('customers/user').membershipCheckout.status, 'pending');
  assert.equal(database.documents.get('billingAccounts/user').stripeCustomerId, 'cus_test');
});
