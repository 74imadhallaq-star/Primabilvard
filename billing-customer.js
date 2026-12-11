'use strict';

async function findVerifiedBillingCustomer({ uid, membership, orders, stripe, billingAccount }) {
  if (membership?.stripeSubscriptionId) {
    const subscription = await stripe.subscriptions.retrieve(membership.stripeSubscriptionId);
    if (subscription.metadata?.firebaseUid !== uid) {
      throw new Error('Stripe-abonnemanget kunde inte verifieras för kontot.');
    }
    const customerId = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id;
    if (!customerId) throw new Error('Stripe-kunden för abonnemanget saknas.');
    return customerId;
  }

  if (billingAccount?.stripeCustomerId) {
    const customer = await stripe.customers.retrieve(billingAccount.stripeCustomerId);
    if (!customer.deleted && customer.metadata?.firebaseUid === uid) return customer.id;
    throw new Error('Den sparade Stripe-kunden kunde inte verifieras för kontot.');
  }

  for (const order of orders) {
    if (order.customerUid !== uid || order.status !== 'paid' || !order.stripeCheckoutSessionId) continue;
    const session = await stripe.checkout.sessions.retrieve(order.stripeCheckoutSessionId);
    if (session.metadata?.orderId !== order.id || session.payment_status !== 'paid') continue;
    const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id;
    if (customerId) return customerId;
  }
  return null;
}

module.exports = { findVerifiedBillingCustomer };