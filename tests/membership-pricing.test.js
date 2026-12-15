'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MEMBERSHIP_CATALOG, membershipPrice, membershipIsCurrentlyActive, membershipDiscountRate, memberPrice } = require('../membership-pricing');
const { calculateMembershipBookingAmount, calculateMembershipBookingLines, applyMembershipBookingPricing, stripeLineItemsFromBookingLines, buildBookingPriceLines, removeBookingPricingLine, membershipPromotionAmount } = require('../booking-membership-pricing');
const { includedMembershipExtras, membershipBenefitPeriod, membershipExtraUsage, membershipPeriodUsage, membershipWashCredit } = require('../membership-benefits');
const { normalizeCustomerProfile, stripeCustomerProfileUpdate } = require('../customer-profile');

const testExtras = {
  wax: { price: 100 },
  'quick-wax': { price: 100 },
  'seats-2': { price: 399 },
  'seats-5': { price: 699 }
};

const testServicePrices = {
  basic: { small: 199, medium: 249, large: 299 },
  premium: { small: 399, medium: 499, large: 599 },
  ceramic: { small: 3499, medium: 3799, large: 3999 }
};

const testPromotionExtras = { 'paint-polish': { price: { small: 1200, medium: 1300, large: 1400 } } };
const futureEnd = { toMillis: () => Date.now() + 365 * 86400000 };

test('Family costs 1,995 SEK per month and includes the configured wash quotas', () => {
  const price = membershipPrice({ planId: 'family', period: 'monthly', paymentOption: 'monthly', newMember: false });
  assert.equal(price.regularAmount, 199500);
  assert.equal(price.plan.regularMonthlyPrice, 2495);
  assert.equal(price.plan.completeWashes, 3);
  assert.equal(price.plan.exteriorWashes, 3);
  assert.equal(price.plan.discountRate, 0.30);
});

test('Prima Premium costs 1,295 SEK per month', () => {
  const price = membershipPrice({ planId: 'premium', period: 'monthly', paymentOption: 'monthly', newMember: false });
  assert.equal(price.regularAmount, 129500);
  assert.equal(price.plan.regularMonthlyPrice, 1895);
});

test('Start costs 495 SEK and the 12-month promotion applies to every plan with an active 12-month term', () => {
  assert.equal(membershipPrice({ planId: 'start', period: 'monthly', paymentOption: 'monthly', newMember: false }).regularAmount, 49500);
  for (const planId of ['start', 'standard', 'plus', 'premium', 'family']) {
    assert.equal(membershipPromotionAmount({ membership: { status: 'active', planId, period: '12', currentPeriodEnd: futureEnd }, services: ['ceramic'], extras: ['paint-polish'], size: 'medium', servicePrices: testServicePrices, extrasCatalog: testPromotionExtras }), 5099);
  }
  for (const membership of [
    { status: 'active', planId: 'plus', period: '6' },
    { status: 'inactive', planId: 'plus', period: '12' }
  ]) {
    assert.equal(membershipPromotionAmount({ membership, services: ['ceramic'], extras: ['paint-polish'], size: 'medium', servicePrices: testServicePrices, extrasCatalog: testPromotionExtras }), 0);
  }
  assert.deepEqual(calculateMembershipBookingAmount({ price: 6000, credit: 0, discountRate: 0.15, promotionalAmount: 5000, promotionalRate: 0.50 }), {
    amountDue: 3350, discountAmount: 2650
  });
});

test('booking line pricing grants the ceramic promotion to every plan with an active 12-month membership', () => {
  const priceLines = [{ id: 'service:ceramic', kind: 'service', serviceId: 'ceramic', label: 'Keramiskt lackskydd', amount: 3799 }];
  for (const planId of ['start', 'standard', 'plus', 'premium', 'family']) {
    const result = applyMembershipBookingPricing({
      lines: priceLines,
      membership: { status: 'active', planId, period: '12', currentPeriodEnd: futureEnd },
      discountRate: MEMBERSHIP_CATALOG[planId].discountRate
    });
    assert.equal(result.lines[0].promotionRate, 0.50, `${planId} receives promotion`);
    assert.equal(result.lines[0].amountDue, 1899.5, `${planId} pays half, not half plus plan discount`);
  }
  for (const period of ['monthly', '3', '6', 'test']) {
    const result = applyMembershipBookingPricing({
      lines: priceLines,
      membership: { status: 'active', planId: 'plus', period, currentPeriodEnd: futureEnd },
      discountRate: MEMBERSHIP_CATALOG.plus.discountRate
    });
    assert.equal(result.lines[0].promotionRate, undefined, `period ${period} does not receive promotion`);
  }
  const expired = applyMembershipBookingPricing({
    lines: priceLines,
    membership: { status: 'active', planId: 'start', period: '12', currentPeriodEnd: 1 },
    discountRate: 0
  });
  assert.equal(expired.lines[0].promotionRate, undefined);
});

test('monthly and test memberships stay active; only fixed terms need an unexpired end date', () => {
  for (const period of ['monthly', 'test', undefined]) {
    assert.equal(membershipIsCurrentlyActive({ status: 'active', planId: 'premium', period }), true, `period ${period}`);
    assert.equal(membershipDiscountRate({ status: 'active', planId: 'premium', period }), 0.20);
  }
  assert.equal(membershipIsCurrentlyActive({ status: 'inactive', planId: 'premium', period: 'monthly' }), false);
  for (const period of ['3', '6', '12']) {
    assert.equal(membershipIsCurrentlyActive({ status: 'active', period }), false, `fixed ${period} without end date`);
    assert.equal(membershipIsCurrentlyActive({ status: 'active', period, currentPeriodEnd: { toMillis: () => Date.now() + 1000 } }), true);
  }
});

