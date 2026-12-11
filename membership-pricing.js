'use strict';

const MEMBERSHIP_CATALOG = Object.freeze({
  start: { name: 'Prima Start', maxVehicles: 1, monthlyPrice: 495, completeWashes: 1, exteriorWashes: 1, discountRate: 0.05, quickSealCredits: 0, waxCredits: 0, waxEveryOtherMonth: false, steamWashCredits: 0 },
  standard: { name: 'Prima Standard', maxVehicles: 1, monthlyPrice: 695, completeWashes: 2, exteriorWashes: 1, discountRate: 0.10, quickSealCredits: 0, waxCredits: 0, waxEveryOtherMonth: false, steamWashCredits: 0 },
  plus: { name: 'Prima Plus', maxVehicles: 1, monthlyPrice: 995, completeWashes: 3, exteriorWashes: 2, discountRate: 0.15, quickSealCredits: 1, waxCredits: 0, waxEveryOtherMonth: false, steamWashCredits: 0 },
  premium: { name: 'Prima Premium', maxVehicles: 2, monthlyPrice: 1295, regularMonthlyPrice: 1895, completeWashes: 3, exteriorWashes: 2, discountRate: 0.20, quickSealCredits: 0, waxCredits: 1, waxEveryOtherMonth: true, steamWashCredits: 1 },
  family: { name: 'Prima Family', maxVehicles: 4, monthlyPrice: 1995, regularMonthlyPrice: 2495, completeWashes: 3, exteriorWashes: 3, discountRate: 0.30, quickSealCredits: 0, waxCredits: 2, waxEveryOtherMonth: false, steamWashCredits: 2 }
});

function membershipPrice({ planId, period, paymentOption, newMember }) {
  if (!Object.hasOwn(MEMBERSHIP_CATALOG, planId)) throw new Error('Ogiltigt medlemskap.');
  const plan = MEMBERSHIP_CATALOG[planId];
  if (!['monthly', '6', '12'].includes(period)) throw new Error('Ogiltig betalningsperiod.');
  if (period === 'monthly' ? paymentOption !== 'monthly' : !['upfront', 'installments'].includes(paymentOption)) {
    throw new Error('Ogiltigt betalningssätt.');
  }
  const months = period === 'monthly' ? 1 : Number(period);
  const regularAmount = plan.monthlyPrice * 100;
  const contractAmount = period === 'monthly' ? regularAmount : regularAmount * months * 9 / 10;
  const discount = newMember && planId !== 'start' ? 10000 : 0;
  const total = contractAmount - discount;
  const installmentAmount = contractAmount / months;
  return {
    plan,
    months,
    regularAmount,
    discount,
    total,
    installmentAmount,
    firstInstallmentAmount: installmentAmount - discount
  };
}

// Only fixed-term memberships carry an end date; monthly and legacy/test memberships stay active until cancelled.
function membershipIsCurrentlyActive(membership, now = Date.now()) {
  if (membership?.status !== 'active') return false;
  if (!['3', '6', '12'].includes(String(membership.period))) return true;
  const end = membership.currentPeriodEnd?.toMillis?.() ?? membership.currentPeriodEnd?.toDate?.().getTime();
  return Number.isFinite(end) && end > now;
}

// 12-month memberships (every plan): 50 % off ceramic coating and paint polish. Replaces the normal member discount on those services.
function membershipPromotionRate(membership, now = Date.now()) {
  return membershipIsCurrentlyActive(membership, now) && String(membership.period) === '12' && Boolean(MEMBERSHIP_CATALOG[membership.planId]) ? 0.50 : 0;
}

// The single rounding rule for every member price shown or charged (SEK, two decimals).
function memberPrice(amount, rate) {
  return Math.round(Number(amount || 0) * 100 * (1 - Math.max(0, Math.min(1, Number(rate || 0))))) / 100;
}

// Display format for every price: whole kronor stay whole, anything else shows two decimals.
function formatKr(amount) {
  const value = Number(amount || 0);
  return `${value.toLocaleString('sv-SE', { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 })} kr`;
}

function membershipDiscountRate(membership, now = Date.now()) {
  if (!membershipIsCurrentlyActive(membership, now)) return 0;
  return MEMBERSHIP_CATALOG[membership.planId]?.discountRate || 0;
}

// Registration numbers: Swedish formats ABC123 and ABC12A. Stored uppercase without spaces or hyphens.
function normalizeRegistration(value) {
  return String(value ?? '').toUpperCase().replace(/[\s-]/g, '');
}

function isValidRegistration(value) {
  return /^[A-Z]{3}\d{2}[\dA-Z]$/.test(normalizeRegistration(value));
}

// Empty entries are ignored. Returns { ok, vehicles, error } for a plan; the first plate is required when requireOne is set.
function validateVehicles(planId, list, { requireOne = false } = {}) {
  const plan = MEMBERSHIP_CATALOG[planId];
  if (!plan) return { ok: false, vehicles: [], error: 'Ogiltigt medlemskap.' };
  const entries = (Array.isArray(list) ? list : []).map(normalizeRegistration).filter(Boolean);
  if (requireOne && entries.length < 1) return { ok: false, vehicles: [], error: 'Ange minst ett registreringsnummer.' };
  if (entries.length > plan.maxVehicles) return { ok: false, vehicles: entries, error: `${plan.name} har plats för högst ${plan.maxVehicles} ${plan.maxVehicles === 1 ? 'bil' : 'bilar'}.` };
  const bad = entries.find(entry => !isValidRegistration(entry));
  if (bad) return { ok: false, vehicles: entries, error: `Registreringsnumret ${bad} har fel format. Använd ABC123 eller ABC12A.` };
  const duplicate = entries.find((entry, index) => entries.indexOf(entry) !== index);
  if (duplicate) return { ok: false, vehicles: entries, error: `Registreringsnumret ${duplicate} är angivet flera gånger.` };
  return { ok: true, vehicles: entries, error: '' };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { MEMBERSHIP_CATALOG, membershipPrice, membershipIsCurrentlyActive, membershipDiscountRate, membershipPromotionRate, memberPrice, formatKr, normalizeRegistration, isValidRegistration, validateVehicles };
} else if (typeof window !== 'undefined') {
  window.PRIMA_NORMALIZE_REGISTRATION = normalizeRegistration;
  window.PRIMA_VALIDATE_VEHICLES = validateVehicles;
  window.PRIMA_MEMBERSHIP_CATALOG = MEMBERSHIP_CATALOG;
  window.PRIMA_MEMBERSHIP_PRICE = membershipPrice;
  window.PRIMA_MEMBERSHIP_IS_ACTIVE = membershipIsCurrentlyActive;
  window.PRIMA_MEMBERSHIP_DISCOUNT_RATE = membershipDiscountRate;
  window.PRIMA_MEMBERSHIP_PROMOTION_RATE = membershipPromotionRate;
  window.PRIMA_MEMBER_PRICE = memberPrice;
  window.PRIMA_FORMAT_KR = formatKr;
}