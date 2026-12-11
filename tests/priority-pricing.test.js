'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MEMBERSHIP_CATALOG, memberPrice } = require('../membership-pricing');
const { priceMemberBooking, stripeLineItemsFromBookingLines } = require('../booking-membership-pricing');

const SERVICE_PRICES = {
  basic: { small: 199, medium: 249, large: 279 },
  premium: { small: 399, medium: 449, large: 479 },
  inout: { small: 1000, medium: 1300, large: 1500 },
  interior: { small: 1500, medium: 1700, large: 1900 },
  ceramic: { small: 3499, medium: 3799, large: 3999 },
  'asphalt-removal': { small: 449, medium: 549, large: 629 },
  'tire-change': { small: 500, medium: 500, large: 500 },
  'brake-service': { small: 1200, medium: 1200, large: 1200 },
  'big-service': { small: 2000, medium: 2000, large: 2000 }
};
const EXTRAS = { wax: { label: 'Vax', price: 100 }, 'quick-wax': { label: 'Snabbvax', price: 100 }, 'seats-2': { label: 'Klädseltvätt', price: 399 } };
const CAR_SERVICES = new Set(['tire-change', 'brake-service', 'big-service']);
const PLANS = Object.keys(MEMBERSHIP_CATALOG);
const startedAt = new Date('2026-12-01T12:00:00Z');
const DATE = '2026-12-15';

const membershipFor = planId => ({ status: 'active', planId, period: 'monthly', startedAt });

function linesFor(services, extras = [], size = 'medium') {
  const washService = services.find(id => !CAR_SERVICES.has(id));
  return [
    ...services.map(id => ({ id: `service:${id}`, kind: 'service', serviceId: id, wash: id === washService, label: id, amount: SERVICE_PRICES[id][size] })),
    ...extras.map(id => ({ id: `extra:${id}`, kind: 'extra', extraId: id, label: EXTRAS[id].label, amount: EXTRAS[id].price }))
  ];
}

function price({ membership, services, extras = [], bookings = [], size = 'medium' }) {
  return priceMemberBooking({
    membership, lines: linesFor(services, extras, size), services, size, date: DATE, bookings, selectedExtras: extras,
    servicePrices: SERVICE_PRICES, extrasCatalog: EXTRAS, carServiceIds: CAR_SERVICES
  });
}

const dueOf = (result, id) => result.pricing.lines.find(line => line.id === id).amountDue;
const usedWashes = (count, type = 'complete') => Array.from({ length: count }, (_, index) => ({
  date: `2026-12-${String(2 + index).padStart(2, '0')}`, membershipCredit: 449, membershipCreditType: type, membershipWashStatus: 'reserved'
}));

test('an included wash alone costs 0 kr for every package', () => {
  for (const planId of PLANS) {
    const result = price({ membership: membershipFor(planId), services: ['premium'] });
    assert.equal(result.pricing.amountDue, 0, planId);
    assert.equal(result.pricing.lines[0].included, true, planId);
    assert.equal(result.creditBenefit.type, 'complete', planId);
  }
});

test('included wash + one Service item: only the service is paid, with the member discount', () => {
  for (const planId of PLANS) {
    const rate = MEMBERSHIP_CATALOG[planId].discountRate;
    const result = price({ membership: membershipFor(planId), services: ['premium', 'tire-change'] });
    assert.equal(dueOf(result, 'service:premium'), 0, planId);
    assert.equal(result.pricing.amountDue, memberPrice(500, rate), planId);
  }
});

test('the example from the brief: Premium, included wash + 2 000 kr service = 1 600 kr', () => {
  const result = price({ membership: membershipFor('premium'), services: ['premium', 'big-service'] });
  assert.deepEqual(result.pricing.lines.map(line => line.amountDue), [0, 1600]);
  assert.equal(result.pricing.amountDue, 1600);
});