test('shared product discount rates match every plan and expire with fixed-term membership', () => {
  const expectedRates = { start: 0.05, standard: 0.10, plus: 0.15, premium: 0.20, family: 0.30 };
  for (const [planId, discountRate] of Object.entries(expectedRates)) {
    assert.equal(membershipDiscountRate({ status: 'active', planId, period: 'monthly' }), discountRate);
  }
  const expired = { status: 'active', planId: 'family', period: '12', currentPeriodEnd: new Date('2026-01-01T00:00:00Z') };
  assert.equal(membershipIsCurrentlyActive(expired, Date.parse('2026-02-01T00:00:00Z')), false);
  assert.equal(membershipDiscountRate(expired, Date.parse('2026-02-01T00:00:00Z')), 0);
});

test('wash credits match the selected service and never substitute complete for exterior washes', () => {
  assert.deepEqual(membershipWashCredit({ planId: 'family', usedComplete: 0, usedExterior: 0, washService: 'premium', size: 'medium', servicePrices: testServicePrices }), {
    type: 'complete', label: 'Komplett in- och utvändig tvätt', value: 499
  });
  assert.deepEqual(membershipWashCredit({ planId: 'family', usedComplete: 0, usedExterior: 0, washService: 'basic', size: 'medium', servicePrices: testServicePrices }), {
    type: 'basic', label: 'Utvändig tvätt', value: 249
  });
  assert.deepEqual(membershipWashCredit({ planId: 'family', usedComplete: 3, usedExterior: 0, washService: 'premium', size: 'medium', servicePrices: testServicePrices }), {
    type: null, label: null, value: 0
  });
  assert.deepEqual(membershipWashCredit({ planId: 'family', usedComplete: 0, usedExterior: 3, washService: 'basic', size: 'medium', servicePrices: testServicePrices }), {
    type: null, label: null, value: 0
  });
});

test('membership extras count reservations and reset at the membership period boundary', () => {
  const startedAt = new Date('2026-01-15T12:00:00Z');
  const reservedCredits = includedMembershipExtras({ planId: 'plus', membershipStartedAt: startedAt, date: '2026-02-01', bookings: [{ date: '2026-01-25', membershipQuickSealCreditCount: 1, membershipBenefitStatus: 'reserved' }], selectedExtras: ['quick-wax'], size: 'medium', extrasCatalog: testExtras });
  assert.equal(reservedCredits.quickSealCreditCount, 0);
  assert.equal(reservedCredits.quickSealRemaining, 0);
  const nextPeriod = includedMembershipExtras({ planId: 'plus', membershipStartedAt: startedAt, date: '2026-02-15', bookings: [], selectedExtras: ['quick-wax'], size: 'medium', extrasCatalog: testExtras });
  assert.equal(nextPeriod.quickSealCreditCount, 1);
  assert.equal(nextPeriod.waxCreditCount, 0);
  assert.equal(nextPeriod.periodNumber, 2);
});

test('Plus includes Snabbvax while Premium includes Vax, not Snabbvax', () => {
  const startedAt = new Date('2026-01-15T12:00:00Z');
  const plusQuickWax = includedMembershipExtras({ planId: 'plus', membershipStartedAt: startedAt, date: '2026-01-20', bookings: [], selectedExtras: ['quick-wax'], size: 'medium', extrasCatalog: testExtras });
  const plusRegularWax = includedMembershipExtras({ planId: 'plus', membershipStartedAt: startedAt, date: '2026-01-20', bookings: [], selectedExtras: ['wax'], size: 'medium', extrasCatalog: testExtras });
  const premiumWax = includedMembershipExtras({ planId: 'premium', membershipStartedAt: startedAt, date: '2026-01-20', bookings: [], selectedExtras: ['wax'], size: 'medium', extrasCatalog: testExtras });
  const premiumQuickWax = includedMembershipExtras({ planId: 'premium', membershipStartedAt: startedAt, date: '2026-01-20', bookings: [], selectedExtras: ['quick-wax'], size: 'medium', extrasCatalog: testExtras });
  assert.equal(plusQuickWax.quickSealCreditCount, 1);
  assert.equal(plusQuickWax.waxCreditCount, 0);
  assert.equal(plusRegularWax.waxCreditCount, 0);
  assert.equal(premiumWax.waxCreditCount, 1);
  assert.equal(premiumQuickWax.quickSealCreditCount, 0);
});

test('exhausted or non-included extras use the plan discount, and guests pay full price', () => {
  const expectedPrices = { start: 95, standard: 90, plus: 85, premium: 80, family: 70 };
  for (const [planId, expected] of Object.entries(expectedPrices)) {
    const plan = MEMBERSHIP_CATALOG[planId];
    assert.equal(calculateMembershipBookingAmount({ price: 100, credit: 0, discountRate: plan.discountRate }).amountDue, expected);
  }
  assert.equal(calculateMembershipBookingAmount({ price: 100, credit: 0, discountRate: 0 }).amountDue, 100);
});

