'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findVerifiedBillingCustomer } = require('../billing-customer');

function stripeFixture({ subscription, customer, session } = {}) {
  return {
    subscriptions: { retrieve: async () => subscription },
    customers: { retrieve: async () => customer },
    checkout: { sessions: { retrieve: async () => session } }
  };
}

test('uses the subscription customer only when its Firebase UID matches', async () => {
  const stripe = stripeFixture({ subscription: { metadata: { firebaseUid: 'owner' }, customer: 'cus_owner' } });
  assert.equal(await findVerifiedBillingCustomer({ uid: 'owner', membership: { stripeSubscriptionId: 'sub_1' }, orders: [], stripe }), 'cus_owner');
  await assert.rejects(findVerifiedBillingCustomer({ uid: 'other', membership: { stripeSubscriptionId: 'sub_1' }, orders: [], stripe }), /verifieras/);
});

test('accepts a paid order only when the server order and Stripe session match', async () => {
  const stripe = stripeFixture({ session: { metadata: { orderId: 'order_1' }, payment_status: 'paid', customer: 'cus_order' } });
  const order = { id: 'order_1', customerUid: 'owner', status: 'paid', stripeCheckoutSessionId: 'cs_1' };
  assert.equal(await findVerifiedBillingCustomer({ uid: 'owner', orders: [order], stripe }), 'cus_order');
  assert.equal(await findVerifiedBillingCustomer({ uid: 'other', orders: [order], stripe }), null);
  assert.equal(await findVerifiedBillingCustomer({ uid: 'owner', orders: [{ ...order, id: 'order_2' }], stripe }), null);
});

test('rejects a stored Stripe customer without matching Firebase metadata', async () => {
  const stripe = stripeFixture({ customer: { id: 'cus_other', metadata: { firebaseUid: 'other' } } });
  await assert.rejects(findVerifiedBillingCustomer({ uid: 'owner', orders: [], stripe, billingAccount: { stripeCustomerId: 'cus_other' } }), /verifieras/);
});