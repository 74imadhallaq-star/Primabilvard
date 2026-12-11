'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { addCalendarMonths, createInstallmentSchedule, createFixedTermScheduleFromSubscription } = require('../membership-checkout');

const enabled = process.env.PRIMABILVARD_STRIPE_SANDBOX_TEST === '1';
const stripeCli = process.env.STRIPE_CLI_PATH || `${process.env.HOME}/.local/bin/stripe`;
const sandboxProfile = 'primabilvard-sandbox';

function flatten(value, prefix = '', result = []) {
  if (value === undefined || value === null) return result;
  if (typeof value !== 'object') {
    result.push(`${prefix}=${value}`);
    return result;
  }
  Object.entries(value).forEach(([key, child]) => flatten(child, prefix ? `${prefix}[${key}]` : key, result));
  return result;
}

function stripeRequest(method, path, body, options = {}) {
  const command = [method, path, '--project-name', sandboxProfile, '--stripe-version', '2025-02-24.acacia'];
  if (method === 'delete') command.push('--confirm');
  for (const entry of flatten(body)) command.push('-d', entry);
  if (options.idempotencyKey) command.push('--idempotency', options.idempotencyKey);
  const output = execFileSync(stripeCli, command, { encoding: 'utf8', env: { ...process.env, STRIPE_API_KEY: '' } });
  return JSON.parse(output);
}

for (const scenario of [
  { planId: 'standard', period: '6', monthlyAmount: 62550, firstAmount: 52550 },
  { planId: 'premium', period: '12', monthlyAmount: 134550, firstAmount: 124550 },
  { planId: 'standard', period: '6', monthlyAmount: 62550, firstAmount: 52550, declined: true }
]) test(`sandbox ${scenario.declined ? 'declines' : 'pays'} the first ${scenario.period}-month ${scenario.planId} installment`, { skip: !enabled }, async () => {
  const identity = execFileSync(stripeCli, ['login', 'list', '--project-name', sandboxProfile], { encoding: 'utf8' });
  assert.match(identity, /acct_1T9rCrRpvblImva5\s+sandbox/);
  const clock = stripeRequest('post', '/v1/test_helpers/test_clocks', {
    frozen_time: Math.floor(Date.now() / 1000), name: 'Prima membership integration test'
  });
  assert.equal(clock.livemode, false);

  try {
    const customer = stripeRequest('post', '/v1/customers', {
      name: 'Prima integration test', test_clock: clock.id,
      payment_method: scenario.declined ? 'pm_card_chargeCustomerFail' : 'pm_card_visa'
    });
    assert.equal(customer.livemode, false);
    const methods = stripeRequest('get', '/v1/payment_methods', { customer: customer.id, type: 'card' });
    const paymentMethod = methods.data[0];
    assert.ok(paymentMethod?.id, 'Stripe test card was not attached to the test customer');

    const stripe = {
      paymentMethods: { retrieve: async id => stripeRequest('get', `/v1/payment_methods/${id}`) },
      prices: { create: async (params, options) => stripeRequest('post', '/v1/prices', params, options) },
      coupons: { create: async (params, options) => stripeRequest('post', '/v1/coupons', params, options) },
      subscriptionSchedules: { create: async (params, options) => stripeRequest('post', '/v1/subscription_schedules', params, options) }
    };
    const reservation = { planId: scenario.planId, period: scenario.period, paymentOption: 'installments', newMember: true, attemptId: randomUUID() };
    const schedule = await createInstallmentSchedule({ stripe, uid: 'sandbox-integration-test', reservation, customerId: customer.id, paymentMethodId: paymentMethod.id });
    assert.equal(schedule.livemode, false);
    assert.equal(schedule.end_behavior, 'cancel');
    assert.equal(schedule.phases.length, 1);
    assert.equal(schedule.metadata.firebaseUid, 'sandbox-integration-test');
    assert.equal(
      schedule.phases[0].end_date,
      addCalendarMonths(schedule.phases[0].start_date * 1000, Number(scenario.period)) / 1000
    );
    const priceId = typeof schedule.phases[0].items[0].price === 'string'
      ? schedule.phases[0].items[0].price : schedule.phases[0].items[0].price.id;
    const price = stripeRequest('get', `/v1/prices/${priceId}`);
    assert.equal(price.unit_amount, scenario.monthlyAmount);
    const invoices = stripeRequest('get', '/v1/invoices', { customer: customer.id, limit: 10 });
    assert.ok(invoices.data.length > 0, 'Initial invoice was not created');
    const firstInvoice = invoices.data[0];
    assert.equal(firstInvoice.amount_due, scenario.firstAmount);
    const finalizedInvoice = firstInvoice.status === 'draft'
      ? stripeRequest('post', `/v1/invoices/${firstInvoice.id}/finalize`, {})
      : firstInvoice;
    if (scenario.declined) {
      const paymentResult = stripeRequest('post', `/v1/invoices/${firstInvoice.id}/pay`, {});
      assert.notEqual(paymentResult.status, 'paid');
      const unpaidInvoice = stripeRequest('get', `/v1/invoices/${firstInvoice.id}`);
      assert.equal(unpaidInvoice.status, 'open');
      assert.equal(unpaidInvoice.amount_paid, 0);
      return;
    }
    const paidInvoice = finalizedInvoice.status === 'paid'
      ? finalizedInvoice
      : stripeRequest('post', `/v1/invoices/${firstInvoice.id}/pay`, {});
    assert.equal(paidInvoice.livemode, false);
    assert.equal(paidInvoice.status, 'paid');
    assert.equal(paidInvoice.amount_paid, scenario.firstAmount);
  } finally {
    stripeRequest('delete', `/v1/test_helpers/test_clocks/${clock.id}`);
  }
});