test('per-line booking totals cover scenarios a-j for every membership plan and guests', () => {
  const rates = { start: 0.05, standard: 0.10, plus: 0.15, premium: 0.20, family: 0.30 };
  const scenarioLines = rate => ({
    a: [{ id: 'wash', amount: 449, included: true }],
    b: [{ id: 'wash', amount: 449, included: true }, { id: 'steam', amount: 399, included: true }],
    c: [{ id: 'wash', amount: 449, included: true }, { id: 'service', amount: 300 }],
    d: [{ id: 'wash', amount: 449, included: true }, { id: 'wax', amount: 100 }],
    e: [{ id: 'wash', amount: 449, included: true }, { id: 'steam', amount: 399, included: true }, { id: 'wax', amount: 100 }, { id: 'service', amount: 300 }],
    f: [{ id: 'wash', amount: 449 }, { id: 'steam', amount: 399, included: true }],
    g: [{ id: 'wash', amount: 449, included: true }, { id: 'wax', amount: 100 }],
    h: [{ id: 'exterior', amount: 249, included: true }, { id: 'service', amount: 300 }],
    i: [{ id: 'service', amount: 300 }],
    j: [{ id: 'wash', amount: 449 }, { id: 'service', amount: 300 }, { id: 'wax', amount: 100 }]
  });
  const run = (lines, discountRate) => calculateMembershipBookingLines({ lines, discountRate });
  const payable = (amount, rate) => Math.round(amount * (1 - rate) * 100) / 100;
  for (const [planId, rate] of Object.entries(rates)) {
    const cases = scenarioLines(rate);
    assert.equal(run(cases.a, rate).amountDue, 0, `${planId} a`);
    assert.equal(run(cases.b, rate).amountDue, 0, `${planId} b`);
    assert.equal(run(cases.c, rate).amountDue, payable(300, rate), `${planId} c`);
    assert.equal(run(cases.d, rate).amountDue, payable(100, rate), `${planId} d`);
    assert.equal(run(cases.e, rate).amountDue, payable(100, rate) + payable(300, rate), `${planId} e`);
    assert.equal(run(cases.f, rate).amountDue, payable(449, rate), `${planId} f`);
    assert.equal(run(cases.g, rate).amountDue, payable(100, rate), `${planId} g`);
    assert.equal(run(cases.h, rate).amountDue, payable(300, rate), `${planId} h`);
    assert.equal(run(cases.i, rate).amountDue, payable(300, rate), `${planId} i`);
    assert.equal(run(cases.j, rate).amountDue, payable(449, rate) + payable(300, rate) + payable(100, rate), `${planId} j`);
  }
  assert.equal(run(scenarioLines(0).j, 0).amountDue, 849, 'guest j');
  const discountedLine = run([{ id: 'wax', amount: 100, included: true }], 0.20);
  assert.equal(discountedLine.lines[0].amountDue, 0);
  assert.equal(discountedLine.includedCount, 1);
  assert.equal(discountedLine.includedValue, 100);
});

test('per-line examples show only non-included items in the amount due', () => {
  const premium = calculateMembershipBookingLines({ discountRate: 0.20, lines: [
    { id: 'wash', label: 'Komplett tvätt', amount: 449, included: true },
    { id: 'steam', label: 'Ång-/klädseltvätt', amount: 399, included: true },
    { id: 'wax', label: 'Vaxbehandling', amount: 100 },
    { id: 'rims', label: 'Fälgrengöring', amount: 300 }
  ] });
  assert.equal(premium.amountDue, 320);
  assert.deepEqual(premium.lines.map(line => line.amountDue), [0, 0, 80, 240]);
  assert.equal(premium.includedCount, 2);

  const start = calculateMembershipBookingLines({ discountRate: 0.05, lines: [
    { id: 'wash', label: 'Komplett tvätt', amount: 399, included: true },
    { id: 'rims', label: 'Fälgrengöring', amount: 300 }
  ] });
  assert.equal(start.amountDue, 285);
  assert.deepEqual(start.lines.map(line => line.amountDue), [0, 285]);
});

test('included wash plus discounted service, included steam plus paid extra, and guest lines calculate independently', () => {
  const member = applyMembershipBookingPricing({
    membership: { status: 'active', planId: 'premium', period: 'monthly' },
    discountRate: 0.20,
    washCreditType: 'complete',
    includedExtras: { steamCreditCount: 1, steamExtraId: 'seats-2' },
    lines: [
      { id: 'wash', kind: 'service', wash: true, label: 'Komplett tvätt', amount: 449 },
      { id: 'steam', kind: 'extra', extraId: 'seats-2', label: 'Ångtvätt', amount: 399 },
      { id: 'rims', kind: 'service', serviceId: 'tire-change', label: 'Fälgrengöring', amount: 300 },
      { id: 'wax', kind: 'extra', extraId: 'wax', label: 'Vaxbehandling', amount: 100 }
    ]
  });
  assert.deepEqual(member.lines.map(line => line.amountDue), [0, 0, 240, 80]);
  assert.equal(member.amountDue, 320);
  assert.deepEqual(member.lines.filter(line => line.included).map(line => line.includedLabel), ['Ingår i ditt medlemskap', 'Ingår i ditt medlemskap']);
  const guest = applyMembershipBookingPricing({ lines: [{ id: 'wash', wash: true, amount: 449 }, { id: 'extra', amount: 300 }] });
  assert.equal(guest.amountDue, 749);
  assert.equal(guest.includedCount, 0);
});

test('zero payable amount remains zero when every booking row is included', () => {
  const result = calculateMembershipBookingLines({ discountRate: 0.20, lines: [
    { id: 'wash', amount: 449, included: true },
    { id: 'steam', amount: 399, included: true }
  ] });
  assert.equal(result.amountDue, 0);
  assert.equal(result.includedCount, 2);
});

