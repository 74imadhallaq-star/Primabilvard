'use strict';

const BENEFIT_MEMBERSHIP_CATALOG = typeof module !== 'undefined' && module.exports
  ? require('./membership-pricing').MEMBERSHIP_CATALOG
  : window.PRIMA_MEMBERSHIP_CATALOG;

// Services that already contain a wash; the included wash's value is deducted from their price.
const COMPLETE_WASH_SERVICES = ['premium', 'inout', 'interior', 'full', 'ceramic'];
const EXTERIOR_WASH_SERVICES = ['basic', 'asphalt-removal'];

function washCreditTypeForService(service) {
  if (COMPLETE_WASH_SERVICES.includes(service)) return 'complete';
  if (EXTERIOR_WASH_SERVICES.includes(service)) return 'basic';
  return null;
}

function membershipWashCredit({ planId, usedComplete, usedExterior, washService, size, servicePrices }) {
  const plan = BENEFIT_MEMBERSHIP_CATALOG[planId];
  if (!plan) return { type: null, label: null, value: 0 };
  const type = washCreditTypeForService(washService);
  const priceOf = id => servicePrices[id][size] ?? servicePrices[id].small;
  if (type === 'complete' && usedComplete < plan.completeWashes) {
    return { type: 'complete', label: 'Komplett in- och utvändig tvätt', value: priceOf('premium') };
  }
  if (type === 'basic' && usedExterior < plan.exteriorWashes) {
    return { type: 'basic', label: 'Utvändig tvätt', value: priceOf('basic') };
  }
  return { type: null, label: null, value: 0 };
}

function asDate(value) {
  if (!value) return null;
  const date = value?.toDate?.() || (typeof value?.toMillis === 'function' ? new Date(value.toMillis()) : value instanceof Date ? value : new Date(value));
  return Number.isFinite(date.getTime()) ? date : null;
}

function membershipBookingIsInactive(booking) {
  const inactiveStatuses = new Set(['cancelled', 'canceled', 'failed', 'expired', 'aborted', 'void']);
  return inactiveStatuses.has(String(booking.paymentStatus || '').toLowerCase()) || inactiveStatuses.has(String(booking.status || '').toLowerCase());
}

function membershipReservationExpired(booking) {
  if (String(booking.paymentStatus || '').toLowerCase() !== 'pending') return false;
  const expiresAt = asDate(booking.membershipReservationExpiresAt) || asDate(booking.membershipRedemptionExpiresAt);
  return Boolean(expiresAt && expiresAt.getTime() <= Date.now());
}

function membershipBenefitPeriod({ date, membershipStartedAt }) {
  const bookingDate = asDate(date);
  const startDate = asDate(membershipStartedAt);
  if (!bookingDate || !startDate) return { number: null, key: null };
  let number = (bookingDate.getUTCFullYear() - startDate.getUTCFullYear()) * 12 + bookingDate.getUTCMonth() - startDate.getUTCMonth();
  const lastDay = new Date(Date.UTC(bookingDate.getUTCFullYear(), bookingDate.getUTCMonth() + 1, 0)).getUTCDate();
  const anniversaryDay = Math.min(startDate.getUTCDate(), lastDay);
  if (bookingDate.getUTCDate() < anniversaryDay) number -= 1;
  if (number < 0) return { number: null, key: null };
  const periodNumber = number + 1;
  const periodStart = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth() + number, Math.min(startDate.getUTCDate(), new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth() + number + 1, 0)).getUTCDate())));
  const nextStartMonth = startDate.getUTCMonth() + periodNumber;
  const nextPeriodStart = new Date(Date.UTC(startDate.getUTCFullYear(), nextStartMonth, Math.min(startDate.getUTCDate(), new Date(Date.UTC(startDate.getUTCFullYear(), nextStartMonth + 1, 0)).getUTCDate())));
  const periodEnd = new Date(nextPeriodStart.getTime() - 86400000);
  return {
    number: periodNumber,
    key: `${startDate.toISOString().slice(0, 10)}:${periodNumber}`,
    startDate: periodStart.toISOString().slice(0, 10),
    endDate: periodEnd.toISOString().slice(0, 10)
  };
}