for (const termMonths of [6, 12]) test(`sandbox converts a paid subscription into a fixed ${termMonths}-month installment term`, { skip: !enabled }, async () => {
  const clock = stripeRequest('post', '/v1/test_helpers/test_clocks', {
    frozen_time: Math.floor(Date.now() / 1000), name: 'Prima fixed term conversion test'
  });
  try {
    const customer = stripeRequest('post', '/v1/customers', {
      name: 'Prima fixed term test', test_clock: clock.id, payment_method: 'pm_card_visa'
    });
    const methods = stripeRequest('get', '/v1/payment_methods', { customer: customer.id, type: 'card' });
    const paymentMethodId = methods.data[0].id;
    const price = stripeRequest('post', '/v1/prices', {
      currency: 'sek', unit_amount: 62550, recurring: { interval: 'month' },
      product_data: { name: 'Prima fixed term sandbox test' }
    });
    const attemptId = randomUUID();
    const subscription = stripeRequest('post', '/v1/subscriptions', {
      customer: customer.id, default_payment_method: paymentMethodId,
      payment_behavior: 'error_if_incomplete', items: [{ price: price.id }],
      metadata: {
        firebaseUid: 'sandbox-fixed-term-test', planId: 'standard', period: String(termMonths),
        paymentOption: 'installments', membershipAttemptId: attemptId
      }
    });
    assert.equal(subscription.status, 'active');
    const stripe = {
      subscriptionSchedules: {
        create: (params, options) => stripeRequest('post', '/v1/subscription_schedules', params, options),
        retrieve: id => stripeRequest('get', `/v1/subscription_schedules/${id}`),
        update: (id, params, options) => stripeRequest('post', `/v1/subscription_schedules/${id}`, params, options)
      }
    };
    const schedule = await createFixedTermScheduleFromSubscription({
      stripe,
      uid: 'sandbox-fixed-term-test',
      reservation: { planId: 'standard', period: String(termMonths), paymentOption: 'installments', attemptId },
      subscription
    });
    assert.equal(schedule.status, 'active');
    assert.equal(schedule.end_behavior, 'cancel');
    assert.equal(schedule.metadata.firebaseUid, 'sandbox-fixed-term-test');
    assert.equal(schedule.phases[0].end_date, addCalendarMonths(schedule.phases[0].start_date * 1000, termMonths - 1) / 1000);
  } finally {
    stripeRequest('delete', `/v1/test_helpers/test_clocks/${clock.id}`);
  }
});