test('package credits are applied only to their matching booking rows', () => {
  const startedAt = new Date('2026-01-15T12:00:00Z');
  const rows = [
    { id: 'wash:premium', kind: 'service', serviceId: 'premium', wash: true, label: 'Komplett tvätt', amount: 449 },
    { id: 'extra:seats-2', kind: 'extra', extraId: 'seats-2', label: 'Ång-/klädseltvätt', amount: 399 },
    { id: 'extra:wax', kind: 'extra', extraId: 'wax', label: 'Vaxbehandling', amount: 100 },
    { id: 'extra:quick-wax', kind: 'extra', extraId: 'quick-wax', label: 'Snabbförsegling', amount: 100 },
    { id: 'service:tire-change', kind: 'service', serviceId: 'tire-change', label: 'Däckbyte', amount: 300 }
  ];
  const price = (planId, date, bookings = [], selectedExtras = ['seats-2', 'wax', 'quick-wax'], washCreditType = 'complete') => {
    const membership = { status: 'active', planId, period: 'monthly' };
    const benefits = includedMembershipExtras({ planId, membershipStartedAt: startedAt, date, bookings, selectedExtras, eligibleForSteam: true, size: 'medium', extrasCatalog: testExtras });
    return applyMembershipBookingPricing({
      lines: rows,
      membership,
      discountRate: MEMBERSHIP_CATALOG[planId].discountRate,
      washCreditType,
      includedExtras: benefits
    });
  };

  const start = price('start', '2026-01-20');
  assert.deepEqual(start.lines.filter(line => line.included).map(line => line.id), ['wash:premium']);
  assert.equal(start.lines.find(line => line.id === 'extra:wax').amountDue, 95);

  const standard = price('standard', '2026-01-20');
  assert.deepEqual(standard.lines.filter(line => line.included).map(line => line.id), ['wash:premium']);
  assert.equal(standard.lines.find(line => line.id === 'extra:seats-2').amountDue, 359.1);

  const plus = price('plus', '2026-01-20');
  assert.deepEqual(plus.lines.filter(line => line.included).map(line => line.id), ['wash:premium', 'extra:quick-wax']);
  assert.equal(plus.lines.find(line => line.id === 'extra:wax').amountDue, 85);

  const premiumFirst = price('premium', '2026-01-20');
  assert.deepEqual(premiumFirst.lines.filter(line => line.included).map(line => line.id), ['wash:premium', 'extra:seats-2', 'extra:wax']);
  const premiumSecond = price('premium', '2026-02-15');
  assert.deepEqual(premiumSecond.lines.filter(line => line.included).map(line => line.id), ['wash:premium', 'extra:seats-2']);
  assert.equal(premiumSecond.lines.find(line => line.id === 'extra:wax').amountDue, 80);

  const familyReservations = [
    { date: '2026-01-16', membershipBenefitPeriodKey: '2026-01-15:1', membershipSteamCreditCount: 1, membershipWaxCreditCount: 1, membershipBenefitStatus: 'reserved' },
    { date: '2026-01-17', membershipBenefitPeriodKey: '2026-01-15:1', membershipSteamCreditCount: 1, membershipWaxCreditCount: 1, membershipBenefitStatus: 'reserved' }
  ];
  const familyThird = price('family', '2026-01-20', familyReservations);
  assert.deepEqual(familyThird.lines.filter(line => line.included).map(line => line.id), ['wash:premium']);
  assert.equal(familyThird.lines.find(line => line.id === 'extra:seats-2').amountDue, 279.3);
  assert.equal(familyThird.lines.find(line => line.id === 'extra:wax').amountDue, 70);

  const guest = applyMembershipBookingPricing({ lines: rows, discountRate: 0, includedExtras: {} });
  assert.equal(guest.lines.every(line => !line.included), true);
  assert.equal(guest.amountDue, rows.reduce((sum, line) => sum + line.amount, 0));
});

test('server row builder sums service, addon and extra catalog prices exactly', () => {
  const serviceCatalog = { premium: { small: 399, medium: 449, large: 479 }, 'tire-change': { small: 500, medium: 500, large: 500 } };
  const lines = buildBookingPriceLines({
    services: ['premium', 'tire-change'],
    size: 'medium',
    seatAddon: 'none',
    asphaltAddon: 'none',
    extras: ['wax'],
    serviceCatalog,
    extrasCatalog: testExtras,
    serviceLabels: { premium: 'Komplett tvätt', 'tire-change': 'Däckbyte' },
    carServiceIds: new Set(['tire-change']),
    getSeatAddonPrice: () => 0,
    getAsphaltAddonPrice: () => 0
  });
  assert.deepEqual(lines.map(line => line.amount), [449, 500, 100]);
  assert.equal(lines.reduce((sum, line) => sum + line.amount, 0), 1049);
});

test('Stripe row payload omits included rows and retains each discounted payable line', () => {
  const priced = calculateMembershipBookingLines({ discountRate: 0.20, lines: [
    { id: 'wash', label: 'Komplett tvätt', amount: 449, included: true },
    { id: 'steam', label: 'Ångtvätt', amount: 399, included: true },
    { id: 'wax', label: 'Vaxbehandling', amount: 100 },
    { id: 'service', label: 'Fälgrengöring', amount: 300 }
  ] });
  const stripeRows = stripeLineItemsFromBookingLines(priced.lines);
  assert.deepEqual(stripeRows.map(line => ({ name: line.price_data.product_data.name, unitAmount: line.price_data.unit_amount })), [
    { name: 'Vaxbehandling (−20 % medlemsrabatt)', unitAmount: 8000 },
    { name: 'Fälgrengöring (−20 % medlemsrabatt)', unitAmount: 24000 }
  ]);
  const noCharge = calculateMembershipBookingLines({ lines: [{ id: 'wash', amount: 449, included: true }] });
  assert.deepEqual(stripeLineItemsFromBookingLines(noCharge.lines), []);
  assert.equal(noCharge.amountDue, 0);
});

