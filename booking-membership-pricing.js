'use strict';

(function (root) {
const isNode = typeof module !== 'undefined' && module.exports;
const pricingCatalog = isNode ? require('./membership-pricing') : { MEMBERSHIP_CATALOG: root.PRIMA_MEMBERSHIP_CATALOG, membershipIsCurrentlyActive: root.PRIMA_MEMBERSHIP_IS_ACTIVE, membershipPromotionRate: root.PRIMA_MEMBERSHIP_PROMOTION_RATE };
const benefits = isNode ? require('./membership-benefits') : root.PRIMA_MEMBERSHIP_BENEFITS;
// Campaign prices are final: no member discount on top.
const NO_MEMBER_DISCOUNT_SERVICES = ['rekond-kampanj'];

function calculateMembershipBookingAmount({ price, credit, extrasTotal, discountRate, promotionalAmount = 0, promotionalRate = 0 }) {
  const totalCents = Math.max(0, Math.round(Number(price || 0) * 100));
  const creditCents = Math.min(totalCents, Math.max(0, Math.round(Number(credit || 0) * 100)));
  const eligibleCents = totalCents - creditCents;
  const memberRate = Math.max(0, Math.min(1, Number(discountRate || 0)));
  const promotionRate = Math.max(0, Math.min(1, Number(promotionalRate || 0)));
  const promotionCents = Math.min(eligibleCents, Math.max(0, Math.round(Number(promotionalAmount || 0) * 100)));
  const discountCents = Math.round(promotionCents * promotionRate + (eligibleCents - promotionCents) * memberRate);
  return {
    amountDue: (totalCents - creditCents - discountCents) / 100,
    discountAmount: discountCents / 100
  };
}

function calculateMembershipBookingLines({ lines, discountRate = 0 }) {
  const memberRate = Math.max(0, Math.min(1, Number(discountRate || 0)));
  let discountCents = 0;
  let includedValueCents = 0;
  let washCreditCents = 0;
  const lineItems = lines.map(line => {
    const originalCents = Math.max(0, Math.round(Number(line.amount || 0) * 100));
    const creditCents = Math.min(originalCents, Math.max(0, Math.round(Number(line.creditAmount || 0) * 100)));
    if (line.included || (creditCents > 0 && creditCents >= originalCents)) {
      includedValueCents += originalCents;
      return { ...line, included: true, originalAmount: originalCents / 100, creditAmount: 0, discountRate: 0, discountAmount: 0, amountDue: 0 };
    }
    // The included wash is deducted first; the member rate then applies to what remains.
    const netCents = originalCents - creditCents;
    washCreditCents += creditCents;
    const rate = Math.max(0, Math.min(1, Number(line.promotionRate ?? memberRate)));
    const lineDiscountCents = Math.round(netCents * rate);
    discountCents += lineDiscountCents;
    return {
      ...line,
      originalAmount: originalCents / 100,
      creditAmount: creditCents / 100,
      discountRate: rate,
      discountAmount: lineDiscountCents / 100,
      amountDue: (netCents - lineDiscountCents) / 100
    };
  });
  const totalCents = lineItems.reduce((sum, line) => sum + Math.round(line.amountDue * 100), 0);
  return {
    lines: lineItems,
    amountDue: totalCents / 100,
    discountAmount: discountCents / 100,
    includedValue: (includedValueCents + washCreditCents) / 100,
    washCreditValue: washCreditCents / 100,
    includedCount: lineItems.filter(line => line.included).length
  };
}

function buildBookingPriceLines({ services, size, seatAddon, asphaltAddon, extras, serviceCatalog, extrasCatalog, serviceLabels, carServiceIds, getSeatAddonPrice, getAsphaltAddonPrice }) {
  const chosenSize = size || 'small';
  const washService = services.find(id => !carServiceIds.has(id));
  const lines = services.map(serviceId => ({
    id: `service:${serviceId}`,
    kind: 'service',
    serviceId,
    wash: serviceId === washService,
    label: serviceLabels[serviceId] || serviceId,
    amount: serviceCatalog[serviceId][chosenSize] ?? serviceCatalog[serviceId].small
  }));
  const seatPrice = washService ? getSeatAddonPrice(washService, seatAddon || 'none') : 0;
  if (seatPrice > 0) lines.push({ id: `seat-addon:${seatAddon}`, kind: 'addon', label: `Tvätt av ${seatAddon} säten`, amount: seatPrice });
  const asphaltPrice = washService ? getAsphaltAddonPrice(washService, chosenSize, asphaltAddon || 'none') : 0;
  if (asphaltPrice > 0) lines.push({ id: 'asphalt-addon', kind: 'addon', label: 'Asfaltrengöring', amount: asphaltPrice });
  extras.forEach(extraId => {
    const extra = extrasCatalog[extraId];
    const amount = typeof extra.price === 'number' ? extra.price : extra.price[chosenSize] || extra.price.small;
    lines.push({ id: `extra:${extraId}`, kind: 'extra', extraId, label: extra.label, amount, quote: extraId === 'odor-removal' });
  });
  return lines;
}

function applyMembershipBookingPricing({ lines, membership, discountRate, washCreditType = null, washCreditValue, washCreditLabel = '', includedExtras = {} }) {
  const includedExtraIds = new Set([
    ...(includedExtras.waxCreditCount ? ['wax'] : []),
    ...(includedExtras.quickSealCreditCount ? ['quick-wax'] : []),
    ...(includedExtras.steamCreditCount && includedExtras.steamExtraId ? [includedExtras.steamExtraId] : [])
  ]);
  const promotionEligible = membershipPromotionRate(membership) > 0;
  return calculateMembershipBookingLines({
    discountRate,
    lines: lines.map(line => {
      const includedWash = Boolean(washCreditType && line.wash);
      const creditAmount = includedWash ? (washCreditValue == null ? Number(line.amount) : Math.min(Number(line.amount), Number(washCreditValue))) : 0;
      const includedExtra = line.kind === 'extra' && includedExtraIds.has(line.extraId);
      const promotionRate = promotionEligible && (line.serviceId === 'ceramic' || line.extraId === 'paint-polish') ? membershipPromotionRate(membership) : undefined;
      const included = includedExtra || (includedWash && creditAmount >= Number(line.amount));
      return {
        ...line,
        included,
        ...(creditAmount > 0 && !included ? { creditAmount, creditLabel: washCreditLabel } : {}),
        includedLabel: included ? 'Ingår i ditt medlemskap' : '',
        ...(NO_MEMBER_DISCOUNT_SERVICES.includes(line.serviceId) ? { promotionRate: 0 } : promotionRate ? { promotionRate } : {})
      };
    })
  });
}

function stripeLineItemsFromBookingLines(lines) {
  return lines.filter(line => Number(line.amountDue) > 0).map(line => ({
    quantity: 1,
    price_data: {
      currency: 'sek',
      unit_amount: Math.round(Number(line.amountDue) * 100),
      product_data: {
        name: `${line.label}${line.discountRate ? ` (−${Math.round(line.discountRate * 100)} % medlemsrabatt)` : ''}`
      }
    }
  }));
}

function removeBookingPricingLine({ booking, lineId, carServiceIds, serviceLabels, extrasCatalog }) {
  const lines = Array.isArray(booking.membershipPricingLines) ? booking.membershipPricingLines : [];
  const line = lines.find(item => item.id === lineId);
  if (!line) throw new Error('Prisraden finns inte kvar i bokningen.');
  let services = Array.isArray(booking.services) && booking.services.length ? [...booking.services] : [booking.service].filter(Boolean);
  let extras = [...(booking.extras || [])];
  let seatAddon = booking.seatAddon || 'none';
  let asphaltAddon = booking.asphaltAddon || 'none';
  const removedLines = [line];

  if (line.kind === 'service') {
    services = services.filter(id => id !== line.serviceId);
    if (!services.length) throw new Error('Ta bort hela bokningen via avbokning i stället.');
  } else if (line.kind === 'extra') {
    extras = extras.filter(id => id !== line.extraId);
  } else if (line.id.startsWith('seat-addon:')) {
    seatAddon = 'none';
  } else if (line.id === 'asphalt-addon') {
    asphaltAddon = 'none';
  }

  const washService = services.find(id => !carServiceIds.has(id));
  if (!washService) {
    for (const dependent of lines.filter(item => item.kind === 'addon' && ['asphalt-addon', 'seat-addon:2', 'seat-addon:3', 'seat-addon:5'].includes(item.id))) {
      if (!removedLines.some(item => item.id === dependent.id)) removedLines.push(dependent);
    }
    const dependentExtras = lines.filter(item => item.kind === 'extra' && ['wax', 'quick-wax', 'seats-2', 'seats-5'].includes(item.extraId));
    for (const dependent of dependentExtras) {
      if (!removedLines.some(item => item.id === dependent.id)) removedLines.push(dependent);
      extras = extras.filter(id => id !== dependent.extraId);
    }
    seatAddon = 'none';
    asphaltAddon = 'none';
  }

  const removedIds = new Set(removedLines.map(item => item.id));
  const retainedLines = lines.filter(item => !removedIds.has(item.id));
  const removedPaidCents = removedLines.reduce((sum, item) => sum + Math.max(0, Math.round(Number(item.amountDue || 0) * 100)), 0);
  const alreadyPaidCents = Math.max(0, Math.round(Number(booking.amountPaid || 0) * 100));
  const refundCents = Math.min(removedPaidCents, alreadyPaidCents);
  const removedIncludedLines = removedLines.filter(item => item.included);
  const remainingIncludedLines = retainedLines.filter(item => item.included);
  const remainingIncludedExtras = remainingIncludedLines.filter(item => item.kind === 'extra');
  const removedValue = removedLines.reduce((sum, item) => sum + Number(item.originalAmount ?? item.amount ?? 0), 0);
  const removedWash = removedLines.some(item => item.wash);
  const removedIncludedPerks = removedIncludedLines.filter(item => item.kind === 'extra');
  const hasMemberPerks = Number(booking.membershipWaxCreditCount || 0) + Number(booking.membershipQuickSealCreditCount || 0) + Number(booking.membershipSteamCreditCount || 0) > 0;
  const updatedBooking = {
    ...booking,
    services,
    service: services[0],
    extras,
    seatAddon,
    asphaltAddon,
    serviceLabel: [...services.map(id => serviceLabels[id] || id), ...extras.map(id => extrasCatalog[id]?.label || id)].join(' + '),
    membershipPricingLines: retainedLines,
    membershipPaidLines: retainedLines.filter(item => item.amountDue > 0),
    membershipIncludedLineCount: remainingIncludedLines.length,
    membershipIncludedValue: Math.max(0, Number(booking.membershipIncludedValue || 0) - removedIncludedLines.reduce((sum, item) => sum + Number(item.originalAmount ?? item.amount ?? 0), 0)),
    membershipDiscountAmount: retainedLines.reduce((sum, item) => sum + Number(item.discountAmount || 0), 0),
    membershipPromotionDiscountAmount: retainedLines.reduce((sum, item) => sum + (item.promotionRate ? Number(item.discountAmount || 0) : 0), 0),
    membershipCredit: Math.max(0, Number(booking.membershipCredit || 0) - (removedWash ? Number(line.creditAmount || line.originalAmount || line.amount || 0) : 0)),
    membershipRedemption: removedWash ? false : booking.membershipRedemption,
    membershipWashStatus: removedWash ? 'released' : booking.membershipWashStatus,
    membershipWashPeriodKey: removedWash ? null : booking.membershipWashPeriodKey,
    membershipWaxCreditCount: Math.max(0, Number(booking.membershipWaxCreditCount || 0) - removedIncludedPerks.filter(item => item.extraId === 'wax').length),
    membershipQuickSealCreditCount: Math.max(0, Number(booking.membershipQuickSealCreditCount || 0) - removedIncludedPerks.filter(item => item.extraId === 'quick-wax').length),
    membershipSteamCreditCount: Math.max(0, Number(booking.membershipSteamCreditCount || 0) - removedIncludedPerks.filter(item => ['seats-2', 'seats-5'].includes(item.extraId)).length),
    membershipBenefitStatus: remainingIncludedExtras.length ? booking.membershipBenefitStatus || 'reserved' : hasMemberPerks ? 'released' : booking.membershipBenefitStatus || null,
    amountPaid: Math.max(0, alreadyPaidCents - refundCents) / 100,
    price: Math.max(0, Number(booking.price || 0) - removedValue)
  };
  return { booking: updatedBooking, refundCents, removedLines };
}

function membershipPromotionRate(membership) {
  return pricingCatalog.membershipPromotionRate(membership);
}

function membershipPromotionAmount({ membership, services, extras, size, servicePrices, extrasCatalog }) {
  if (!membershipPromotionRate(membership)) return 0;
  const servicePromotion = services.includes('ceramic') ? Number(servicePrices.ceramic?.[size] || 0) : 0;
  const polishPrice = extras.includes('paint-polish') ? extrasCatalog['paint-polish']?.price : 0;
  const extraPromotion = typeof polishPrice === 'number' ? polishPrice : Number(polishPrice?.[size] || polishPrice?.small || 0);
  return servicePromotion + extraPromotion;
}

// The one function that decides balance, included items, discounts and total for a booking (server, booking page, receipts).
// `bookings` = the customer's reservations; pass null when they could not be loaded (then no credit is granted).
function priceMemberBooking({ membership, lines, services, size, date, bookings, selectedExtras, servicePrices, extrasCatalog, carServiceIds }) {
  const plan = pricingCatalog.membershipIsCurrentlyActive(membership) ? pricingCatalog.MEMBERSHIP_CATALOG[membership.planId] : null;
  const noCredit = { type: null, label: null, value: 0 };
  const noExtras = { waxCreditAmount: 0, waxCreditCount: 0, quickSealCreditCount: 0, steamCreditAmount: 0, steamCreditCount: 0, periodKey: null };
  if (!plan) {
    return { member: false, discountRate: 0, creditBenefit: noCredit, includedExtras: noExtras, usage: null, pricing: applyMembershipBookingPricing({ lines, membership: null, discountRate: 0 }) };
  }
  const washService = services.find(id => !carServiceIds.has(id));
  const usage = Array.isArray(bookings) ? benefits.membershipPeriodUsage({ planId: membership.planId, membershipStartedAt: membership.startedAt, date, bookings }) : null;
  const creditBenefit = usage && washService
    ? benefits.membershipWashCredit({
      planId: membership.planId,
      usedComplete: usage.complete.used + usage.complete.reserved,
      usedExterior: usage.exterior.used + usage.exterior.reserved,
      washService,
      size,
      servicePrices
    })
    : noCredit;
  const eligibleForSteam = services.some(id => ['premium', 'inout', 'interior', 'full'].includes(id));
  const includedExtras = usage
    ? benefits.includedMembershipExtras({ planId: membership.planId, membershipStartedAt: membership.startedAt, date, bookings, selectedExtras, eligibleForSteam, size, extrasCatalog })
    : noExtras;
  const discountRate = services.length || selectedExtras.length ? plan.discountRate : 0;
  const pricing = applyMembershipBookingPricing({
    lines,
    membership,
    discountRate,
    washCreditType: creditBenefit.value > 0 ? creditBenefit.type : null,
    washCreditValue: creditBenefit.value,
    washCreditLabel: creditBenefit.label || '',
    includedExtras
  });
  return { member: true, discountRate, creditBenefit, includedExtras, usage, pricing };
}

// Rows as shown to the customer: a wash deducted from a service becomes its own 'included, 0 kr' row (totals are unchanged).
function displayPriceRows(lines) {
  return lines.flatMap(line => Number(line.creditAmount) > 0
    ? [
      { ...line, id: `${line.id}:wash`, kind: 'credit', label: line.creditLabel || 'Tvätt', included: true, wash: false, originalAmount: line.creditAmount, creditAmount: 0, discountRate: 0, discountAmount: 0, amountDue: 0, includedLabel: 'Ingår i ditt medlemskap' },
      { ...line, creditAmount: 0 }
    ]
    : [line]);
}

const pricingApi = { calculateMembershipBookingAmount, calculateMembershipBookingLines, applyMembershipBookingPricing, priceMemberBooking, displayPriceRows, stripeLineItemsFromBookingLines, buildBookingPriceLines, removeBookingPricingLine, membershipPromotionAmount, membershipPromotionRate };
if (isNode) module.exports = pricingApi;
else root.PRIMA_BOOKING_PRICING = pricingApi;
})(typeof window !== 'undefined' ? window : globalThis);