function membershipExtraUsage({ bookings, period, membershipStartedAt, date, field, allowance }) {
  if (!period?.key) return { used: 0, reserved: 0, remaining: 0, allowance, periodKey: null, periodNumber: null };
  const usage = bookings.reduce((result, booking) => {
    if (membershipBookingIsInactive(booking) || booking.membershipBenefitStatus === 'released' || membershipReservationExpired(booking)) return result;
    const key = booking.membershipBenefitPeriodKey || membershipBenefitPeriod({ date: booking.date, membershipStartedAt }).key;
    if (key !== period.key) return result;
    const count = Math.max(0, Number(booking[field] || 0));
    if (booking.membershipBenefitStatus === 'completed') result.used += count;
    else result.reserved += count;
    return result;
  }, { used: 0, reserved: 0 });
  return {
    ...usage,
    remaining: Math.max(0, allowance - usage.used - usage.reserved),
    allowance,
    periodKey: period.key,
    periodNumber: period.number
  };
}

function membershipPeriodUsage({ planId, membershipStartedAt, date, bookings }) {
  const plan = BENEFIT_MEMBERSHIP_CATALOG[planId];
  const period = membershipBenefitPeriod({ date, membershipStartedAt });
  const emptyCredit = included => ({ included, used: 0, reserved: 0, remaining: included });
  if (!plan || !period.key) return { period, complete: emptyCredit(0), exterior: emptyCredit(0), extras: [] };
  const periodBookings = bookings.filter(booking => {
    if (membershipBookingIsInactive(booking) || membershipReservationExpired(booking)) return false;
    const washPeriodKey = booking.membershipWashPeriodKey || booking.membershipBenefitPeriodKey || membershipBenefitPeriod({ date: booking.date, membershipStartedAt }).key;
    const benefitPeriodKey = booking.membershipBenefitPeriodKey || membershipBenefitPeriod({ date: booking.date, membershipStartedAt }).key;
    return (booking.membershipWashStatus !== 'released' && Number(booking.membershipCredit || 0) > 0 && washPeriodKey === period.key) ||
      (booking.membershipBenefitStatus !== 'released' && benefitPeriodKey === period.key && (Number(booking.membershipWaxCreditCount || 0) + Number(booking.membershipQuickSealCreditCount || 0) + Number(booking.membershipSteamCreditCount || 0) > 0));
  });
  const washUsage = type => periodBookings.reduce((usage, booking) => {
    if (booking.membershipWashStatus === 'released') return usage;
    const legacy = !booking.membershipCreditType && Number(booking.membershipCredit || 0) > 0;
    const matches = booking.membershipCreditType === type || (legacy && type === 'complete');
    if (!matches) return usage;
    const status = booking.membershipWashStatus || (booking.membershipBenefitStatus === 'completed' ? 'completed' : null);
    if (status === 'completed') usage.used += 1;
    else usage.reserved += 1;
    return usage;
  }, { used: 0, reserved: 0 });
  const credit = (included, usage) => ({ ...usage, included, remaining: Math.max(0, included - usage.used - usage.reserved) });
  const complete = credit(plan.completeWashes, washUsage('complete'));
  const exterior = credit(plan.exteriorWashes, washUsage('basic'));
  const waxDue = !plan.waxEveryOtherMonth || period.number % 2 === 1;
  const definitions = [
    ...(plan.quickSealCredits ? [{ key: 'quickSeal', label: 'Snabbförsegling', field: 'membershipQuickSealCreditCount', included: plan.quickSealCredits }] : []),
    ...(plan.steamWashCredits ? [{ key: 'steam', label: 'Ång-/klädseltvätt', field: 'membershipSteamCreditCount', included: plan.steamWashCredits }] : []),
    ...(plan.waxCredits && waxDue ? [{ key: 'wax', label: 'Vaxbehandling', field: 'membershipWaxCreditCount', included: plan.waxCredits }] : []),
    ...(plan.waxCredits && !waxDue ? [{ key: 'wax', label: 'Vaxbehandling', nextPeriod: true, included: 0 }] : [])
  ];
  const extras = definitions.map(definition => definition.nextPeriod
    ? { ...definition, used: 0, reserved: 0, remaining: 0 }
    : { ...definition, ...membershipExtraUsage({ bookings, period, membershipStartedAt, date, field: definition.field, allowance: definition.included }) });
  return { period, complete, exterior, extras };
}