test('removing a paid booking row refunds only its payable amount', () => {
  const booking = {
    services: ['premium', 'tire-change'],
    service: 'premium',
    extras: ['wax'],
    price: 849,
    amountPaid: 320,
    membershipPricingLines: [
      { id: 'service:premium', kind: 'service', serviceId: 'premium', wash: true, label: 'Komplett tvätt', amount: 449, originalAmount: 449, included: true, amountDue: 0 },
      { id: 'service:tire-change', kind: 'service', serviceId: 'tire-change', label: 'Fälgrengöring', amount: 300, originalAmount: 300, amountDue: 240 },
      { id: 'extra:wax', kind: 'extra', extraId: 'wax', label: 'Vaxbehandling', amount: 100, originalAmount: 100, amountDue: 80 }
    ]
  };
  const removed = removeBookingPricingLine({ booking, lineId: 'service:tire-change', carServiceIds: new Set(['tire-change']), serviceLabels: { premium: 'Komplett tvätt' }, extrasCatalog: testExtras });
  assert.equal(removed.refundCents, 24000);
  assert.equal(removed.booking.amountPaid, 80);
  assert.equal(removed.booking.price, 549);
  assert.deepEqual(removed.booking.services, ['premium']);
  assert.equal(removed.booking.membershipCredit, 0);
});

test('removing an included row refunds zero and releases only that included credit', () => {
  const booking = {
    services: ['premium'],
    service: 'premium',
    extras: ['seats-2', 'wax'],
    price: 948,
    amountPaid: 80,
    membershipCredit: 449,
    membershipWashStatus: 'reserved',
    membershipSteamCreditCount: 1,
    membershipWaxCreditCount: 0,
    membershipBenefitStatus: 'reserved',
    membershipPricingLines: [
      { id: 'service:premium', kind: 'service', serviceId: 'premium', wash: true, label: 'Komplett tvätt', amount: 449, originalAmount: 449, included: true, amountDue: 0 },
      { id: 'extra:seats-2', kind: 'extra', extraId: 'seats-2', label: 'Ångtvätt', amount: 399, originalAmount: 399, included: true, amountDue: 0 },
      { id: 'extra:wax', kind: 'extra', extraId: 'wax', label: 'Vax', amount: 100, originalAmount: 100, amountDue: 80 }
    ]
  };
  const removed = removeBookingPricingLine({ booking, lineId: 'extra:seats-2', carServiceIds: new Set(), serviceLabels: { premium: 'Komplett tvätt' }, extrasCatalog: testExtras });
  assert.equal(removed.refundCents, 0);
  assert.equal(removed.booking.amountPaid, 80);
  assert.equal(removed.booking.membershipSteamCreditCount, 0);
  assert.equal(removed.booking.membershipWaxCreditCount, 0);
  assert.equal(removed.booking.membershipBenefitStatus, 'released');
});

test('Premium waxing is included in periods 1, 3 and 5, but not period 2', () => {
  const startedAt = new Date('2026-01-15T12:00:00Z');
  for (const [date, count] of [['2026-01-15', 1], ['2026-02-15', 0], ['2026-03-15', 1], ['2026-05-15', 1]]) {
    const result = includedMembershipExtras({ planId: 'premium', membershipStartedAt: startedAt, date, bookings: [], selectedExtras: ['wax'], size: 'medium', extrasCatalog: testExtras });
    assert.equal(result.waxCreditCount, count, `date ${date}`);
  }
});

test('membership period uses anchored monthly anniversaries', () => {
  const startedAt = new Date('2026-01-31T12:00:00Z');
  assert.equal(membershipBenefitPeriod({ date: '2026-02-27', membershipStartedAt: startedAt }).number, 1);
  assert.equal(membershipBenefitPeriod({ date: '2026-02-28', membershipStartedAt: startedAt }).number, 2);
});

test('remaining extras equal allowance minus completed uses minus active reservations', () => {
  const startedAt = new Date('2026-01-15T12:00:00Z');
  const period = membershipBenefitPeriod({ date: '2026-01-20', membershipStartedAt: startedAt });
  const usage = membershipExtraUsage({
    period,
    membershipStartedAt: startedAt,
    bookings: [
      { date: '2026-01-16', membershipSteamCreditCount: 1, membershipBenefitStatus: 'completed' },
      { date: '2026-01-18', membershipSteamCreditCount: 1, membershipBenefitStatus: 'reserved' },
      { date: '2026-01-19', membershipSteamCreditCount: 1, paymentStatus: 'cancelled' }
    ],
    field: 'membershipSteamCreditCount',
    allowance: 2
  });
  assert.deepEqual({ used: usage.used, reserved: usage.reserved, remaining: usage.remaining }, { used: 1, reserved: 1, remaining: 0 });
});

