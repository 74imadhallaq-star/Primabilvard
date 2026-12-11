'use strict';

const { randomUUID } = require('node:crypto');
const { membershipPrice, membershipIsCurrentlyActive } = require('./membership-pricing');

function membershipIsActive(membership, now = Date.now()) {
  return membershipIsCurrentlyActive(membership, now);
}

function membershipMinimumTermEnd(membership) {
  if (membership?.period !== 'monthly') return null;
  const startValue = membership.startedAt?.toDate?.() || (membership.startedAt ? new Date(membership.startedAt) : null);
  if (!startValue || !Number.isFinite(startValue.getTime())) return null;
  return addCalendarMonths(startValue.getTime(), 3);
}

function membershipCanBeCancelled(membership, now = Date.now()) {
  const minimumTermEnd = membershipMinimumTermEnd(membership);
  return Number.isFinite(minimumTermEnd) && now >= minimumTermEnd;
}

async function reserveMembershipCheckout({ database, uid, planId, period, paymentOption, customerId, email, now = Date.now() }) {
  membershipPrice({ planId, period, paymentOption, newMember: false });
  const customerRef = database.collection('customers').doc(uid);
  const stateRef = database.collection('membershipCheckoutState').doc(uid);
  const attemptId = randomUUID();
  return database.runTransaction(async transaction => {
    const customerSnapshot = await transaction.get(customerRef);
    const stateSnapshot = await transaction.get(stateRef);
    const customer = customerSnapshot.data() || {};
    const state = stateSnapshot.data() || {};
    if (state.status === 'creating' || state.status === 'pending') {
      if (state.planId !== planId || state.period !== period || state.paymentOption !== paymentOption) {
        throw new Error('En medlemscheckout pågår redan.');
      }
      if (state.createdAtMs + 20 * 60 * 60 * 1000 <= now) {
        throw new Error('Tidigare checkout behöver kontrolleras. Kontakta kundtjänst.');
      }
      return state;
    }
    if (customer.membership?.status === 'active' && customer.membership.period !== 'monthly' &&
        !Number.isFinite(customer.membership.currentPeriodEnd?.toMillis?.())) {
      throw new Error('Slutdatum för tidigare medlemskap måste kontrolleras. Kontakta kundtjänst.');
    }
    if (membershipIsActive(customer.membership, now)) throw new Error('Du har redan ett aktivt medlemskap.');
    if (customer.membership?.stripeSubscriptionId && customer.membership.subscriptionTerminated !== true) {
      throw new Error('Ett tidigare abonnemang måste kontrolleras innan ett nytt medlemskap kan skapas.');
    }
    if (!state.attemptId && customer.membershipCheckout?.status === 'pending') {
      throw new Error('En tidigare medlemscheckout måste kontrolleras. Kontakta kundtjänst.');
    }
    const hasMembershipHistory = state.everMember || !!customer.membership || customer.membershipCheckout?.status === 'active';
    const newMember = !hasMembershipHistory;
    const reservation = {
      attemptId, planId, period, paymentOption, customerId: customerId || null,
      email: email || null, newMember, status: 'creating', createdAtMs: now,
      expiresAt: Math.floor(now / 1000) + 23 * 60 * 60,
      everMember: state.everMember === true, newMemberVerified: newMember
    };
    transaction.set(stateRef, reservation);
    return reservation;
  });
}

function addCalendarMonths(timestampMs, months) {
  const date = new Date(timestampMs);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date.getTime();
}

async function createInstallmentSchedule({ stripe, uid, reservation, customerId, paymentMethodId }) {
  if (!uid || !customerId || !paymentMethodId || !reservation?.attemptId || reservation.paymentOption !== 'installments') {
    throw new Error('Delbetalningens kund, betalningsmetod och reservation måste verifieras.');
  }
  const price = membershipPrice(reservation);
  if (!['6', '12'].includes(reservation.period) || !Number.isInteger(price.installmentAmount)) {
    throw new Error('Ogiltig delbetalningsperiod.');
  }
  const paymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId);
  const paymentMethodCustomer = typeof paymentMethod.customer === 'string'
    ? paymentMethod.customer
    : paymentMethod.customer?.id;
  if (paymentMethodCustomer !== customerId) {
    throw new Error('Betalningsmetoden tillhör inte den verifierade kunden.');
  }
  const metadata = {
    firebaseUid: uid,
    planId: reservation.planId,
    period: reservation.period,
    membershipAttemptId: reservation.attemptId,
    paymentOption: 'installments'
  };
  const recurringPrice = await stripe.prices.create({
    currency: 'sek',
    unit_amount: price.installmentAmount,
    recurring: { interval: 'month' },
    product_data: { name: `${price.plan.name} – ${price.months} månaders delbetalning` }
  }, { idempotencyKey: `membership-installment-price-${reservation.attemptId}` });
  let discounts;
  if (price.discount) {
    const coupon = await stripe.coupons.create({
      amount_off: price.discount,
      currency: 'sek',
      duration: 'once',
      name: 'Ny medlem'
    }, { idempotencyKey: `membership-installment-coupon-${reservation.attemptId}` });
    discounts = [{ coupon: coupon.id }];
  }
  return stripe.subscriptionSchedules.create({
    customer: customerId,
    start_date: 'now',
    end_behavior: 'cancel',
    default_settings: { collection_method: 'charge_automatically', default_payment_method: paymentMethodId },
    metadata,
    phases: [{
      items: [{ price: recurringPrice.id, quantity: 1 }],
      iterations: price.months,
      metadata,
      ...(discounts ? { discounts } : {})
    }]
  }, { idempotencyKey: `membership-installment-schedule-${reservation.attemptId}` });
}