test('included wash + several services and extras: only what is not included is paid', () => {
  for (const planId of PLANS) {
    const plan = MEMBERSHIP_CATALOG[planId];
    const result = price({ membership: membershipFor(planId), services: ['premium', 'tire-change', 'brake-service'], extras: ['wax'] });
    const waxIncluded = plan.waxCredits > 0;
    const expected = memberPrice(500, plan.discountRate) + memberPrice(1200, plan.discountRate) + (waxIncluded ? 0 : memberPrice(100, plan.discountRate));
    assert.equal(dueOf(result, 'service:premium'), 0, planId);
    assert.equal(dueOf(result, 'extra:wax'), waxIncluded ? 0 : memberPrice(100, plan.discountRate), planId);
    assert.equal(Math.round(result.pricing.amountDue * 100), Math.round(expected * 100), planId);
  }
});

test('a service that contains a wash gets the included wash value deducted before the member discount', () => {
  for (const planId of PLANS) {
    const rate = MEMBERSHIP_CATALOG[planId].discountRate;
    const rekond = price({ membership: membershipFor(planId), services: ['interior'] });
    assert.equal(rekond.pricing.lines[0].creditAmount, 449, `${planId} credit`);
    assert.equal(rekond.pricing.amountDue, memberPrice(1700 - 449, rate), `${planId} rekond`);
    const exterior = price({ membership: membershipFor(planId), services: ['asphalt-removal'] });
    assert.equal(exterior.creditBenefit.type, 'basic');
    assert.equal(exterior.pricing.amountDue, memberPrice(549 - 249, rate), `${planId} asphalt`);
  }
});

test('with no included washes left the wash is full price minus the member discount', () => {
  for (const planId of PLANS) {
    const plan = MEMBERSHIP_CATALOG[planId];
    const bookings = usedWashes(plan.completeWashes);
    const result = price({ membership: membershipFor(planId), services: ['premium'], bookings });
    assert.equal(result.creditBenefit.value, 0, planId);
    assert.equal(result.pricing.amountDue, memberPrice(449, plan.discountRate), planId);
    const interior = price({ membership: membershipFor(planId), services: ['interior'], bookings });
    assert.equal(interior.pricing.amountDue, memberPrice(1700, plan.discountRate), `${planId} rekond exhausted`);
  }
});

test('the balance drops when a wash is booked and is restored when it is cancelled', () => {
  for (const planId of PLANS) {
    const plan = MEMBERSHIP_CATALOG[planId];
    const before = price({ membership: membershipFor(planId), services: ['premium'] });
    assert.equal(before.usage.complete.remaining, plan.completeWashes);
    const booked = usedWashes(1);
    const after = price({ membership: membershipFor(planId), services: ['premium'], bookings: booked });
    assert.equal(after.usage.complete.remaining, plan.completeWashes - 1, `${planId} reserved`);
    const cancelled = price({ membership: membershipFor(planId), services: ['premium'], bookings: [{ ...booked[0], paymentStatus: 'cancelled', membershipWashStatus: 'released' }] });
    assert.equal(cancelled.usage.complete.remaining, plan.completeWashes, `${planId} cancelled`);
  }
});

test('guests and customers without membership pay full price', () => {
  for (const membership of [null, undefined, { status: 'inactive', planId: 'premium', period: 'monthly', startedAt }]) {
    const result = price({ membership, services: ['premium', 'tire-change'], extras: ['wax'] });
    assert.equal(result.pricing.amountDue, 449 + 500 + 100);
    assert.equal(result.pricing.includedCount, 0);
    assert.equal(result.discountRate, 0);
  }
});

test('when the usage cannot be loaded no credit is granted but the member discount still applies', () => {
  const result = price({ membership: membershipFor('premium'), services: ['premium', 'tire-change'], bookings: null });
  assert.equal(result.pricing.amountDue, memberPrice(449, 0.20) + memberPrice(500, 0.20));
});

test('the Stripe amount equals the summary total and skips the included rows', () => {
  for (const planId of PLANS) {
    const result = price({ membership: membershipFor(planId), services: ['interior', 'tire-change'], extras: ['wax'] });
    const stripeCents = stripeLineItemsFromBookingLines(result.pricing.lines).reduce((sum, item) => sum + item.price_data.unit_amount * item.quantity, 0);
    assert.equal(stripeCents, Math.round(result.pricing.amountDue * 100), planId);
  }
});

test('a legacy membership with period "test" still receives credits and discounts', () => {
  const result = price({ membership: { ...membershipFor('premium'), period: 'test' }, services: ['premium', 'tire-change'] });
  assert.equal(result.pricing.amountDue, 400);
});