test('period summary subtracts used and reserved washes and shows only included extras', () => {
  const startedAt = new Date('2026-01-15T12:00:00Z');
  const summary = membershipPeriodUsage({
    planId: 'family',
    membershipStartedAt: startedAt,
    date: '2026-02-14',
    bookings: [
      { date: '2026-01-20', membershipCredit: 499, membershipCreditType: 'complete', membershipWashStatus: 'completed' },
      { date: '2026-02-10', membershipCredit: 199, membershipCreditType: 'basic', membershipWashStatus: 'reserved' },
      { date: '2026-02-11', membershipSteamCreditCount: 1, membershipWaxCreditCount: 1, membershipBenefitStatus: 'reserved' }
    ]
  });
  assert.equal(summary.period.endDate, '2026-02-14');
  assert.deepEqual({ used: summary.complete.used, reserved: summary.complete.reserved, remaining: summary.complete.remaining }, { used: 1, reserved: 0, remaining: 2 });
  assert.deepEqual({ used: summary.exterior.used, reserved: summary.exterior.reserved, remaining: summary.exterior.remaining }, { used: 0, reserved: 1, remaining: 2 });
  assert.deepEqual(summary.extras.map(({ label, remaining, included }) => ({ label, remaining, included })), [
    { label: 'Ång-/klädseltvätt', remaining: 1, included: 2 },
    { label: 'Vaxbehandling', remaining: 1, included: 2 }
  ]);
});

test('Premium period two offers no included wax row and says it returns next period', () => {
  const summary = membershipPeriodUsage({ planId: 'premium', membershipStartedAt: new Date('2026-01-15T12:00:00Z'), date: '2026-02-15', bookings: [] });
  assert.equal(summary.period.number, 2);
  assert.deepEqual(summary.extras.map(extra => [extra.label, extra.nextPeriod || false]), [
    ['Ång-/klädseltvätt', false],
    ['Vaxbehandling', true]
  ]);
});

test('period summary lists only the benefits included in each of the five plans', () => {
  const membershipStartedAt = new Date('2026-01-15T12:00:00Z');
  const testCustomers = ['start', 'standard', 'plus', 'premium', 'family'].map(planId => ({
    uid: `test-customer-${planId}`,
    membership: { planId, status: 'active', startedAt: membershipStartedAt }
  }));
  const rows = customer => membershipPeriodUsage({ planId: customer.membership.planId, membershipStartedAt: customer.membership.startedAt, date: '2026-01-20', bookings: [] });
  assert.deepEqual(testCustomers.map(customer => customer.uid), ['test-customer-start', 'test-customer-standard', 'test-customer-plus', 'test-customer-premium', 'test-customer-family']);
  assert.deepEqual(rows(testCustomers[0]).extras.map(item => item.key), []);
  assert.deepEqual(rows(testCustomers[1]).extras.map(item => item.key), []);
  assert.deepEqual(rows(testCustomers[2]).extras.map(item => item.key), ['quickSeal']);
  assert.deepEqual(rows(testCustomers[3]).extras.map(item => item.key), ['steam', 'wax']);
  assert.deepEqual(rows(testCustomers[4]).extras.map(item => item.key), ['steam', 'wax']);
  assert.deepEqual(testCustomers.map(customer => [rows(customer).complete.included, rows(customer).exterior.included]), [
    [1, 1], [2, 1], [3, 2], [3, 2], [3, 3]
  ]);
});

test('one shared period balance excludes cancelled, aborted and expired reservations independently by credit', () => {
  const membershipStartedAt = new Date('2026-01-15T12:00:00Z');
  const bookings = [
    { date: '2026-01-20', membershipWashPeriodKey: '2026-01-15:1', membershipCredit: 399, membershipCreditType: 'complete', membershipWashStatus: 'released', membershipBenefitPeriodKey: '2026-01-15:1', membershipSteamCreditCount: 1, membershipBenefitStatus: 'reserved' },
    { date: '2026-01-21', membershipBenefitPeriodKey: '2026-01-15:1', membershipWaxCreditCount: 1, membershipBenefitStatus: 'released', membershipCredit: 399, membershipCreditType: 'complete', membershipWashStatus: 'reserved' },
    { date: '2026-01-22', paymentStatus: 'cancelled', membershipCredit: 399, membershipCreditType: 'complete', membershipWashStatus: 'reserved', membershipSteamCreditCount: 1, membershipBenefitStatus: 'reserved' },
    { date: '2026-01-23', status: 'aborted', membershipWaxCreditCount: 1, membershipBenefitStatus: 'reserved' },
    { date: '2026-01-24', paymentStatus: 'pending', membershipReservationExpiresAt: new Date(Date.now() - 1000), membershipSteamCreditCount: 1, membershipBenefitStatus: 'reserved' }
  ];
  for (const planId of Object.keys(MEMBERSHIP_CATALOG)) {
    const accountBalance = membershipPeriodUsage({ planId, membershipStartedAt, date: '2026-01-25', bookings });
    const bookingBalance = membershipPeriodUsage({ planId, membershipStartedAt, date: '2026-01-25', bookings });
    assert.deepEqual(bookingBalance, accountBalance, `${planId} account and booking balances`);
    assert.equal(accountBalance.period.key, '2026-01-15:1');
    assert.equal(accountBalance.period.startDate, '2026-01-15');
    assert.equal(accountBalance.period.endDate, '2026-02-14');
    assert.equal(accountBalance.complete.reserved, 1, `${planId} released perk must not release wash`);
    const steam = accountBalance.extras.find(extra => extra.key === 'steam');
    if (steam) assert.equal(steam.reserved, 1, `${planId} released wash must not release perk`);
  }
});