async function createFixedTermScheduleFromSubscription({ stripe, uid, reservation, subscription }) {
  const months = Number(reservation?.period);
  if (!uid || !reservation?.attemptId || reservation.paymentOption !== 'installments' || !['6', '12'].includes(reservation.period) ||
      !subscription?.id || subscription.status !== 'active' || subscription.metadata?.firebaseUid !== uid ||
      subscription.metadata?.membershipAttemptId !== reservation.attemptId || subscription.metadata?.planId !== reservation.planId ||
      subscription.metadata?.period !== reservation.period || subscription.metadata?.paymentOption !== 'installments') {
    throw new Error('Den betalda prenumerationen kunde inte verifieras för bindningstiden.');
  }
  const metadata = {
    firebaseUid: uid,
    planId: reservation.planId,
    period: reservation.period,
    membershipAttemptId: reservation.attemptId,
    paymentOption: 'installments'
  };
  const schedule = await stripe.subscriptionSchedules.create(
    { from_subscription: subscription.id },
    { idempotencyKey: `membership-schedule-adopt-${reservation.attemptId}` }
  );
  const phase = schedule.phases?.[0];
  if (!phase?.start_date || !Array.isArray(phase.items) || !phase.items.length) {
    throw new Error('Stripe-schemat saknar den aktiva medlemsperioden.');
  }
  return stripe.subscriptionSchedules.update(schedule.id, {
    end_behavior: 'cancel',
    metadata,
    phases: [{
      start_date: phase.start_date,
      iterations: months - 1,
      items: phase.items.map(item => ({
        price: typeof item.price === 'string' ? item.price : item.price.id,
        quantity: item.quantity || 1
      })),
      metadata,
      proration_behavior: 'none'
    }]
  }, { idempotencyKey: `membership-schedule-lock-${reservation.attemptId}` });
}

async function createStripeMembershipSession({ stripe, uid, reservation, siteUrl }) {
  const { planId, period } = reservation;
  const price = membershipPrice(reservation);
  const installments = reservation.paymentOption === 'installments';
  const monthly = period === 'monthly';
  const subscription = monthly || installments;
  const metadata = {
    firebaseUid: uid, planId, period,
    membershipAttemptId: reservation.attemptId,
    paymentOption: reservation.paymentOption
  };
  let discounts;
  if (price.discount) {
    const coupon = await stripe.coupons.create({
      amount_off: price.discount, currency: 'sek', duration: 'once', name: 'Ny medlem'
    }, { idempotencyKey: `membership-coupon-${reservation.attemptId}` });
    discounts = [{ coupon: coupon.id }];
  }
  const unitAmount = monthly ? price.regularAmount : installments ? price.installmentAmount : price.total;
  const productName = monthly ? `${price.plan.name} – månadsmedlemskap` : installments
    ? `${price.plan.name} – ${price.months} månaders delbetalning`
    : `${price.plan.name} – ${price.months} månader förutbetald`;
  return stripe.checkout.sessions.create({
    mode: subscription ? 'subscription' : 'payment',
    payment_method_types: ['card'],
    line_items: [{ quantity: 1, price_data: {
      currency: 'sek', unit_amount: unitAmount,
      ...(subscription ? { recurring: { interval: 'month' } } : {}),
      product_data: { name: productName }
    } }],
    ...(subscription ? { subscription_data: { metadata } } : {}),
    ...(discounts ? { discounts } : {}),
    ...(reservation.customerId ? { customer: reservation.customerId } : {
      ...(reservation.email ? { customer_email: reservation.email } : {}),
      ...(!subscription ? { customer_creation: 'always' } : {})
    }),
    client_reference_id: uid, metadata, expires_at: reservation.expiresAt,
    success_url: `${siteUrl}/account.html?membership=success`,
    cancel_url: `${siteUrl}/account.html?membership=cancelled`
  }, { idempotencyKey: `membership-session-${reservation.attemptId}` });
}