function includedMembershipExtras({ planId, membershipStartedAt, date, monthKey, bookings, selectedExtras, eligibleForSteam = true, size, extrasCatalog }) {
  const plan = BENEFIT_MEMBERSHIP_CATALOG[planId];
  const empty = { waxCreditAmount: 0, waxCreditCount: 0, quickSealCreditCount: 0, steamCreditAmount: 0, steamCreditCount: 0, waxRemaining: 0, quickSealRemaining: 0, steamRemaining: 0, periodNumber: null, periodKey: null };
  if (!plan) return empty;
  const selectedDate = date || (monthKey ? `${monthKey}-01` : null);
  const period = membershipBenefitPeriod({ date: selectedDate, membershipStartedAt });
  const waxDue = !plan.waxEveryOtherMonth || (period.number !== null && period.number % 2 === 1);
  const waxUsage = membershipExtraUsage({ bookings, period, membershipStartedAt, date: selectedDate, field: 'membershipWaxCreditCount', allowance: waxDue ? plan.waxCredits : 0 });
  const quickSealUsage = membershipExtraUsage({ bookings, period, membershipStartedAt, date: selectedDate, field: 'membershipQuickSealCreditCount', allowance: plan.quickSealCredits });
  const steamUsage = membershipExtraUsage({ bookings, period, membershipStartedAt, date: selectedDate, field: 'membershipSteamCreditCount', allowance: plan.steamWashCredits });
  const waxRemaining = waxUsage.remaining;
  const quickSealRemaining = quickSealUsage.remaining;
  const steamRemaining = steamUsage.remaining;
  const selectedWaxExtra = selectedExtras.includes('wax');
  const selectedQuickWaxExtra = selectedExtras.includes('quick-wax');
  const quickSealCreditCount = selectedQuickWaxExtra ? Math.min(1, quickSealRemaining) : 0;
  const waxCreditCount = selectedWaxExtra && waxDue ? Math.min(1, waxRemaining) : 0;
  const seatExtra = selectedExtras.find(id => id === 'seats-2' || id === 'seats-5');
  const steamCreditCount = seatExtra && eligibleForSteam ? Math.min(1, steamRemaining) : 0;
  const waxCreditAmount = waxCreditCount * Number(extrasCatalog.wax?.price || 0) + quickSealCreditCount * Number(extrasCatalog['quick-wax']?.price || 0);
  const seatPrice = seatExtra ? extrasCatalog[seatExtra]?.price : 0;
  const steamCreditAmount = steamCreditCount
    ? (typeof seatPrice === 'number' ? seatPrice : seatPrice?.[size] || seatPrice?.small || 0)
    : 0;
  return { waxCreditAmount, waxCreditCount, quickSealCreditCount, steamCreditAmount, steamCreditCount, steamExtraId: steamCreditCount ? seatExtra : null, waxRemaining, quickSealRemaining, steamRemaining, periodNumber: period.number, periodKey: period.key };
}

const membershipBenefits = { includedMembershipExtras, membershipBenefitPeriod, membershipExtraUsage, membershipPeriodUsage, membershipWashCredit, washCreditTypeForService };
if (typeof module !== 'undefined' && module.exports) module.exports = membershipBenefits;
else if (typeof window !== 'undefined') window.PRIMA_MEMBERSHIP_BENEFITS = membershipBenefits;