test('wash reservation decreases the quota, completion keeps it used, cancellation returns it, and next period resets', () => {
  const membershipStartedAt = new Date('2026-01-15T12:00:00Z');
  const booking = { date: '2026-01-20', membershipCredit: 499, membershipCreditType: 'complete', membershipWashPeriodKey: '2026-01-15:1', membershipWashStatus: 'reserved' };
  const reserved = membershipPeriodUsage({ planId: 'start', membershipStartedAt, date: '2026-01-25', bookings: [booking] });
  const completed = membershipPeriodUsage({ planId: 'start', membershipStartedAt, date: '2026-01-25', bookings: [{ ...booking, membershipWashStatus: 'completed' }] });
  const cancelled = membershipPeriodUsage({ planId: 'start', membershipStartedAt, date: '2026-01-25', bookings: [{ ...booking, paymentStatus: 'cancelled', membershipWashStatus: 'released' }] });
  const nextPeriod = membershipPeriodUsage({ planId: 'start', membershipStartedAt, date: '2026-02-15', bookings: [booking] });
  assert.deepEqual([reserved.complete.remaining, completed.complete.remaining, cancelled.complete.remaining, nextPeriod.complete.remaining], [0, 0, 1, 1]);
});

test('legacy membership wash bookings without status remain reserved instead of restoring the quota', () => {
  const summary = membershipPeriodUsage({
    planId: 'start',
    membershipStartedAt: new Date('2026-01-15T12:00:00Z'),
    date: '2026-01-20',
    bookings: [{ date: '2026-01-18', membershipCredit: 399, membershipCreditType: 'complete' }]
  });
  assert.equal(summary.complete.reserved, 1);
  assert.equal(summary.complete.remaining, 0);
});

test('Family third steam and wax selections are no longer included after two reservations', () => {
  const membershipStartedAt = new Date('2026-01-15T12:00:00Z');
  const bookings = [
    { date: '2026-01-16', membershipBenefitPeriodKey: '2026-01-15:1', membershipSteamCreditCount: 1, membershipWaxCreditCount: 1, membershipBenefitStatus: 'reserved' },
    { date: '2026-01-17', membershipBenefitPeriodKey: '2026-01-15:1', membershipSteamCreditCount: 1, membershipWaxCreditCount: 1, membershipBenefitStatus: 'reserved' }
  ];
  const third = includedMembershipExtras({ planId: 'family', membershipStartedAt, date: '2026-01-20', bookings, selectedExtras: ['wax', 'seats-2'], size: 'medium', extrasCatalog: testExtras });
  assert.equal(third.waxCreditCount, 0);
  assert.equal(third.steamCreditCount, 0);
  assert.equal(third.waxRemaining, 0);
  assert.equal(third.steamRemaining, 0);
});

test('profile address accepts valid five-digit postal codes, supports changes, and rejects partial/invalid addresses', () => {
  const firstProfile = normalizeCustomerProfile({ name: 'Test Kund', phone: '0701234567', streetAddress: 'Storgatan 1', postalCode: '29159', city: 'Kristianstad' });
  assert.deepEqual(firstProfile, {
    name: 'Test Kund', phone: '0701234567', streetAddress: 'Storgatan 1', postalCode: '29159', city: 'Kristianstad'
  });
  const changedProfile = normalizeCustomerProfile({ name: 'Test Kund', phone: '0701234567', streetAddress: 'Lilla Torg 4', postalCode: '29134', city: 'Kristianstad' });
  assert.equal(changedProfile.streetAddress, 'Lilla Torg 4');
  assert.deepEqual(stripeCustomerProfileUpdate(changedProfile).address, { line1: 'Lilla Torg 4', postal_code: '29134', city: 'Kristianstad', country: 'SE' });
  assert.equal(normalizeCustomerProfile({ name: 'Test Kund', streetAddress: '', postalCode: '', city: '' }).postalCode, '');
  assert.throws(() => normalizeCustomerProfile({ name: 'Test Kund', streetAddress: 'Storgatan 1', postalCode: '2915', city: 'Kristianstad' }));
  assert.throws(() => normalizeCustomerProfile({ name: 'Test Kund', streetAddress: 'Storgatan 1', postalCode: '29159', city: '' }));
});

test('Family wax credits include reservations in the current period', () => {
  const startedAt = new Date('2026-01-15T12:00:00Z');
  const result = includedMembershipExtras({ planId: 'family', membershipStartedAt: startedAt, date: '2026-02-01', bookings: [{ date: '2026-01-20', membershipWaxCreditCount: 2, membershipBenefitStatus: 'reserved' }], selectedExtras: ['wax'], size: 'medium', extrasCatalog: testExtras });
  assert.equal(result.waxCreditCount, 0);
  assert.equal(result.waxRemaining, 0);
});

test('steam and wax credits are separately counted, and steam requires a complete wash', () => {
  const startedAt = new Date('2026-01-15T12:00:00Z');
  const premium = includedMembershipExtras({ planId: 'premium', membershipStartedAt: startedAt, date: '2026-01-20', bookings: [], selectedExtras: ['wax', 'seats-2'], size: 'medium', extrasCatalog: testExtras });
  assert.equal(premium.steamCreditCount, 1);
  assert.equal(premium.steamCreditAmount, 399);
  assert.equal(includedMembershipExtras({ planId: 'family', membershipStartedAt: startedAt, date: '2026-01-20', bookings: [], selectedExtras: ['seats-2'], eligibleForSteam: false, size: 'medium', extrasCatalog: testExtras }).steamCreditCount, 0);
});

test('a completed booking remains used while a cancelled booking returns its entitlement', () => {
  const startedAt = new Date('2026-01-15T12:00:00Z');
  const used = includedMembershipExtras({ planId: 'family', membershipStartedAt: startedAt, date: '2026-01-20', bookings: [{ date: '2026-01-17', membershipWaxCreditCount: 2, membershipBenefitStatus: 'completed' }], selectedExtras: ['wax'], size: 'medium', extrasCatalog: testExtras });
  const returned = includedMembershipExtras({ planId: 'family', membershipStartedAt: startedAt, date: '2026-01-20', bookings: [{ date: '2026-01-17', membershipWaxCreditCount: 2, paymentStatus: 'cancelled' }], selectedExtras: ['wax'], size: 'medium', extrasCatalog: testExtras });
  assert.equal(used.waxCreditCount, 0);
  assert.equal(returned.waxCreditCount, 1);
});