async function activateMembershipCheckout({ database, session, subscription, schedule, eventCreated, timestamp, serverTimestamp }) {
  const uid = String(session.metadata?.firebaseUid || '');
  const attemptId = String(session.metadata?.membershipAttemptId || '');
  if (!uid || !attemptId || session.client_reference_id !== uid || session.payment_status !== 'paid') return false;
  const stateRef = database.collection('membershipCheckoutState').doc(uid);
  const customerRef = database.collection('customers').doc(uid);
  return database.runTransaction(async transaction => {
    const stateSnapshot = await transaction.get(stateRef);
    const state = stateSnapshot.data();
    if (!state || state.attemptId !== attemptId || !['creating', 'pending', 'active'].includes(state.status)) return false;
    if (state.stripeSessionId && state.stripeSessionId !== session.id) return false;
    if (state.status === 'active') return state.stripeSessionId === session.id;
    const price = membershipPrice(state);
    const installments = state.paymentOption === 'installments';
    const expectedMode = state.period === 'monthly' || installments ? 'subscription' : 'payment';
    const expectedAmount = installments ? price.firstInstallmentAmount : price.total;
    if (session.metadata.planId !== state.planId || session.metadata.period !== state.period ||
        session.metadata.paymentOption !== state.paymentOption || session.mode !== expectedMode ||
        session.currency !== 'sek' || session.amount_total !== expectedAmount) {
      throw new Error('Medlemscheckoutens betalningsuppgifter stämmer inte.');
    }
    if (expectedMode === 'subscription' && (!subscription || subscription.id !== session.subscription ||
        subscription.metadata?.firebaseUid !== uid || subscription.metadata?.membershipAttemptId !== attemptId ||
        subscription.metadata?.paymentOption !== state.paymentOption || subscription.status !== 'active')) {
      throw new Error('Medlemsabonnemanget kunde inte verifieras.');
    }
    if (installments && (!schedule || schedule.status !== 'active' || schedule.end_behavior !== 'cancel' ||
        schedule.metadata?.firebaseUid !== uid || schedule.metadata?.membershipAttemptId !== attemptId ||
        schedule.phases?.[0]?.end_date !== addCalendarMonths(schedule.phases[0].start_date * 1000, price.months - 1) / 1000)) {
      throw new Error('Medlemskapets bindningstid kunde inte verifieras.');
    }
    const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id || null;
    const currentPeriodEnd = installments
      ? timestamp(schedule.phases[0].end_date * 1000)
      : subscription?.current_period_end
      ? timestamp(subscription.current_period_end * 1000)
      : state.period !== 'monthly' ? timestamp(addCalendarMonths(eventCreated * 1000, price.months)) : null;
    transaction.set(customerRef, {
      stripeCustomerId: customerId,
      membership: {
        planId: state.planId, planName: price.plan.name, period: state.period, status: 'active',
        cancelAtPeriodEnd: false, subscriptionTerminated: false, endedAt: null,
        currentPeriodEnd, startedAt: serverTimestamp(), stripeCustomerId: customerId,
        stripeSubscriptionId: session.subscription || null,
        stripeSubscriptionScheduleId: schedule?.id || null,
        stripeCheckoutSessionId: session.id,
        paymentOption: state.paymentOption
      },
      membershipCheckout: { planId: state.planId, period: state.period, paymentOption: state.paymentOption, status: 'active', stripeSessionId: session.id, updatedAt: serverTimestamp() }
    }, { merge: true });
    transaction.set(stateRef, { ...state, status: 'active', stripeSessionId: session.id, everMember: true, newMemberVerified: true });
    return true;
  });
}

async function expireMembershipCheckout({ database, session }) {
  const uid = String(session.metadata?.firebaseUid || '');
  const attemptId = String(session.metadata?.membershipAttemptId || '');
  if (!uid || !attemptId) return false;
  const stateRef = database.collection('membershipCheckoutState').doc(uid);
  return database.runTransaction(async transaction => {
    const snapshot = await transaction.get(stateRef);
    const state = snapshot.data();
    if (!state || state.attemptId !== attemptId || !['creating', 'pending'].includes(state.status) ||
        (state.stripeSessionId && state.stripeSessionId !== session.id)) return false;
    transaction.set(stateRef, { ...state, status: 'expired', stripeSessionId: session.id });
    return true;
  });
}

module.exports = { membershipIsActive, membershipCanBeCancelled, membershipMinimumTermEnd, reserveMembershipCheckout, addCalendarMonths, createInstallmentSchedule, createFixedTermScheduleFromSubscription, createStripeMembershipSession, activateMembershipCheckout, expireMembershipCheckout };