test('an expired pending reservation no longer occupies an included extra credit', () => {
  const startedAt = new Date('2026-01-15T12:00:00Z');
  const result = includedMembershipExtras({ planId: 'family', membershipStartedAt: startedAt, date: '2026-01-20', bookings: [{ date: '2026-01-17', paymentStatus: 'Pending', membershipWaxCreditCount: 2, membershipReservationExpiresAt: { toMillis: () => Date.now() - 1000 } }], selectedExtras: ['wax'], size: 'medium', extrasCatalog: testExtras });
  assert.equal(result.waxCreditCount, 1);
  assert.equal(result.waxRemaining, 2);
});

test('included wash is fully credited and premium discount applies only to the polish add-on', () => {
  const result = calculateMembershipBookingAmount({ price: 399 + 1200, credit: 399, extrasTotal: 1200, discountRate: 0.15 });
  assert.deepEqual(result, { amountDue: 1020, discountAmount: 180 });
});

test('membership discount applies to all remaining services and extras after wash credit', () => {
  const result = calculateMembershipBookingAmount({ price: 399 + 500 + 1200, credit: 399, extrasTotal: 1200, discountRate: 0.15 });
  assert.deepEqual(result, { amountDue: 1445, discountAmount: 255 });
});

test('included wash is not charged when there is no discounted add-on', () => {
  const result = calculateMembershipBookingAmount({ price: 399, credit: 399, extrasTotal: 0, discountRate: 0.15 });
  assert.deepEqual(result, { amountDue: 0, discountAmount: 0 });
});

test('new-member discount applies once to all eligible plans and periods', () => {
  for (const planId of ['start', 'standard', 'plus', 'family', 'premium']) {
    for (const period of ['monthly', '6', '12']) {
      const paymentOption = period === 'monthly' ? 'monthly' : 'upfront';
      const fresh = membershipPrice({ planId, period, paymentOption, newMember: true });
      const returning = membershipPrice({ planId, period, paymentOption, newMember: false });
      assert.equal(returning.total - fresh.total, planId === 'start' ? 0 : 10000);
      assert.equal(returning.total, returning.regularAmount * returning.months * (period === 'monthly' ? 1 : 0.9));
    }
  }
});

test('applies the new-member discount only to the first installment', () => {
  const price = membershipPrice({ planId: 'standard', period: '6', paymentOption: 'installments', newMember: true });
  assert.equal(price.total, 365300);
  assert.equal(price.installmentAmount, 62550);
  assert.equal(price.firstInstallmentAmount, 52550);
  assert.equal(price.firstInstallmentAmount + price.installmentAmount * 5, price.total);
  const divisible = membershipPrice({ planId: 'standard', period: '6', paymentOption: 'installments', newMember: false });
  assert.equal(divisible.installmentAmount, 62550);
  assert.equal(divisible.firstInstallmentAmount, 62550);
});

test('rejects invalid period and payment combinations', () => {
  assert.throws(() => membershipPrice({ planId: 'start', period: 'monthly', paymentOption: 'upfront' }));
  assert.throws(() => membershipPrice({ planId: 'start', period: '3', paymentOption: 'upfront' }));
  assert.throws(() => membershipPrice({ planId: 'invalid', period: '6', paymentOption: 'upfront' }));
  assert.throws(() => membershipPrice({ planId: 'constructor', period: '6', paymentOption: 'upfront' }));
});
const { validateVehicles, normalizeRegistration } = require('../membership-pricing');

test('every plan allows the right number of cars: Start/Standard/Plus 1, Premium 2, Family 4', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(MEMBERSHIP_CATALOG).map(([id, plan]) => [id, plan.maxVehicles])), { start: 1, standard: 1, plus: 1, premium: 2, family: 4 });
  const plates = ['ABC123', 'DEF45G', 'HJK678', 'LMN90P', 'RST111', 'UXY222'];
  for (const [planId, max] of [['start', 1], ['standard', 1], ['plus', 1], ['premium', 2], ['family', 4]]) {
    assert.equal(validateVehicles(planId, plates.slice(0, max), { requireOne: true }).ok, true, `${planId} accepts ${max}`);
    const tooMany = validateVehicles(planId, plates.slice(0, max + 1), { requireOne: true });
    assert.equal(tooMany.ok, false, `${planId} rejects ${max + 1}`);
    assert.match(tooMany.error, /h\u00f6gst/);
  }
});

test('registration numbers: formats ABC123 and ABC12A, normalised, no duplicates, first one required', () => {
  assert.equal(normalizeRegistration(' abc 123 '), 'ABC123');
  assert.deepEqual(validateVehicles('premium', ['abc-12a', ''], { requireOne: true }), { ok: true, vehicles: ['ABC12A'], error: '' });
  for (const bad of ['AB123', 'ABCD12', '123ABC', 'ABC1', 'ABC12!', 'ÅÄÖ123']) {
    assert.equal(validateVehicles('family', [bad], { requireOne: true }).ok, false, bad);
  }
  assert.equal(validateVehicles('family', ['ABC123', 'abc 123']).ok, false, 'duplicates');
  assert.equal(validateVehicles('premium', ['', ''], { requireOne: true }).ok, false, 'at least one');
  assert.equal(validateVehicles('premium', ['', ''], { requireOne: false }).ok, true, 'optional when not required');
});
