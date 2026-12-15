const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret, defineString } = require('firebase-functions/params');
const admin = require('firebase-admin');
const Stripe = require('stripe');
const { applyMembershipBookingPricing, priceMemberBooking, displayPriceRows, stripeLineItemsFromBookingLines, buildBookingPriceLines, removeBookingPricingLine } = require('./booking-membership-pricing');
const { includedMembershipExtras, membershipBenefitPeriod, membershipPeriodUsage, membershipWashCredit } = require('./membership-benefits');
const { findVerifiedBillingCustomer } = require('./billing-customer');
const { normalizeCustomerProfile, stripeCustomerProfileUpdate } = require('./customer-profile');
const { productCheckoutFulfillmentOptions } = require('./product-fulfillment');
const { MEMBERSHIP_CATALOG, membershipPrice, membershipDiscountRate: sharedMembershipDiscountRate, memberPrice, formatKr, normalizeRegistration, validateVehicles } = require('./membership-pricing');
const {
  membershipIsActive,
  membershipCanBeCancelled,
  membershipMinimumTermEnd,
  reserveMembershipCheckout,
  createStripeMembershipSession,
  createFixedTermScheduleFromSubscription,
  activateMembershipCheckout,
  expireMembershipCheckout
} = require('./membership-checkout');

admin.initializeApp();

const stripeSecretKey = defineSecret('STRIPE_SECRET_KEY');
const stripeWebhookSecret = defineSecret('STRIPE_WEBHOOK_SECRET');
const resendApiKey = defineSecret('RESEND_API_KEY');
const ownerNotificationEmail = defineString('OWNER_NOTIFICATION_EMAIL', { default: 'foretag@primabilvard.com' });

// Active members can only book cars that are registered on their membership.
function assertRegisteredVehicle(customer, registration) {
  if (!membershipIsActive(customer?.membership)) return;
  const vehicles = Array.isArray(customer.vehicles) ? customer.vehicles : [];
  if (!vehicles.length) throw new Error('Registrera din bil på Mitt konto innan du bokar med medlemskap.');
  if (!vehicles.includes(normalizeRegistration(registration))) throw new Error('Registreringsnumret är inte registrerat på ditt medlemskap. Välj en av dina registrerade bilar.');
}

function allowCors(response) {
  response.set('Access-Control-Allow-Origin', '*');
  response.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  response.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}

async function getVerifiedBillingCustomer(database, stripe, uid) {
  const [profile, billing, orderSnapshot] = await Promise.all([
    database.collection('customers').doc(uid).get(),
    database.collection('billingAccounts').doc(uid).get(),
    database.collection('orders').where('customerUid', '==', uid).get()
  ]);
  return findVerifiedBillingCustomer({
    uid,
    membership: profile.data()?.membership,
    billingAccount: billing.data(),
    orders: orderSnapshot.docs.map(doc => ({ ...doc.data(), id: doc.id })),
    stripe
  });
}

async function getOrCreateBillingCustomer(database, stripe, uid) {
  const customerRef = database.collection('customers').doc(uid);
  const profile = (await customerRef.get()).data() || {};
  let customerId = await getVerifiedBillingCustomer(database, stripe, uid);
  if (!customerId) {
    const customer = await stripe.customers.create({
      ...(profile.email ? { email: profile.email } : {}),
      ...stripeCustomerProfileUpdate({
        name: profile.name || 'Prima Bilvård kund',
        phone: profile.phone || '',
        streetAddress: profile.streetAddress || '',
        postalCode: profile.postalCode || '',
        city: profile.city || ''
      }),
      metadata: { firebaseUid: uid }
    }, { idempotencyKey: `billing-customer-profile-${uid}` });
    customerId = customer.id;
    await database.collection('billingAccounts').doc(uid).set({
      stripeCustomerId: customerId,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  } else {
    await stripe.customers.update(customerId, stripeCustomerProfileUpdate({
      name: profile.name || 'Prima Bilvård kund',
      phone: profile.phone || '',
      streetAddress: profile.streetAddress || '',
      postalCode: profile.postalCode || '',
      city: profile.city || ''
    }));
  }
  return customerId;
}

exports.createPaymentMethodPortal = onRequest(
  { region: 'europe-west1', secrets: [stripeSecretKey], invoker: 'public' },
  async (request, response) => {
    allowCors(response);
    if (request.method === 'OPTIONS') { response.status(204).send(''); return; }
    if (request.method !== 'POST') { response.status(405).json({ error: 'Method not allowed' }); return; }

    try {
      const authorization = String(request.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      if (!authorization) return response.status(401).json({ error: 'Logga in för att hantera betalningsmetoder.' });
      const decoded = await admin.auth().verifyIdToken(authorization, true);
      const database = admin.firestore();
      const stripe = new Stripe(stripeSecretKey.value());
      const customerId = await getOrCreateBillingCustomer(database, stripe, decoded.uid);

      const configurations = await stripe.billingPortal.configurations.list({ active: true, limit: 100 });
      let configuration = configurations.data.find(item =>
        item.metadata?.purpose === 'primabilvard-payment-methods' && item.features?.payment_method_update?.enabled === true &&
        !item.features?.subscription_cancel?.enabled && !item.features?.subscription_update?.enabled
      );
      if (!configuration) {
        configuration = await stripe.billingPortal.configurations.create({
          features: {
            payment_method_update: { enabled: true },
            subscription_cancel: { enabled: false },
            subscription_update: { enabled: false },
            invoice_history: { enabled: false },
            customer_update: { enabled: false }
          },
          metadata: { purpose: 'primabilvard-payment-methods' }
        });
      }
      const session = await stripe.billingPortal.sessions.create({
        customer: customerId,
        configuration: configuration.id,
        return_url: 'https://primabilvard.com/account.html',
        locale: 'sv'
      });
      response.set('Cache-Control', 'no-store');
      return response.status(200).json({ url: session.url });
    } catch (error) {
      console.error('Payment method portal error:', error);
      return response.status(400).json({ error: 'Betalningsmetoderna kunde inte öppnas. Försök igen eller kontakta oss.' });
    }
  }
);

exports.saveCustomerProfile = onRequest(
  { region: 'europe-west1', secrets: [stripeSecretKey], invoker: 'public' },
  async (request, response) => {
    allowCors(response);
    if (request.method === 'OPTIONS') { response.status(204).send(''); return; }
    if (request.method !== 'POST') { response.status(405).json({ error: 'Method not allowed' }); return; }
    try {
      const authorization = String(request.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      if (!authorization) throw new Error('Logga in för att spara profilen.');
      const decoded = await admin.auth().verifyIdToken(authorization);
      const profile = normalizeCustomerProfile(request.body || {});
      const database = admin.firestore();
      await database.collection('customers').doc(decoded.uid).set({
        ...profile,
        email: decoded.email || '',
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      let billingSynced = false;
      try {
        const stripe = new Stripe(stripeSecretKey.value());
        const customerId = await getVerifiedBillingCustomer(database, stripe, decoded.uid);
        if (customerId) {
          await stripe.customers.update(customerId, stripeCustomerProfileUpdate(profile));
          billingSynced = true;
        }
      } catch (error) {
        console.warn('Customer billing address could not be synced to Stripe:', error.message);
      }
      response.status(200).json({ saved: true, billingSynced });
    } catch (error) {
      response.status(400).json({ error: error.message || 'Profilen kunde inte sparas.' });
    }
  }
);

function productOrderId() {
  return `order_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function membershipDiscountRate(membership) {
  return sharedMembershipDiscountRate(membership);
}

function bookingMembershipDiscountRate(membership, services, extras) {
  const rate = membershipDiscountRate(membership);
  return services.length || extras.length ? rate : 0;
}

async function recordCustomerPayment(uid, paymentId, payment) {
  if (!uid || !paymentId) return;
  await admin.firestore().collection('customers').doc(uid).collection('paymentHistory').doc(String(paymentId)).set({
    ...payment,
    id: String(paymentId),
    createdAt: payment.createdAt || admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
}

exports.createProductCheckout = onRequest(
  { region: 'europe-west1', secrets: [stripeSecretKey], invoker: 'public' },
  async (request, response) => {
    allowCors(response);
    if (request.method === 'OPTIONS') {
      response.status(204).send('');
      return;
    }
    if (request.method !== 'POST') {
      response.status(405).json({ error: 'Method not allowed' });
      return;
    }

    try {
      const requestedItems = Array.isArray(request.body?.items) ? request.body.items : [];
      const normalizedItems = requestedItems
        .map(item => ({ id: String(item.id || ''), quantity: Math.max(1, Math.min(20, Math.floor(Number(item.quantity) || 0))) }))
        .filter(item => item.id && item.quantity > 0);
      if (!normalizedItems.length) {
        response.status(400).json({ error: 'Varukorgen är tom.' });
        return;
      }

      const authorization = String(request.headers.authorization || '').replace(/^Bearer /i, '').trim();
      const decoded = authorization ? await admin.auth().verifyIdToken(authorization) : null;

      const database = admin.firestore();
      const customerSnapshot = decoded ? await database.collection('customers').doc(decoded.uid).get() : null;
      const membership = customerSnapshot?.data()?.membership || null;
      const discountRate = membershipDiscountRate(membership);
      const productSnapshots = await Promise.all(normalizedItems.map(item => database.collection('products').doc(item.id).get()));
      const items = [];
      const lineItems = [];
      let allItemsSupportPickup = true;
      productSnapshots.forEach((snapshot, index) => {
        if (!snapshot.exists) throw new Error('En produkt finns inte längre.');
        const product = snapshot.data();
        const price = Number(product.price);
        if (!product.active || product.outOfStock || !Number.isInteger(price) || price < 5 || !product.name) {
          throw new Error(`Produkten "${product.name || 'okänd'}" kan inte köpas just nu.`);
        }
        if (product.pickupAvailable !== true && product.pickupAvailable !== undefined) allItemsSupportPickup = false;
        const requested = normalizedItems[index];
        const unitAmount = Math.round(memberPrice(price, discountRate) * 100);
        const discountedUnitPrice = unitAmount / 100;
        items.push({ productId: snapshot.id, name: String(product.name), quantity: requested.quantity, unitPrice: price, discountedUnitPrice });
        lineItems.push({
          quantity: requested.quantity,
          price_data: {
            currency: 'sek',
            unit_amount: unitAmount,
            product_data: {
              name: discountRate ? `${String(product.name)} (${Math.round(discountRate * 100)} % medlemsrabatt)` : String(product.name),
              ...(String(product.description || '').trim() ? { description: String(product.description).trim().slice(0, 500) } : {})
            }
          }
        });
      });
      const fulfillmentOptions = productCheckoutFulfillmentOptions(allItemsSupportPickup);

      const orderId = productOrderId();
      const subtotalAmount = items.reduce((sum, item) => sum + item.unitPrice * item.quantity * 100, 0);
      const totalAmount = items.reduce((sum, item) => sum + Math.round(item.discountedUnitPrice * 100) * item.quantity, 0);
      await database.collection('orders').doc(orderId).set({
        id: orderId,
        items,
        status: 'pending',
        customerUid: decoded?.uid || null,
        customerEmail: decoded?.email || '',
        fulfillment: 'not_selected',
        subtotal: subtotalAmount / 100,
        discountAmount: (subtotalAmount - totalAmount) / 100,
        discountRate,
        totalAmount: totalAmount / 100,
        currency: 'SEK',
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      const stripe = new Stripe(stripeSecretKey.value());
      const stripeCustomerId = decoded ? await getOrCreateBillingCustomer(database, stripe, decoded.uid) : null;
      const siteUrl = 'https://primabilvard.com';
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: lineItems,
        client_reference_id: orderId,
        metadata: { orderId },
        ...(stripeCustomerId ? { customer: stripeCustomerId, customer_update: { address: 'auto', name: 'auto' } } : {
          ...(decoded?.email ? { customer_email: decoded.email } : {}),
          customer_creation: 'always'
        }),
        billing_address_collection: 'required',
        phone_number_collection: { enabled: true },
        custom_fields: [{
          key: 'fulfillment',
          label: { type: 'custom', custom: 'Hur vill du få din beställning?' },
          type: 'dropdown',
          dropdown: { options: fulfillmentOptions }
        }],
        success_url: `${siteUrl}/product-success.html?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${siteUrl}/product-cancel.html`
      });
      await database.collection('orders').doc(orderId).update({ stripeCheckoutSessionId: session.id });
      response.status(200).json({ url: session.url });
    } catch (error) {
      console.error('Product checkout creation error:', error);
      response.status(400).json({ error: error.message || 'Kassan kunde inte startas.' });
    }
  }
);

exports.getCustomerPaymentHistory = onRequest(
  { region: 'europe-west1', secrets: [stripeSecretKey], invoker: 'public' },
  async (request, response) => {
    allowCors(response);
    if (request.method === 'OPTIONS') { response.status(204).send(''); return; }
    if (request.method !== 'GET') { response.status(405).json({ error: 'Method not allowed' }); return; }

    try {
      const authorization = String(request.headers.authorization || '').replace(/^Bearer /i, '').trim();
      if (!authorization) throw new Error('Logga in för att se betalningshistoriken.');
      const decoded = await admin.auth().verifyIdToken(authorization);
      const database = admin.firestore();
      const customerRef = database.collection('customers').doc(decoded.uid);
      const [customerSnapshot, paymentSnapshot, bookingsSnapshot, ordersByUid] = await Promise.all([
        customerRef.get(),
        customerRef.collection('paymentHistory').orderBy('createdAt', 'desc').limit(100).get(),
        database.collection('bookings').where('customerUid', '==', decoded.uid).get(),
        database.collection('orders').where('customerUid', '==', decoded.uid).get()
      ]);
      const customer = customerSnapshot.data() || {};
      const payments = new Map();
      paymentSnapshot.docs.forEach(doc => payments.set(doc.id, { id: doc.id, ...doc.data() }));

      bookingsSnapshot.docs.forEach(doc => {
        const booking = doc.data();
        if (String(booking.paymentStatus || '').toLowerCase() !== 'paid' || !Number(booking.amountPaid ?? booking.price)) return;
        const id = String(booking.stripeCheckoutSessionId || booking.stripePaymentIntentId || `booking-${doc.id}`);
        if (!payments.has(id)) payments.set(id, {
          id,
          type: 'booking',
          description: booking.serviceLabel || SERVICE_LABELS_MAP[booking.service] || 'Bokning',
          amount: Number(booking.amountPaid ?? booking.price),
          currency: 'SEK',
          status: 'paid',
          createdAt: booking.paidAt || booking.timestamp || null
        });
      });

      const orderDocs = [...ordersByUid.docs];
      if (decoded.email) {
        try {
          const legacyOrders = await database.collection('orders').where('customerEmail', '==', decoded.email).get();
          const ids = new Set(orderDocs.map(doc => doc.id));
          legacyOrders.docs.forEach(doc => { if (!ids.has(doc.id)) orderDocs.push(doc); });
        } catch (error) {
          console.warn('Legacy payment orders could not be loaded:', error);
        }
      }
      orderDocs.forEach(doc => {
        const order = doc.data();
        if (order.status !== 'paid' || Number(order.amountPaid ?? order.totalAmount ?? order.subtotal ?? 0) <= 0) return;
        const id = String(order.stripePaymentIntentId || order.stripeCheckoutSessionId || `order-${doc.id}`);
        if (!payments.has(id)) payments.set(id, {
          id,
          type: 'product',
          description: Array.isArray(order.items) ? order.items.map(item => `${item.quantity} × ${item.name}`).join(', ') : 'Produktköp',
          amount: Number(order.amountPaid ?? order.totalAmount ?? order.subtotal ?? 0),
          currency: order.currency || 'SEK',
          status: 'paid',
          createdAt: order.paidAt || order.createdAt || null
        });
      });

      const stripeCustomerId = customer.stripeCustomerId || customer.membership?.stripeCustomerId;
      if (stripeCustomerId) {
        try {
          const stripe = new Stripe(stripeSecretKey.value());
          const invoices = await stripe.invoices.list({ customer: stripeCustomerId, status: 'paid', limit: 100 });
          invoices.data.forEach(invoice => {
            if (invoice.amount_paid <= 0) return;
            payments.set(invoice.id, {
              id: invoice.id,
              type: 'membership',
              description: invoice.lines?.data?.map(line => line.description).filter(Boolean).join(', ') || 'Medlemskap',
              amount: invoice.amount_paid / 100,
              currency: String(invoice.currency || 'sek').toUpperCase(),
              status: 'paid',
              createdAt: invoice.status_transitions?.paid_at ? new Date(invoice.status_transitions.paid_at * 1000).toISOString() : new Date(invoice.created * 1000).toISOString(),
              receiptUrl: invoice.hosted_invoice_url || null,
              invoicePdf: invoice.invoice_pdf || null
            });
          });
        } catch (error) {
          console.error('Stripe invoices could not be loaded:', error);
        }
      }

      const history = [...payments.values()].sort((a, b) => {
        const timeA = a.createdAt?.toDate ? a.createdAt.toDate().getTime() : new Date(a.createdAt || 0).getTime();
        const timeB = b.createdAt?.toDate ? b.createdAt.toDate().getTime() : new Date(b.createdAt || 0).getTime();
        return timeB - timeA;
      }).slice(0, 100);
      response.status(200).json({ payments: history });
    } catch (error) {
      console.error('Payment history error:', error);
      response.status(400).json({ error: error.message || 'Betalningshistoriken kunde inte hämtas.' });
    }
  }
);

// Server-side source of truth for prices/durations, so a client can never dictate what it pays.
const SERVICE_CATALOG = {
  'stripe-test': { small: 1, medium: 1, large: 1 },
  basic: { small: 199, medium: 249, large: 279 },
  'interior-wash': { small: 249, medium: 279, large: 300 },
  premium: { small: 399, medium: 449, large: 479 },
  inout: { small: 1000, medium: 1300, large: 1500 },
  interior: { small: 1500, medium: 1700, large: 1900 },
  'rekond-kampanj': { small: 995, medium: 995, large: 995 },
  full: { small: 2000, medium: 2300, large: 2600 },
  ceramic: { small: 3499, medium: 3799, large: 3999 },
  'upholstery-2': { small: 399, medium: 399, large: 399 },
  'upholstery-5': { small: 699, medium: 699, large: 699 },
  'headlight-2': { small: 399, medium: 399, large: 399 },
  'headlight-4': { small: 499, medium: 499, large: 499 },
  'asphalt-removal': { small: 449, medium: 549, large: 629 },
  'tire-change': { small: 500, medium: 500, large: 500 },
  'tire-storage': { small: 750, medium: 750, large: 750 },
  'tire-repair': { small: 200, medium: 200, large: 200 },
  'basic-service': { small: 1800, medium: 1800, large: 1800 },
  'major-service': { small: 3500, medium: 3500, large: 3500 },
  'brake-service': { small: 1200, medium: 1200, large: 1200 },
  'pre-inspection': { small: 1000, medium: 1000, large: 1000 },
  'computer-diagnosis': { small: 600, medium: 600, large: 600 },
  'electrical-diagnosis': { small: 900, medium: 900, large: 900 },
  'engine-diagnosis': { small: 1200, medium: 1200, large: 1200 }
};

const SERVICE_LABELS_MAP = {
  'stripe-test': 'Testköp',
  basic: 'Utvändig Handtvätt',
  'interior-wash': 'Invändig Tvätt',
  premium: 'Komplett In- & Utvändig Tvätt',
  inout: 'In- & Utvändig Tvätt Med Säten',
  interior: 'Rekond',
  'rekond-kampanj': 'Rekond – kampanjpris',
  full: 'Hel Rekond',
  ceramic: 'Keramiskt Lackskydd',
  'upholstery-2': 'Endast Klädseltvätt (2 säten)',
  'upholstery-5': 'Endast Klädseltvätt (5 säten)',
  'headlight-2': 'Polering av Lyktor (2 st)',
  'headlight-4': 'Polering av Lyktor (4 st)',
  'asphalt-removal': 'Asfaltborttagning (inkl. utvändig tvätt)',
  'tire-change': 'Däckbyte',
  'tire-storage': 'Däckhotell',
  'tire-repair': 'Däckreparation',
  'basic-service': 'Basservice',
  'major-service': 'Storservice',
  'brake-service': 'Bromsservice',
  'pre-inspection': 'Förbered Besiktning',
  'computer-diagnosis': 'Datordiagnos',
  'electrical-diagnosis': 'Eldiagnos',
  'engine-diagnosis': 'Motordiagnos'
};

// Måste matcha EXTRAS_CATALOG i script.js (priser och namn).
const EXTRAS_CATALOG = {
  wax: { label: 'Vax', price: 100 },
  'quick-wax': { label: 'Snabbvax', price: 100 },
  'paint-polish': { label: 'Lackpolering', price: { small: 1200, medium: 1300, large: 1400 }, hideFor: ['full', 'ceramic'], sizedOnly: true },
  asphalt: { label: 'Asfaltborttagning', price: 299 },
  'lights-2': { label: 'Polering av lyktor (2 st)', price: 399 },
  'lights-4': { label: 'Polering av lyktor (4 st)', price: 499 },
  'window-repellent': { label: 'Vattenavvisande rutor', price: 149 },
  'engine-wash': { label: 'Motortvätt', price: 200 },
  'seats-2': { label: 'Klädseltvätt (2 säten)', price: 399 },
  'seats-5': { label: 'Klädseltvätt (5 säten)', price: 699 },
  'pet-hair': { label: 'Hundhårsborttagning', price: 99 },
  'odor-removal': { label: 'Luktsanering (offert)', price: 0 }
};

const CAR_SERVICE_IDS = new Set([
  'tire-change', 'tire-storage', 'tire-repair', 'basic-service', 'major-service',
  'brake-service', 'pre-inspection', 'computer-diagnosis', 'electrical-diagnosis', 'engine-diagnosis'
]);
const SIZE_BASED_WASH_SERVICES = new Set(['basic', 'interior-wash', 'premium', 'inout', 'interior', 'full', 'ceramic']);

function serviceSupportsSeatAddon(service) {
  return service === 'interior' || service === 'full' || service === 'ceramic';
}

function serviceSupportsAsphaltAddon(service) {
  return service === 'basic' || service === 'premium' || service === 'inout';
}

function getSeatAddonPrice(service, addonType) {
  if (!serviceSupportsSeatAddon(service)) return 0;
  if (service === 'ceramic' && addonType === '2') return 0;
  if (service === 'ceramic' && addonType === '5') return 399;
  const prices = { '2': 399, '3': 399, '5': 699 };
  return prices[addonType] || 0;
}

function getAsphaltAddonPrice(service, size, addonType) {
  if (!serviceSupportsAsphaltAddon(service) || addonType !== 'yes') return 0;
  const prices = { small: 299, medium: 299, large: 299 };
  return prices[size] || 0;
}

function computeBookingPrice(services, size, seatAddon, asphaltAddon, extras = []) {
  const chosenSize = size || 'small';
  const washService = services.find(id => !CAR_SERVICE_IDS.has(id));
  const base = services.reduce((sum, id) => {
    const prices = SERVICE_CATALOG[id];
    if (!prices) throw new Error(`Okänd tjänst: ${id}`);
    const price = prices[chosenSize] != null ? prices[chosenSize] : prices.small;
    return sum + price;
  }, 0);
  const seatPrice = washService ? getSeatAddonPrice(washService, seatAddon || 'none') : 0;
  const asphaltPrice = washService ? getAsphaltAddonPrice(washService, chosenSize, asphaltAddon || 'none') : 0;
  const extrasPrice = extras.reduce((sum, id) => {
    const extraPrice = EXTRAS_CATALOG[id].price;
    return sum + (typeof extraPrice === 'number' ? extraPrice : extraPrice[chosenSize] || extraPrice.small);
  }, 0);
      return base + seatPrice + asphaltPrice + extrasPrice;
}

function computeBookingPriceLines(services, size, seatAddon, asphaltAddon, extras = []) {
  return buildBookingPriceLines({
    services,
    size,
    seatAddon,
    asphaltAddon,
    extras,
    serviceCatalog: SERVICE_CATALOG,
    extrasCatalog: EXTRAS_CATALOG,
    serviceLabels: SERVICE_LABELS_MAP,
    carServiceIds: CAR_SERVICE_IDS,
    getSeatAddonPrice,
    getAsphaltAddonPrice
  });
}

exports.createMembershipBooking = onRequest(
  { region: 'europe-west1', secrets: [stripeSecretKey, resendApiKey], invoker: 'public' },
  async (request, response) => {
    allowCors(response);
    if (request.method === 'OPTIONS') { response.status(204).send(''); return; }
    if (request.method !== 'POST') { response.status(405).json({ error: 'Method not allowed' }); return; }

    let pendingRef;
    try {
      const authorization = String(request.headers.authorization || '').replace(/^Bearer /i, '').trim();
      if (!authorization) throw new Error('Logga in för att boka medlemskapstvätt.');
      const decoded = await admin.auth().verifyIdToken(authorization);
      const cancelBookingId = String(request.body?.cancelBookingId || '').trim();
      if (cancelBookingId) {
        const cancelRef = admin.firestore().collection('pendingBookings').doc(cancelBookingId);
        await admin.firestore().runTransaction(async transaction => {
          const snapshot = await transaction.get(cancelRef);
          if (!snapshot.exists) return;
          const pendingBooking = snapshot.data();
          if (pendingBooking.customerUid !== decoded.uid || pendingBooking.membershipRedemption !== true) {
            throw new Error('Bokningen kan inte avbokas från detta konto.');
          }
          transaction.delete(cancelRef);
        });
        response.status(200).json({ cancelled: true });
        return;
      }
      const input = request.body?.booking || {};
      const services = [...new Set((Array.isArray(input.services) && input.services.length ? input.services : [input.service]).map(String))];
      const size = ['small', 'medium', 'large'].includes(input.size) ? input.size : 'small';
      const seatAddon = String(input.seatAddon || 'none');
      const asphaltAddon = String(input.asphaltAddon || 'none');
      const extras = [...new Set(Array.isArray(input.extras) ? input.extras.map(String) : [])];
      const washService = services.find(id => !CAR_SERVICE_IDS.has(id));
      if (!services.length || !washService || services.some(id => !SERVICE_CATALOG[id] || id === 'stripe-test')) {
        throw new Error('Välj en giltig bilvårdstjänst för medlemsbokningen.');
      }
      if (extras.some(id => {
        const extra = EXTRAS_CATALOG[id];
        const membershipBenefitExtra = (['wax', 'quick-wax'].includes(id) && services.includes('interior')) ||
          (['seats-2', 'seats-5'].includes(id) && services.some(service => ['premium', 'inout', 'interior', 'full'].includes(service)));
        return !extra || (!membershipBenefitExtra && (extra.hideFor || []).some(service => services.includes(service))) ||
          (extra.sizedOnly && !services.some(service => SIZE_BASED_WASH_SERVICES.has(service)));
      })) throw new Error('Ett av tillvalen kan inte kombineras med vald tjänst.');
      const completeWash = services.some(id => ['premium', 'inout', 'interior', 'full'].includes(id));
      if (extras.some(id => ['wax', 'quick-wax'].includes(id)) && !completeWash) throw new Error('Vax och snabbförsegling kan endast väljas till en komplett tvätt.');
      if (extras.some(id => ['seats-2', 'seats-5'].includes(id)) && !completeWash) {
        throw new Error('Klädseltvätt kan endast väljas till en komplett behandling.');
      }
      if (extras.includes('seats-2') && extras.includes('seats-5')) throw new Error('Välj en klädseltvättsstorlek.');
      if (!input.name || !input.email || !input.phone || !input.registration || !input.date || !input.time) {
        throw new Error('Fyll i kontaktuppgifter, registreringsnummer, datum och tid.');
      }

      const price = computeBookingPrice(services, size, seatAddon, asphaltAddon, extras);
      const basePriceLines = computeBookingPriceLines(services, size, seatAddon, asphaltAddon, extras);
      if (basePriceLines.reduce((sum, line) => sum + line.amount, 0) !== price) throw new Error('Bokningsradernas priser kunde inte verifieras.');
      let credit = 0;
      let amountDue = price;
      let discountRate = 0;
      let discountAmount = 0;
      let creditBenefit = null;
      let pricing = { lines: basePriceLines, amountDue: price, discountAmount: 0, includedCount: 0, includedValue: 0 };
      const serviceLabel = [...services.map(id => SERVICE_LABELS_MAP[id] || id), ...extras.map(id => EXTRAS_CATALOG[id].label)].join(' + ');
      const bookingMonth = String(input.date).match(/^(\d{4})-(\d{2})/)?.slice(1).join('-') || (() => {
        const parsed = new Date(input.date);
        if (!Number.isFinite(parsed.getTime())) throw new Error('Ogiltigt bokningsdatum.');
        return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}`;
      })();
      const bookingId = admin.firestore().collection('bookings').doc().id;
      const booking = {
        ...input,
        id: bookingId,
        customerUid: decoded.uid,
        customerEmail: decoded.email || input.email,
        services,
        service: services[0],
        size,
        seatAddon,
        asphaltAddon,
        extras,
        serviceLabel,
        price,
        membershipRedemption: true,
        membershipRedemptionMonth: bookingMonth,
        membershipCredit: 0,
        membershipCreditType: null,
        membershipCreditLabel: null,
        membershipPlanId: null,
        amountPaid: amountDue,
        sortKey: Number(input.sortKey) || Date.now()
      };

      const database = admin.firestore();
      const customerRef = database.collection('customers').doc(decoded.uid);
      const bookingRef = database.collection('bookings').doc(bookingId);
      const availabilityRef = database.collection('availability').doc(bookingId);
      const emailOutboxRef = database.collection('bookingConfirmationEmails').doc(bookingId);
      pendingRef = database.collection('pendingBookings').doc(bookingId);
      let checkoutRequired = false;

      await database.runTransaction(async transaction => {
        const customerSnapshot = await transaction.get(customerRef);
        const membership = customerSnapshot.data()?.membership;
        if (!customerSnapshot.exists || !membershipIsActive(membership)) throw new Error('Ett aktivt medlemskap krävs.');
        assertRegisteredVehicle(customerSnapshot.data(), input.registration);
        const plan = MEMBERSHIP_CATALOG[membership.planId];
        const allowance = plan ? plan.completeWashes + plan.exteriorWashes : 0;
        if (!allowance) throw new Error('Medlemskapet saknar inkluderade tvättar.');

        const bookingQuery = database.collection('bookings').where('customerUid', '==', decoded.uid);
        const pendingQuery = database.collection('pendingBookings').where('customerUid', '==', decoded.uid);
        const [bookingSnapshot, pendingSnapshot] = await Promise.all([
          transaction.get(bookingQuery), transaction.get(pendingQuery)
        ]);
        const monthlyBenefitBookings = [
          ...bookingSnapshot.docs.map(doc => doc.data()),
          ...pendingSnapshot.docs.map(doc => doc.data())
        ];
        const priced = priceMemberBooking({
          membership,
          lines: basePriceLines,
          services,
          size,
          date: input.date,
          bookings: monthlyBenefitBookings,
          selectedExtras: extras,
          servicePrices: SERVICE_CATALOG,
          extrasCatalog: EXTRAS_CATALOG,
          carServiceIds: CAR_SERVICE_IDS
        });
        creditBenefit = priced.creditBenefit;
        if (creditBenefit.value <= 0) throw new Error('Ingen inkluderad tvätt av den valda typen finns kvar i den här medlemsperioden.');
        credit = creditBenefit.value;
        const includedExtras = priced.includedExtras;
        const includedExtrasCredit = includedExtras.waxCreditAmount + includedExtras.steamCreditAmount;
        discountRate = priced.discountRate;
        pricing = priced.pricing;
        amountDue = pricing.amountDue;
        discountAmount = pricing.discountAmount;
        booking.membershipPlanId = membership.planId;
        booking.membershipBenefitPeriodKey = includedExtras.periodKey;
        booking.membershipBenefitPeriodStartAt = membership.startedAt || null;
        booking.membershipBenefitStatus = includedExtras.waxCreditCount || includedExtras.quickSealCreditCount || includedExtras.steamCreditCount ? 'reserved' : null;
        booking.membershipWashPeriodKey = includedExtras.periodKey;
        booking.membershipWashStatus = 'reserved';
        booking.membershipCredit = credit;
        booking.membershipIncludedExtrasCredit = includedExtrasCredit;
        booking.membershipPricingLines = pricing.lines;
        booking.membershipPaidLines = pricing.lines.filter(line => line.amountDue > 0);
        booking.membershipIncludedLineCount = pricing.includedCount;
        booking.membershipIncludedValue = pricing.includedValue;
        booking.membershipPaidLines = pricing.lines.filter(line => line.amountDue > 0);
        booking.membershipDiscountAmount = pricing.discountAmount;
        booking.membershipPromotionDiscountAmount = pricing.lines.reduce((sum, line) => sum + (line.promotionRate ? line.discountAmount : 0), 0);
        booking.membershipWaxCreditCount = includedExtras.waxCreditCount;
        booking.membershipQuickSealCreditCount = includedExtras.quickSealCreditCount;
        booking.membershipSteamCreditCount = includedExtras.steamCreditCount;
        booking.membershipCreditType = creditBenefit.type;
        booking.membershipCreditLabel = creditBenefit.label;
        booking.membershipDiscountRate = discountRate;
        booking.amountPaid = amountDue;
        transaction.set(customerRef, {
          name: String(input.name).trim(),
          email: String(decoded.email || input.email).trim(),
          phone: String(input.phone).trim(),
          registration: String(input.registration).trim(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        if (amountDue > 0) {
          booking.paymentStatus = 'Pending';
          booking.amountPaid = amountDue;
          booking.membershipReservationExpiresAt = admin.firestore.Timestamp.fromMillis(Date.now() + 30 * 60 * 1000);
          checkoutRequired = true;
          transaction.set(pendingRef, booking);
        } else {
          booking.paymentStatus = 'Member';
          transaction.set(bookingRef, booking);
          transaction.set(availabilityRef, availabilityFromBooking(booking));
          transaction.set(emailOutboxRef, {
            bookingId,
            recipient: booking.email,
            booking: { ...booking },
            status: 'pending',
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          });
        }
      });

      if (!checkoutRequired) {
        try {
          await sendBookingConfirmationEmail({ bookingId, recipient: booking.email, booking, status: 'pending' });
          await emailOutboxRef.update({ status: 'sent', sentAt: admin.firestore.FieldValue.serverTimestamp() });
        } catch (error) {
          console.error('Membership booking confirmation email failed:', error);
        }
        await sendOwnerBookingNotification(bookingId, booking);
        response.status(200).json({ confirmed: true, bookingId, lines: pricing.lines, includedCount: pricing.includedCount, amountDue: 0 });
        return;
      }

      const stripe = new Stripe(stripeSecretKey.value());
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
          line_items: stripeLineItemsFromBookingLines(booking.membershipPaidLines),
        client_reference_id: bookingId,
        customer_email: decoded.email || input.email,
        metadata: { membershipBooking: 'true', membershipPlanId: booking.membershipPlanId },
        expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
        success_url: 'https://primabilvard.com/success.html?session_id={CHECKOUT_SESSION_ID}',
        cancel_url: `https://primabilvard.com/account.html?cancelMembershipBooking=${encodeURIComponent(bookingId)}`
      });
      await pendingRef.set({ stripeCheckoutSessionId: session.id }, { merge: true });
      response.status(200).json({ url: session.url, bookingId, lines: pricing.lines, includedCount: pricing.includedCount, amountDue });
    } catch (error) {
      if (pendingRef) {
        try { await pendingRef.delete(); } catch (cleanupError) { console.error('Membership booking cleanup failed:', cleanupError); }
      }
      console.error('Membership booking error:', error);
      response.status(400).json({ error: error.message || 'Medlemsbokningen kunde inte skapas.' });
    }
  }
);

// Combo bookings (wash + car service) have no pre-made Stripe Payment Link, since every
// combination would need its own static link. Instead we create a Checkout Session on
// demand here, recomputing the price server-side so the client can never alter what it pays.
exports.createBookingCheckout = onRequest(
  { region: 'europe-west1', secrets: [stripeSecretKey, resendApiKey], invoker: 'public' },
  async (request, response) => {
    allowCors(response);
    if (request.method === 'OPTIONS') {
      response.status(204).send('');
      return;
    }
    if (request.method !== 'POST') {
      response.status(405).json({ error: 'Method not allowed' });
      return;
    }

    try {
      const bookingId = String(request.body?.bookingId || '').trim();
      if (!bookingId) throw new Error('Bokning saknas.');

      const database = admin.firestore();
      const pendingRef = database.collection('pendingBookings').doc(bookingId);
      const snapshot = await pendingRef.get();
      if (!snapshot.exists) throw new Error('Bokningen kunde inte hittas.');

      const booking = snapshot.data();
      const authorization = String(request.headers.authorization || '').replace(/^Bearer /i, '').trim();
      const decoded = authorization ? await admin.auth().verifyIdToken(authorization) : null;
      if (booking.customerUid && (!decoded || decoded.uid !== booking.customerUid)) {
        throw new Error('Logga in med kontot som äger bokningen.');
      }
      const services = Array.isArray(booking.services) && booking.services.length
        ? booking.services
        : [booking.service];
      if (!services.length || services.some(id => !SERVICE_CATALOG[id])) {
        throw new Error('Ogiltig tjänst i bokningen.');
      }

      const size = booking.size || 'small';
      const seatAddon = booking.seatAddon || 'none';
      const asphaltAddon = booking.asphaltAddon || 'none';
      const extras = [...new Set(Array.isArray(booking.extras) ? booking.extras.map(String) : [])];
      const completeWash = services.some(id => ['premium', 'inout', 'interior', 'full'].includes(id));
      if (extras.some(id => {
        const extra = EXTRAS_CATALOG[id];
        const perkExtra = ['wax', 'quick-wax', 'seats-2', 'seats-5'].includes(id) && completeWash;
        return !extra || (!perkExtra && (extra.hideFor || []).some(service => services.includes(service))) ||
          (extra.sizedOnly && !services.some(service => SIZE_BASED_WASH_SERVICES.has(service)));
      })) {
        throw new Error('Ogiltigt eller redan inkluderat tillval i bokningen.');
      }
      if (extras.some(id => ['wax', 'quick-wax', 'seats-2', 'seats-5'].includes(id)) && !completeWash) {
        throw new Error('Vax och klädseltvätt kan endast väljas till en komplett tvätt.');
      }
      if (extras.includes('seats-2') && extras.includes('seats-5')) throw new Error('Välj en klädseltvättsstorlek.');
      const price = computeBookingPrice(services, size, seatAddon, asphaltAddon, extras);
      if (!Number.isInteger(price) || price < 1) throw new Error('Ogiltigt pris för denna bokning.');
      const campaignBooking = services.includes(CAMPAIGN_SERVICE_ID);
      if (campaignBooking) {
        if (services.length !== 1 || extras.length) throw new Error('Kampanjpriset kan inte kombineras med andra tjänster eller tillval.');
        await reserveCampaignSlot({ database, bookingId, now: Date.now() });
      }
      const basePriceLines = computeBookingPriceLines(services, size, seatAddon, asphaltAddon, extras);
      if (basePriceLines.reduce((sum, line) => sum + line.amount, 0) !== price) throw new Error('Bokningsradernas priser kunde inte verifieras.');
      const customerRef = decoded ? database.collection('customers').doc(decoded.uid) : null;
      const bookingRef = database.collection('bookings').doc(bookingId);
      const availabilityRef = database.collection('availability').doc(bookingId);
      const outboxRef = database.collection('bookingConfirmationEmails').doc(bookingId);
      const bookingDate = String(booking.date || '');
      const label = [...services.map(id => SERVICE_LABELS_MAP[id] || id), ...extras.map(id => EXTRAS_CATALOG[id].label)].join(' + ');
      let membership;
      let discountRate = 0;
      let includedExtras = { waxCreditAmount: 0, waxCreditCount: 0, quickSealCreditCount: 0, steamCreditAmount: 0, steamCreditCount: 0, periodKey: null };
      let includedExtrasCredit = 0;
      let creditBenefit = { type: null, label: null, value: 0 };
      let pricing = { lines: basePriceLines, amountDue: price, discountAmount: 0, includedCount: 0, includedValue: 0 };
      let amountDue = price;
      let discountAmount = 0;
      let totalAmount = 0;
      let confirmedBooking = null;
      await database.runTransaction(async transaction => {
        const reads = decoded
          ? await Promise.all([
            transaction.get(pendingRef),
            transaction.get(customerRef),
            transaction.get(database.collection('bookings').where('customerUid', '==', decoded.uid)),
            transaction.get(database.collection('pendingBookings').where('customerUid', '==', decoded.uid))
          ])
          : [await transaction.get(pendingRef), null, { docs: [] }, { docs: [] }];
        const [currentPending, customerSnapshot, bookingsSnapshot, pendingSnapshot] = reads;
        if (!currentPending.exists) throw new Error('Bokningsreservationen gick ut. Börja om bokningen.');
        const storedMembership = customerSnapshot?.data()?.membership;
        membership = membershipIsActive(storedMembership) ? storedMembership : null;
        if (membership) assertRegisteredVehicle(customerSnapshot.data(), currentPending.data()?.registration);
        const availableBookings = [
          ...bookingsSnapshot.docs.map(doc => doc.data()),
          ...pendingSnapshot.docs.map(doc => doc.data()).filter(data => {
            if (String(data.id || '') === bookingId) return false;
            const expiresAt = data.membershipReservationExpiresAt?.toMillis?.() || 0;
            return !expiresAt || expiresAt > Date.now();
          })
        ];
        const priced = priceMemberBooking({
          membership,
          lines: basePriceLines,
          services,
          size,
          date: bookingDate,
          bookings: availableBookings,
          selectedExtras: extras,
          servicePrices: SERVICE_CATALOG,
          extrasCatalog: EXTRAS_CATALOG,
          carServiceIds: CAR_SERVICE_IDS
        });
        discountRate = priced.discountRate;
        creditBenefit = priced.creditBenefit;
        includedExtras = priced.includedExtras;
        includedExtrasCredit = includedExtras.waxCreditAmount + includedExtras.steamCreditAmount;
        pricing = priced.pricing;
        amountDue = pricing.amountDue;
        discountAmount = pricing.discountAmount;
        totalAmount = Math.round(amountDue * 100);
        const benefitStatus = includedExtras.waxCreditCount || includedExtras.quickSealCreditCount || includedExtras.steamCreditCount ? 'reserved' : null;
        const pricedBooking = {
          price,
          amountPaid: totalAmount / 100,
          membershipDiscountRate: discountRate,
          membershipDiscountAmount: discountAmount,
          membershipPromotionDiscountAmount: pricing.lines.reduce((sum, line) => sum + (line.promotionRate ? line.discountAmount : 0), 0),
          membershipPricingLines: pricing.lines,
          membershipPaidLines: pricing.lines.filter(line => line.amountDue > 0),
          membershipIncludedLineCount: pricing.includedCount,
          membershipIncludedValue: pricing.includedValue,
          membershipPlanId: membership?.status === 'active' ? membership.planId : null,
          membershipBenefitPeriodKey: includedExtras.periodKey,
          membershipBenefitPeriodStartAt: membership?.startedAt || null,
          membershipBenefitStatus: benefitStatus,
          membershipWaxCreditCount: includedExtras.waxCreditCount,
          membershipQuickSealCreditCount: includedExtras.quickSealCreditCount,
          membershipSteamCreditCount: includedExtras.steamCreditCount,
          membershipIncludedExtrasCredit: includedExtrasCredit,
          membershipReservationExpiresAt: amountDue > 0 ? admin.firestore.Timestamp.fromMillis(Date.now() + 30 * 60 * 1000) : null,
          membershipCredit: creditBenefit.value,
          membershipCreditType: creditBenefit.type,
          membershipCreditLabel: creditBenefit.label,
          membershipRedemption: creditBenefit.value > 0,
          membershipRedemptionMonth: bookingDate.slice(0, 7),
          membershipWashPeriodKey: creditBenefit.value > 0 ? includedExtras.periodKey : null,
          membershipWashStatus: creditBenefit.value > 0 ? 'reserved' : null,
          membershipBenefitStatus: benefitStatus,
          serviceLabel: label
        };
        if (amountDue > 0) {
          transaction.set(pendingRef, { ...currentPending.data(), ...pricedBooking }, { merge: true });
        } else {
          confirmedBooking = {
            ...currentPending.data(),
            ...pricedBooking,
            paymentStatus: membership?.status === 'active' && pricing.includedCount > 0 ? 'Member' : 'Pending'
          };
          transaction.set(bookingRef, confirmedBooking);
          transaction.set(availabilityRef, availabilityFromBooking(confirmedBooking));
          transaction.delete(pendingRef);
          transaction.set(outboxRef, {
            bookingId,
            recipient: confirmedBooking.email,
            booking: { ...confirmedBooking },
            status: 'pending',
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          });
        }
      });

      if (amountDue <= 0) {
        try {
          await sendBookingConfirmationEmail({ bookingId, recipient: confirmedBooking.email, booking: confirmedBooking, status: 'pending' });
          await outboxRef.update({ status: 'sent', sentAt: admin.firestore.FieldValue.serverTimestamp() });
        } catch (error) {
          console.error('Zero-charge booking confirmation email failed:', error);
        }
        await sendOwnerBookingNotification(bookingId, confirmedBooking);
        response.status(200).json({ confirmed: true, bookingId, amountDue: 0, lines: pricing.lines, includedCount: pricing.includedCount });
        return;
      }

      const stripe = new Stripe(stripeSecretKey.value());
      const stripeCustomerId = decoded ? await getOrCreateBillingCustomer(database, stripe, decoded.uid) : null;
      const siteUrl = 'https://primabilvard.com';
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: stripeLineItemsFromBookingLines(pricing.lines),
        client_reference_id: bookingId,
        ...(stripeCustomerId ? { customer: stripeCustomerId, customer_update: { address: 'auto', name: 'auto' } } : {
          ...(decoded?.email || booking.email ? { customer_email: decoded?.email || booking.email } : {}),
          customer_creation: 'always'
        }),
        metadata: { ...(decoded ? { customerUid: decoded.uid } : {}), discountRate: String(discountRate), ...(campaignBooking ? { holdBooking: 'true' } : {}) },
        ...(campaignBooking ? { expires_at: Math.floor((Date.now() + CAMPAIGN_SESSION_MS) / 1000) } : {}),
        success_url: `${siteUrl}/success.html?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${siteUrl}/cancel.html`
      });

      await pendingRef.set({ stripeCheckoutSessionId: session.id }, { merge: true });

      response.status(200).json({ url: session.url, originalPrice: price, discountRate, amountDue: totalAmount / 100, lines: pricing.lines, includedCount: pricing.includedCount });
    } catch (error) {
      console.error('Booking checkout creation error:', error);
      response.status(400).json({ error: error.message || 'Betalningen kunde inte startas.' });
    }
  }
);

function availabilityFromBooking(booking) {
  const data = {
    service: booking.service,
    seatAddon: booking.seatAddon || 'none',
    asphaltAddon: booking.asphaltAddon || 'none',
    date: booking.date,
    time: booking.time,
    sortKey: booking.sortKey,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  };
  if (Number.isFinite(booking.duration) && booking.duration > 0) data.duration = booking.duration;
  if (Array.isArray(booking.services) && booking.services.length) data.services = booking.services;
  return data;
}

const CAMPAIGN_SERVICE_ID = 'rekond-kampanj';
const CAMPAIGN_DURATION_MINUTES = 180;
const CAMPAIGN_HOLD_MS = 33 * 60 * 1000;
const CAMPAIGN_SESSION_MS = 31 * 60 * 1000;
const MAX_CONCURRENT_BOOKINGS = 2;
const SLOT_STEP_MINUTES = 30;
const SIZE_LABELS_SV = { small: 'Liten', medium: 'Mellan', large: 'Stor' };

function stockholmNow(now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Stockholm', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(now)).map(part => [part.type, part.value]));
  return { dateId: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

function bookingOpeningHours(dateId) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateId);
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (date.getUTCMonth() !== Number(match[2]) - 1) return null;
  const day = date.getUTCDay();
  if (day === 0) return null;
  return day === 6 ? { start: 10 * 60, end: 16 * 60 } : { start: 8 * 60, end: 18 * 60 };
}

const timeToMinutes = time => { const [hour, minute] = String(time).split(':').map(Number); return hour * 60 + (minute || 0); };

// Holds the chosen time while the customer pays. The hold expires on its own, so an abandoned checkout never blocks the time.
async function reserveCampaignSlot({ database, bookingId, now }) {
  const pendingRef = database.collection('pendingBookings').doc(bookingId);
  await database.runTransaction(async transaction => {
    const pendingSnapshot = await transaction.get(pendingRef);
    if (!pendingSnapshot.exists) throw new Error('Bokningsreservationen gick ut. Börja om bokningen.');
    const booking = pendingSnapshot.data();
    const dateId = String(booking.date || '');
    const time = String(booking.time || '');
    const hours = bookingOpeningHours(dateId);
    if (!hours || !/^\d{2}:\d{2}$/.test(time)) throw new Error('Ogiltigt datum eller tid.');
    const start = timeToMinutes(time);
    const end = start + CAMPAIGN_DURATION_MINUTES;
    if (start % SLOT_STEP_MINUTES !== 0 || start < hours.start || end > hours.end) throw new Error('Den valda tiden ligger utanför våra öppettider.');
    const current = stockholmNow(now);
    if (dateId < current.dateId || (dateId === current.dateId && start <= current.minutes)) throw new Error('Den valda tiden har redan passerat.');

    const [blockedDate, blockedTime, availability, pendingOnDate] = await Promise.all([
      transaction.get(database.collection('blockedDates').doc(dateId)),
      transaction.get(database.collection('blockedTimes').doc(`${dateId}_${time.replace(':', '-')}`)),
      transaction.get(database.collection('availability').where('date', '==', dateId)),
      transaction.get(database.collection('pendingBookings').where('date', '==', dateId))
    ]);
    const busyMessage = 'Tiden är inte längre ledig. Välj en annan tid.';
    if (blockedDate.exists || blockedTime.exists) throw new Error(busyMessage);
    const holds = pendingOnDate.docs.filter(doc => doc.id !== bookingId && (doc.data().holdExpiresAt?.toMillis?.() || 0) > now);
    const existing = [...availability.docs, ...holds].map(doc => {
      const item = doc.data();
      return { start: timeToMinutes(item.time), end: timeToMinutes(item.time) + customerBookingDuration(item) };
    });
    for (let minute = start; minute < end; minute += 1) {
      if (existing.filter(item => minute >= item.start && minute < item.end).length >= MAX_CONCURRENT_BOOKINGS) throw new Error(busyMessage);
    }
    transaction.set(pendingRef, {
      duration: CAMPAIGN_DURATION_MINUTES,
      carModel: String(booking.carModel || '').slice(0, 60),
      comment: String(booking.comment || '').slice(0, 500),
      holdExpiresAt: admin.firestore.Timestamp.fromMillis(now + CAMPAIGN_HOLD_MS)
    }, { merge: true });
  });
}

// Never throws: a failed owner email must not fail a paid booking.
async function sendOwnerBookingNotification(bookingId, booking) {
  try {
    const apiKey = resendApiKey.value();
    if (!apiKey) return;
    const size = SIZE_LABELS_SV[booking.size] || booking.size || '-';
    const paid = Number(booking.amountPaid || 0) > 0 ? `Betald – ${formatKr(booking.amountPaid)}` : (booking.paymentStatus === 'Member' ? 'Medlemsbokning – 0 kr' : String(booking.paymentStatus || '-'));
    const rows = [
      ['Bokningsnummer', bookingId],
      ['Kund', booking.customerUid ? 'Kontobokning' : 'Gästbokning'],
      ['Namn', booking.name || '-'],
      ['Telefon', booking.phone || '-'],
      ['E-post', booking.email || '-'],
      ['Registreringsnummer', booking.registration || '-'],
      ['Bilmodell', booking.carModel || '-'],
      ['Tjänst', getBookingServiceLabel(booking)],
      ['Storlek', size],
      ['Datum', booking.date || '-'],
      ['Tid', booking.time || '-'],
      ['Kommentar', booking.comment || '-'],
      ['Betalning', paid]
    ];
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `owner-booking-${bookingId}` },
      body: JSON.stringify({
        from: 'Prima Bilvård <foretag@primabilvard.com>',
        to: [ownerNotificationEmail.value()],
        subject: `Ny bokning ${booking.date || ''} ${booking.time || ''} – ${booking.name || 'kund'}`,
        text: `En ny bokning har kommit in.\n\n${rows.map(([label, value]) => `${label}: ${value}`).join('\n')}\n\nSe alla bokningar i admin: https://primabilvard.com/owner.html`
      })
    });
    if (!response.ok) console.error(`Owner booking notification failed (${response.status}):`, await response.text());
  } catch (error) {
    console.error('Owner booking notification failed:', error);
  }
}

exports.stripeWebhook = onRequest(
  { region: 'europe-west1', secrets: [stripeSecretKey, stripeWebhookSecret, resendApiKey], invoker: 'public' },
  async (request, response) => {
    if (request.method !== 'POST') {
      response.status(405).send('Method not allowed');
      return;
    }

    const signature = request.headers['stripe-signature'];
    let event;
    try {
      const stripe = new Stripe(stripeSecretKey.value());
      event = stripe.webhooks.constructEvent(
        request.rawBody,
        signature,
        stripeWebhookSecret.value()
      );
    } catch (error) {
      console.error('Invalid Stripe webhook signature:', error.message);
      response.status(400).send('Invalid webhook signature');
      return;
    }

    if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      const subscription = event.data.object;
      const uid = String(subscription.metadata?.firebaseUid || '');
      const planId = String(subscription.metadata?.planId || '');
      const period = String(subscription.metadata?.period || 'monthly');
      const paymentOption = String(subscription.metadata?.paymentOption || 'monthly');
      if (uid) {
        const customerRef = admin.firestore().collection('customers').doc(uid);
        const customerSnapshot = await customerRef.get();
        const currentMembership = customerSnapshot.data()?.membership;
        if (subscription.metadata?.membershipAttemptId &&
            (currentMembership?.stripeSubscriptionId !== subscription.id ||
             (paymentOption === 'installments' && !currentMembership.stripeSubscriptionScheduleId))) {
          response.status(200).send('Membership checkout activation is pending');
          return;
        }
        if (currentMembership?.stripeSubscriptionId && currentMembership.stripeSubscriptionId !== subscription.id) {
          response.status(200).send('Stale subscription event ignored');
          return;
        }
        const active = event.type !== 'customer.subscription.deleted' && ['active', 'trialing'].includes(subscription.status);
        await customerRef.set({
          membership: {
            ...(MEMBERSHIP_CATALOG[planId] ? { planId, planName: MEMBERSHIP_CATALOG[planId].name } : {}),
            status: active ? 'active' : 'inactive',
            period,
            paymentOption,
            subscriptionTerminated: event.type === 'customer.subscription.deleted' || ['canceled', 'incomplete_expired'].includes(subscription.status),
            stripeCustomerId: subscription.customer || null,
            stripeSubscriptionId: subscription.id,
            cancelAtPeriodEnd: subscription.cancel_at_period_end === true,
            currentPeriodEnd: paymentOption === 'installments' && currentMembership?.stripeSubscriptionScheduleId
              ? currentMembership.currentPeriodEnd
              : subscription.current_period_end
              ? admin.firestore.Timestamp.fromMillis(subscription.current_period_end * 1000)
              : null,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            ...(active ? {} : { endedAt: admin.firestore.FieldValue.serverTimestamp() })
          }
        }, { merge: true });
      }
      response.status(200).send('Subscription synchronized');
      return;
    }

    if (event.type === 'invoice.paid') {
      const invoice = event.data.object;
      try {
        const stripe = new Stripe(stripeSecretKey.value());
        const subscriptionValue = invoice.subscription || invoice.parent?.subscription_details?.subscription;
        const subscriptionId = typeof subscriptionValue === 'string' ? subscriptionValue : subscriptionValue?.id;
        if (subscriptionId && invoice.amount_paid > 0) {
          const subscription = await stripe.subscriptions.retrieve(subscriptionId);
          const uid = String(subscription.metadata?.firebaseUid || '');
          if (uid) {
            await recordCustomerPayment(uid, invoice.id, {
              type: 'membership',
              description: invoice.lines?.data?.map(line => line.description).filter(Boolean).join(', ') || 'Medlemskap',
              amount: invoice.amount_paid / 100,
              currency: String(invoice.currency || 'sek').toUpperCase(),
              status: 'paid',
              createdAt: new Date((invoice.status_transitions?.paid_at || invoice.created) * 1000).toISOString(),
              receiptUrl: invoice.hosted_invoice_url || null,
              invoicePdf: invoice.invoice_pdf || null
            });
          }
        }
      } catch (error) {
        console.error('Membership invoice history could not be recorded:', error);
      }
      response.status(200).send('Membership invoice recorded');
      return;
    }

    if (event.type === 'checkout.session.expired') {
      const session = event.data.object;
      if (session.metadata?.membershipAttemptId) {
        await expireMembershipCheckout({ database: admin.firestore(), session });
      }
      if (session.metadata?.membershipBooking === 'true' && session.client_reference_id) {
        const pendingRef = admin.firestore().collection('pendingBookings').doc(String(session.client_reference_id));
        const pendingSnapshot = await pendingRef.get();
        if (pendingSnapshot.exists && pendingSnapshot.data().stripeCheckoutSessionId === session.id) {
          await pendingRef.delete();
        }
      }
      if (session.metadata?.holdBooking === 'true' && session.client_reference_id) {
        // Unpaid campaign booking: release the held time.
        const heldRef = admin.firestore().collection('pendingBookings').doc(String(session.client_reference_id));
        const heldSnapshot = await heldRef.get();
        if (heldSnapshot.exists && heldSnapshot.data().stripeCheckoutSessionId === session.id) await heldRef.delete();
      }
      response.status(200).send('Expired checkout handled');
      return;
    }

    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const bookingId = session.client_reference_id;

      if (session.metadata?.membershipAttemptId && session.metadata?.firebaseUid) {
        const database = admin.firestore();
        const uid = String(session.metadata.firebaseUid);
        const stateSnapshot = await database.collection('membershipCheckoutState').doc(uid).get();
        const reservation = stateSnapshot.data();
        if (!reservation || reservation.attemptId !== session.metadata.membershipAttemptId ||
            !['creating', 'pending', 'active'].includes(reservation.status)) {
          response.status(200).send('Stale membership checkout ignored');
          return;
        }
        if (session.payment_status !== 'paid') {
          response.status(200).send('Membership payment is not complete');
          return;
        }

        const stripe = new Stripe(stripeSecretKey.value());
        const subscription = session.subscription ? await stripe.subscriptions.retrieve(String(session.subscription)) : null;
        const schedule = reservation.paymentOption === 'installments'
          ? await createFixedTermScheduleFromSubscription({ stripe, uid, reservation, subscription })
          : null;
        const activated = await activateMembershipCheckout({
          database,
          session,
          subscription,
          schedule,
          eventCreated: event.created,
          timestamp: value => admin.firestore.Timestamp.fromMillis(value),
          serverTimestamp: () => admin.firestore.FieldValue.serverTimestamp()
        });
        if (activated && reservation.period !== 'monthly' && reservation.paymentOption === 'upfront') {
          await recordCustomerPayment(uid, session.payment_intent || session.id, {
            type: 'membership',
            description: `${MEMBERSHIP_CATALOG[reservation.planId].name} – ${reservation.period} månader`,
            amount: Number(session.amount_total) / 100,
            currency: String(session.currency || 'sek').toUpperCase(),
            status: 'paid',
            createdAt: new Date(Number(session.created || event.created) * 1000).toISOString()
          });
        }
        response.status(200).send(activated ? 'Membership received' : 'Stale membership checkout ignored');
        return;
      }

      if (session.metadata?.planId && session.metadata?.firebaseUid) {
        const database = admin.firestore();
        const uid = String(session.metadata.firebaseUid);
        const planId = String(session.metadata.planId);
        const period = String(session.metadata.period || 'monthly');
        const plan = MEMBERSHIP_CATALOG[planId];
        if (!plan) throw new Error('Ogiltigt medlemskap i Stripe-webhook.');

        if (session.mode === 'subscription' && session.payment_status !== 'paid') {
          response.status(200).send('Subscription payment is not complete');
          return;
        }

        const stripe = new Stripe(stripeSecretKey.value());
        const subscription = session.subscription ? await stripe.subscriptions.retrieve(String(session.subscription)) : null;

        await database.collection('customers').doc(uid).set({
          stripeCustomerId: session.customer || null,
          membership: {
            planId,
            planName: plan.name,
            period,
            status: 'active',
            cancelAtPeriodEnd: false,
            currentPeriodEnd: subscription?.current_period_end
              ? admin.firestore.Timestamp.fromMillis(subscription.current_period_end * 1000)
              : null,
            startedAt: admin.firestore.FieldValue.serverTimestamp(),
            stripeCustomerId: session.customer || null,
            stripeSubscriptionId: session.subscription || null,
            stripeCheckoutSessionId: session.id
          },
          membershipCheckout: { planId, period, status: 'active', stripeSessionId: session.id, updatedAt: admin.firestore.FieldValue.serverTimestamp() }
        }, { merge: true });
        if (period !== 'monthly' && session.payment_status === 'paid' && Number(session.amount_total || 0) > 0) {
          await recordCustomerPayment(uid, session.payment_intent || session.id, {
            type: 'membership',
            description: `${plan.name} – ${period} månader`,
            amount: Number(session.amount_total) / 100,
            currency: String(session.currency || 'sek').toUpperCase(),
            status: 'paid',
            createdAt: new Date(Number(session.created || Math.floor(Date.now() / 1000)) * 1000).toISOString()
          });
        }
        response.status(200).send('Membership received');
        return;
      }

      if (session.metadata?.orderId) {
        if (session.payment_status !== 'paid') {
          response.status(200).send('Product payment is not complete');
          return;
        }
        const orderId = String(session.metadata.orderId);
        const database = admin.firestore();
        const orderRef = database.collection('orders').doc(orderId);
        const orderSnapshot = await orderRef.get();
        if (orderSnapshot.exists && orderSnapshot.data().status !== 'paid') {
          const fulfillmentField = (session.custom_fields || []).find(field => field.key === 'fulfillment');
          await orderRef.update({
            status: 'paid',
            customerEmail: session.customer_details?.email || '',
            customerName: session.customer_details?.name || '',
            customerPhone: session.customer_details?.phone || '',
            billingAddress: session.customer_details?.address || null,
            shippingAddress: session.shipping_details?.address || null,
            fulfillment: fulfillmentField?.dropdown?.value || 'not_selected',
            stripePaymentIntentId: session.payment_intent || null,
            amountPaid: Number(session.amount_total || 0) / 100,
            discountAmount: Number(orderSnapshot.data().subtotal || 0) - Number(session.amount_total || 0) / 100,
            paidAt: admin.firestore.FieldValue.serverTimestamp()
          });
          const order = orderSnapshot.data();
          if (order.customerUid) {
            await database.collection('customers').doc(order.customerUid).set({
              stripeCustomerId: session.customer || null,
              updatedAt: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
            await recordCustomerPayment(order.customerUid, session.payment_intent || session.id, {
              type: 'product',
              description: Array.isArray(order.items) ? order.items.map(item => `${item.quantity} × ${item.name}`).join(', ') : 'Produktköp',
              amount: Number(session.amount_total || 0) / 100,
              currency: String(session.currency || 'sek').toUpperCase(),
              status: 'paid',
              createdAt: new Date(Number(session.created || Math.floor(Date.now() / 1000)) * 1000).toISOString()
            });
          }
          await sendProductOrderNotification({ orderId, ...orderSnapshot.data(), customerEmail: session.customer_details?.email || '' });
        }
        response.status(200).send('Received');
        return;
      }

      if (!bookingId || session.payment_status !== 'paid') {
        response.status(200).send('No paid booking to process');
        return;
      }

      const database = admin.firestore();
      const pendingRef = database.collection('pendingBookings').doc(String(bookingId));
      const bookingRef = database.collection('bookings').doc(String(bookingId));
      const availabilityRef = database.collection('availability').doc(String(bookingId));
      const emailOutboxRef = database.collection('bookingConfirmationEmails').doc(String(bookingId));

      const emailOutbox = await database.runTransaction(async (transaction) => {
        const pendingSnapshot = await transaction.get(pendingRef);
        const outboxSnapshot = await transaction.get(emailOutboxRef);
        if (!pendingSnapshot.exists) {
          const outbox = outboxSnapshot.exists ? outboxSnapshot.data() : null;
          return outbox?.status === 'pending' ? outbox : null;
        }

        const { holdExpiresAt: _released, ...pendingData } = pendingSnapshot.data();
        const booking = {
          ...pendingData,
          email: session.customer_details?.email || pendingData.email || '',
          paymentStatus: 'Paid',
          stripeCheckoutSessionId: session.id,
          stripePaymentIntentId: session.payment_intent || null,
          amountPaid: Number(session.amount_total || 0) / 100,
          paidAt: admin.firestore.FieldValue.serverTimestamp()
        };
        transaction.set(bookingRef, booking);
        transaction.set(availabilityRef, availabilityFromBooking(booking));
        transaction.delete(pendingRef);
        if (!outboxSnapshot.exists) {
          const emailBooking = { ...booking };
          delete emailBooking.paidAt;
          transaction.set(emailOutboxRef, {
            bookingId: String(bookingId),
            recipient: booking.email,
            booking: emailBooking,
            status: 'pending',
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          });
        }
        const outbox = outboxSnapshot.exists
          ? outboxSnapshot.data()
          : { bookingId: String(bookingId), recipient: booking.email, booking: { ...booking, paidAt: null }, status: 'pending' };
        return outbox.status === 'pending' ? outbox : null;
      });

      if (emailOutbox) {
        await sendBookingConfirmationEmail(emailOutbox);
        await emailOutboxRef.update({
          status: 'sent',
          sentAt: admin.firestore.FieldValue.serverTimestamp()
        });
        await sendOwnerBookingNotification(String(bookingId), emailOutbox.booking || {});
      }
      const completedBookingSnapshot = await bookingRef.get();
      if (completedBookingSnapshot.exists) {
        const completedBooking = completedBookingSnapshot.data();
        if (completedBooking.customerUid && Number(session.amount_total || 0) > 0) {
          await recordCustomerPayment(completedBooking.customerUid, session.payment_intent || session.id, {
            type: 'booking',
            description: completedBooking.serviceLabel || SERVICE_LABELS_MAP[completedBooking.service] || 'Bokning',
            amount: Number(session.amount_total) / 100,
            currency: String(session.currency || 'sek').toUpperCase(),
            status: 'paid',
            createdAt: new Date(Number(session.created || Math.floor(Date.now() / 1000)) * 1000).toISOString()
          });
        }
      }
    }

    response.status(200).send('Received');
  }
);

function escapeEmailHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

function getBookingServiceLabel(booking) {
  const serviceIds = Array.isArray(booking.services) && booking.services.length
    ? booking.services
    : [booking.service].filter(Boolean);
  const base = booking.serviceLabel || serviceIds.map(id => SERVICE_LABELS_MAP[id] || id).join(' + ') || 'Bokad bilvård';
  const additions = [];
  if (!booking.serviceLabel && Array.isArray(booking.extras)) {
    additions.push(...booking.extras.map(id => EXTRAS_CATALOG[id]?.label || id));
  }
  if (booking.seatAddon && booking.seatAddon !== 'none') {
    additions.push(`Tvätt av ${booking.seatAddon} säten`);
  }
  if (booking.asphaltAddon && booking.asphaltAddon !== 'none') {
    additions.push('Asfaltrengöring');
  }
  if (!additions.length && booking.addonLabel) additions.push(booking.addonLabel);
  return additions.length ? `${base} + ${additions.join(' + ')}` : base;
}

async function sendBookingConfirmationEmail(outbox) {
  const apiKey = resendApiKey.value();
  const booking = outbox.booking || {};
  const recipient = String(outbox.recipient || booking.email || '').trim();
  if (!recipient) throw new Error(`Booking ${outbox.bookingId} has no customer email address.`);

  const details = [
    ['Bokningsnummer', outbox.bookingId],
    ['Tjänst', getBookingServiceLabel(booking)],
    ['Datum', booking.date || '-'],
    ['Tid', booking.time || '-'],
    ['Registreringsnummer', booking.registration || '-'],
    ['Storlek', SIZE_LABELS_SV[booking.size] || booking.size || '-'],
    ['Pris', Number.isFinite(Number(booking.price)) ? `${booking.price} kr` : '-']
  ];
  if (booking.carModel) details.splice(5, 0, ['Bilmodell', booking.carModel]);
  if (Array.isArray(booking.membershipPricingLines) && booking.membershipPricingLines.length) {
    details.pop();
    const displayRows = displayPriceRows(booking.membershipPricingLines);
    displayRows.forEach(line => {
      const value = line.included
        ? 'Ingår i ditt medlemskap · 0 kr'
        : line.quote
          ? 'Offert'
          : `${line.discountRate ? `−${Math.round(line.discountRate * 100)} % medlemsrabatt · ` : ''}${formatKr(line.amountDue)}`;
      details.push([line.label || 'Bokningsrad', value]);
    });
    if (displayRows.some(line => line.included)) details.push(['Ingår i medlemskapet', `${displayRows.filter(line => line.included).length} st`]);
    details.push(['Att betala', formatKr(booking.amountPaid)]);
  } else if (booking.membershipRedemption === true) {
    details.splice(-1, 1,
      ['Inkluderad tvätt', 'Ingår i ditt medlemskap · 0 kr'],
      ['Att betala', formatKr(booking.amountPaid)]
    );
  }
  if (booking.pickup) {
    details.push(['Hämtning/lämning', booking.pickupAddress || 'Hämtning/lämning är bokad']);
  }
  if (booking.comment) details.push(['Kommentar', booking.comment]);

  const htmlDetails = details.map(([label, value]) => `
    <tr>
      <td style="padding:10px 12px;border-bottom:1px solid #e8edf3;color:#526174;">${escapeEmailHtml(label)}</td>
      <td style="padding:10px 12px;border-bottom:1px solid #e8edf3;color:#17283f;font-weight:600;">${escapeEmailHtml(value)}</td>
    </tr>`).join('');
  const textDetails = details.map(([label, value]) => `${label}: ${value}`).join('\n');
  const firstName = String(booking.name || '').trim().split(/\s+/)[0] || 'kund';
  const confirmationIntro = Number(booking.amountPaid || 0) > 0
    ? 'Vi har tagit emot din betalning och bekräftat din tid. Här är uppgifterna för din bokning:'
    : Number(booking.membershipIncludedLineCount || 0) > 0
      ? 'Din bokning är bekräftad. Inkluderade medlemsrader kostar 0 kr. Här är uppgifterna för din bokning:'
      : 'Din bokningsförfrågan är mottagen. Eventuella offerttjänster bekräftas efter bedömning.';

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `booking-confirmation-${outbox.bookingId}`
      },
      body: JSON.stringify({
        from: 'Prima Bilvård <foretag@primabilvard.com>',
        to: [recipient],
        reply_to: 'foretag@primabilvard.com',
        subject: `Bokningsbekräftelse – Prima Bilvård (${booking.date || 'din bokning'})`,
        html: `<!doctype html>
<html lang="sv">
  <body style="margin:0;padding:24px;background:#f2f5f9;font-family:Arial,Helvetica,sans-serif;color:#17283f;">
    <table role="presentation" style="width:100%;max-width:620px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;">
      <tr><td style="padding:28px 30px 18px;text-align:center;background:#0a3d78;">
        <img src="https://primabilvard.com/logo.png" alt="Prima Bilvård" width="140" style="display:block;width:140px;max-width:100%;height:auto;margin:0 auto 12px;">
        <div style="font-size:13px;letter-spacing:2px;color:#dbe8f8;">DÄR GLANS MÖTER ELEGANS</div>
      </td></tr>
      <tr><td style="padding:28px 30px;">
        <h1 style="margin:0 0 12px;font-size:24px;color:#0a3d78;">Tack ${escapeEmailHtml(firstName)} – din bokning är bekräftad!</h1>
        <p style="margin:0 0 20px;line-height:1.6;color:#526174;">${escapeEmailHtml(confirmationIntro)}</p>
        <table role="presentation" style="width:100%;border-collapse:collapse;background:#fbfcfe;">${htmlDetails}</table>
        <p style="margin:22px 0 8px;line-height:1.6;color:#526174;">Har du frågor eller behöver ändra din tid? Kontakta oss så hjälper vi dig.</p>
        <p style="margin:0;line-height:1.8;color:#17283f;"><strong>Prima Bilvård</strong><br>
          <a href="tel:0737542220" style="color:#1a5da8;">073-754 22 20</a><br>
          <a href="mailto:foretag@primabilvard.com" style="color:#1a5da8;">foretag@primabilvard.com</a><br>
          <a href="https://primabilvard.com" style="color:#1a5da8;">primabilvard.com</a>
        </p>
      </td></tr>
      <tr><td style="padding:16px 30px;background:#f7f9fc;text-align:center;font-size:12px;color:#718096;">Detta mejl gäller din bokning hos Prima Bilvård.</td></tr>
    </table>
  </body>
</html>`,
        text: `Hej ${firstName}!\n\nTack för din bokning hos Prima Bilvård. ${confirmationIntro}\n\n${textDetails}\n\nFrågor eller ändringar? Ring 073-754 22 20 eller mejla foretag@primabilvard.com.\nhttps://primabilvard.com\n\nVänliga hälsningar,\nPrima Bilvård`
      })
    });
    if (!response.ok) {
      const responseBody = await response.text();
      throw new Error(`Resend returned ${response.status}: ${responseBody}`);
    }
  } catch (error) {
    console.error(`Booking confirmation email failed for booking ${outbox.bookingId}:`, error);
    throw error;
  }
}

async function sendProductOrderNotification(order) {
  let apiKey = '';
  try {
    apiKey = resendApiKey.value();
  } catch (_) {
    console.warn('RESEND_API_KEY is not configured; skipping product order email.');
  }
  if (!apiKey) return;
  const itemLines = (order.items || []).map(item => `${item.quantity} × ${item.name} (${item.unitPrice} kr)`).join('\n');
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Prima Bilvård <onboarding@resend.dev>',
        to: [ownerNotificationEmail.value()],
        subject: `Ny produktorder ${order.id}`,
        text: `Ny betald produktorder\n\nOrder: ${order.id}\nKund: ${order.customerEmail || 'Ej angiven'}\n\n${itemLines}\n\nSumma: ${order.subtotal} kr`
      })
    });
  } catch (error) {
    console.error('Product order notification error:', error);
  }
}

const MEMBERSHIP_PLAN_ORDER = ['start', 'standard', 'plus', 'premium', 'family'];
const BOOKING_CHANGE_CUTOFF_MS = 24 * 60 * 60 * 1000;
const CUSTOMER_BOOKING_DURATIONS = {
  basic: 20, 'interior-wash': 40, premium: 100, inout: 240, interior: 180, 'rekond-kampanj': 180, full: 210, ceramic: 300,
  'upholstery-2': 60, 'upholstery-5': 90, 'headlight-2': 20, 'headlight-4': 30, 'asphalt-removal': 50,
  'tire-change': 30, 'tire-storage': 15, 'tire-repair': 20, 'basic-service': 60, 'major-service': 150,
  'brake-service': 90, 'pre-inspection': 45, 'inspection-fix': 60, 'computer-diagnosis': 30,
  'electrical-diagnosis': 60, 'engine-diagnosis': 90
};

function customerBookingDuration(booking) {
  if (Number.isFinite(booking.duration) && booking.duration > 0) return booking.duration;
  const services = Array.isArray(booking.services) && booking.services.length ? booking.services : [booking.service];
  const base = services.reduce((total, service) => total + (CUSTOMER_BOOKING_DURATIONS[service] || 100), 0);
  const seatMinutes = { '2': 150, '3': 150, '5': 210 }[String(booking.seatAddon || 'none')] || 0;
  const asphaltMinutes = ['yes', 'true'].includes(String(booking.asphaltAddon || '').toLowerCase()) ? 30 : 0;
  const extraMinutes = { asphalt: 30, 'paint-polish': 120, 'lights-2': 20, 'lights-4': 30, 'engine-wash': 30, 'seats-2': 60, 'seats-5': 90 };
  return base + seatMinutes + asphaltMinutes + (booking.extras || []).reduce((total, id) => total + (extraMinutes[id] || 0), 0);
}

function stockholmBookingTimeToMillis(dateValue, timeValue) {
  const date = String(dateValue).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const time = String(timeValue).match(/^(\d{2}):(\d{2})$/);
  if (!date || !time) throw new Error('Välj ett giltigt datum och en giltig tid.');
  const [, year, month, day] = date.map(Number);
  const [, hour, minute] = time.map(Number);
  if (hour > 23 || minute > 59 || minute % 30 !== 0) throw new Error('Välj en tid på hel- eller halvtimme.');
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Stockholm', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  let timestamp = localAsUtc;
  for (let attempt = 0; attempt < 3; attempt++) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(timestamp)).map(part => [part.type, part.value]));
    timestamp += localAsUtc - Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  }
  const finalParts = Object.fromEntries(formatter.formatToParts(new Date(timestamp)).map(part => [part.type, part.value]));
  if (Number(finalParts.year) !== year || Number(finalParts.month) !== month || Number(finalParts.day) !== day ||
      Number(finalParts.hour) !== hour || Number(finalParts.minute) !== minute) {
    throw new Error('Den valda tiden finns inte i svensk lokal tid. Välj en annan tid.');
  }
  return timestamp;
}

exports.manageCustomerBooking = onRequest(
  { region: 'europe-west1', secrets: [stripeSecretKey], invoker: 'public' },
  async (request, response) => {
    allowCors(response);
    if (request.method === 'OPTIONS') { response.status(204).send(''); return; }
    if (request.method !== 'POST') { response.status(405).json({ error: 'Method not allowed' }); return; }

    try {
      const authorization = String(request.headers.authorization || '').replace(/^Bearer /i, '').trim();
      if (!authorization) throw new Error('Logga in för att hantera bokningen.');
      const decoded = await admin.auth().verifyIdToken(authorization);
      const bookingId = String(request.body?.bookingId || '').trim();
      const action = String(request.body?.action || '');
      if (!bookingId || !['cancel', 'reschedule', 'removeLine'].includes(action)) throw new Error('Ogiltig bokningsåtgärd.');
      const lineId = String(request.body?.lineId || '').trim();
      const newDate = action === 'reschedule' ? String(request.body?.date || '') : '';
      const newTime = action === 'reschedule' ? String(request.body?.time || '') : '';
      const newStart = action === 'reschedule' ? stockholmBookingTimeToMillis(newDate, newTime) : 0;
      if (action === 'reschedule' && newStart < Date.now() + BOOKING_CHANGE_CUTOFF_MS) {
        throw new Error('Den nya tiden måste vara minst 24 timmar framåt.');
      }

      const database = admin.firestore();
      const bookingRef = database.collection('bookings').doc(bookingId);
      const availabilityRef = database.collection('availability').doc(bookingId);
      let updatedBooking;
      let refundRequest = null;
      let refundError = false;
      let refundIdempotencyKey = '';
      await database.runTransaction(async transaction => {
        const bookingSnapshot = await transaction.get(bookingRef);
        if (!bookingSnapshot.exists) throw new Error('Bokningen kunde inte hittas.');
        const booking = bookingSnapshot.data();
        if (booking.customerUid !== decoded.uid) throw new Error('Du kan bara hantera dina egna bokningar.');
        if (String(booking.paymentStatus || '').toLowerCase() === 'cancelled') {
          if (action !== 'cancel') throw new Error('En avbokad bokning kan inte ändras.');
          if (booking.refundStatus === 'succeeded' || Number(booking.amountPaid || 0) <= 0) {
            updatedBooking = { id: bookingId, action, paymentStatus: 'cancelled', refundStatus: booking.refundStatus || 'not_required' };
            return;
          }
          if (!booking.stripePaymentIntentId) throw new Error('Bokningen är avbokad men saknar betalningsreferens för återbetalning. Kontakta oss.');
          refundRequest = { paymentIntentId: booking.stripePaymentIntentId, amount: Math.round(Number(booking.amountPaid) * 100) };
          updatedBooking = { id: bookingId, action, paymentStatus: 'cancelled', refundStatus: 'pending' };
          return;
        }
        if (!['paid', 'member', 'manuell (telefon)'].includes(String(booking.paymentStatus || '').toLowerCase())) {
          throw new Error('Endast bekräftade bokningar kan ändras.');
        }
        if (!Number.isFinite(Number(booking.sortKey)) || Number(booking.sortKey) - Date.now() < BOOKING_CHANGE_CUTOFF_MS) {
          throw new Error('Bokningen kan bara ändras eller avbokas mer än 24 timmar före start.');
        }

        if (action === 'removeLine') {
          if (!lineId || !Array.isArray(booking.membershipPricingLines)) throw new Error('Bokningen saknar redigerbara prisrader.');
          const pendingRefund = booking.pendingLineRefunds?.[lineId];
          if (pendingRefund) {
            refundRequest = { paymentIntentId: pendingRefund.paymentIntentId, amount: pendingRefund.amount };
            refundIdempotencyKey = pendingRefund.idempotencyKey;
            updatedBooking = booking;
            return;
          }
          const result = removeBookingPricingLine({ booking, lineId, carServiceIds: CAR_SERVICE_IDS, serviceLabels: SERVICE_LABELS_MAP, extrasCatalog: EXTRAS_CATALOG });
          const actualRefundCents = result.refundCents;
          if (actualRefundCents > 0) {
            if (!booking.stripePaymentIntentId) throw new Error('Betalningsreferensen saknas för återbetalning av raden. Kontakta oss.');
            refundIdempotencyKey = `booking-line-refund-${bookingId}-${Buffer.from(lineId).toString('base64url')}`;
            refundRequest = { paymentIntentId: booking.stripePaymentIntentId, amount: actualRefundCents };
          }
          const pendingLineRefunds = { ...(booking.pendingLineRefunds || {}) };
          if (refundRequest) pendingLineRefunds[lineId] = { paymentIntentId: refundRequest.paymentIntentId, amount: refundRequest.amount, idempotencyKey: refundIdempotencyKey };
          updatedBooking = {
            ...result.booking,
            pendingLineRefunds,
            refundStatus: refundRequest ? 'pending' : booking.refundStatus || 'not_required',
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
          };
          const newDuration = customerBookingDuration(updatedBooking);
          updatedBooking.duration = newDuration;
          transaction.set(bookingRef, updatedBooking);
          transaction.set(availabilityRef, availabilityFromBooking(updatedBooking));
          return;
        }

        if (action === 'cancel') {
          const paidAmount = Math.max(0, Math.round(Number(booking.amountPaid || 0) * 100));
          const paymentIntentId = String(booking.stripePaymentIntentId || '');
          if (paidAmount > 0 && paymentIntentId) refundRequest = { paymentIntentId, amount: paidAmount };
          else if (paidAmount > 0) refundError = true;
          transaction.update(bookingRef, {
            paymentStatus: 'cancelled',
            membershipBenefitStatus: Number(booking.membershipWaxCreditCount || 0) + Number(booking.membershipQuickSealCreditCount || 0) + Number(booking.membershipSteamCreditCount || 0) > 0 && booking.membershipBenefitStatus !== 'completed' ? 'released' : booking.membershipBenefitStatus || null,
            membershipWashStatus: Number(booking.membershipCredit || 0) > 0 && booking.membershipWashStatus !== 'completed' ? 'released' : booking.membershipWashStatus || null,
            refundStatus: paidAmount > 0 ? (paymentIntentId ? 'pending' : 'failed') : 'not_required',
            cancelledAt: admin.firestore.FieldValue.serverTimestamp()
          });
          transaction.delete(availabilityRef);
          updatedBooking = { id: bookingId, action, paymentStatus: 'cancelled', refundStatus: paidAmount > 0 ? (paymentIntentId ? 'pending' : 'failed') : 'not_required' };
          return;
        }

        const day = new Date(`${newDate}T12:00:00Z`).getUTCDay();
        const startHour = day === 6 ? 10 : 8;
        const endHour = day === 6 ? 16 : 18;
        const duration = customerBookingDuration(booking);
        const startMinute = Number(newTime.slice(0, 2)) * 60 + Number(newTime.slice(3, 5));
        if (day === 0 || startMinute < startHour * 60 || startMinute + duration > endHour * 60) {
          throw new Error('Den tiden ligger utanför våra öppettider.');
        }

        const blockedDateRef = database.collection('blockedDates').doc(newDate);
        const blockedTimeRef = database.collection('blockedTimes').doc(`${newDate}_${newTime.replace(':', '-')}`);
        const availabilityQuery = database.collection('availability').where('date', '==', newDate);
        const bookingsQuery = database.collection('bookings').where('date', '==', newDate);
        const [blockedDateSnapshot, blockedTimeSnapshot, availabilitySnapshot, bookingsSnapshot] = await Promise.all([
          transaction.get(blockedDateRef), transaction.get(blockedTimeRef),
          transaction.get(availabilityQuery), transaction.get(bookingsQuery)
        ]);
        if (blockedDateSnapshot.exists || blockedTimeSnapshot.exists) throw new Error('Den valda dagen eller tiden är blockerad.');

        let benefitPeriodKey = booking.membershipBenefitPeriodKey || null;
        const hasMemberBenefits = Number(booking.membershipWaxCreditCount || 0) + Number(booking.membershipQuickSealCreditCount || 0) + Number(booking.membershipSteamCreditCount || 0) > 0;
        const hasWashCredit = Number(booking.membershipCredit || 0) > 0;
        if (hasMemberBenefits && booking.membershipBenefitStatus === 'completed' || hasWashCredit && booking.membershipWashStatus === 'completed') {
          throw new Error('Redan utförda medlemsförmåner kan inte flyttas till en ny bokningstid.');
        }
        const hasReservedBenefits = hasMemberBenefits && booking.membershipBenefitStatus === 'reserved';
        const hasReservedWash = hasWashCredit && !['completed', 'released'].includes(booking.membershipWashStatus);
        if (hasReservedBenefits || hasReservedWash) {
          const membershipStartedAt = booking.membershipBenefitPeriodStartAt;
          const targetPeriod = membershipBenefitPeriod({ date: newDate, membershipStartedAt });
          const originalPeriod = benefitPeriodKey || membershipBenefitPeriod({ date: booking.date, membershipStartedAt }).key;
          if (!targetPeriod.key || !originalPeriod) throw new Error('Medlemsperioden för tillvalet kunde inte verifieras. Avboka och boka om för att använda tillvalskrediten.');
          if (targetPeriod.key !== originalPeriod) {
            const [otherBookings, pendingBookings] = await Promise.all([
              transaction.get(database.collection('bookings').where('customerUid', '==', decoded.uid)),
              transaction.get(database.collection('pendingBookings').where('customerUid', '==', decoded.uid))
            ]);
            const otherReservations = [
              ...otherBookings.docs.filter(doc => doc.id !== bookingId).map(doc => doc.data()),
              ...pendingBookings.docs.map(doc => doc.data()).filter(data => String(data.id || '') !== bookingId)
            ];
            const services = Array.isArray(booking.services) && booking.services.length ? booking.services : [booking.service];
            const completeWash = services.some(id => ['premium', 'inout', 'interior', 'full'].includes(id));
            const replacementBenefits = includedMembershipExtras({
              planId: booking.membershipPlanId,
              membershipStartedAt,
              date: newDate,
              bookings: otherReservations,
              selectedExtras: Array.isArray(booking.extras) ? booking.extras : [],
              eligibleForSteam: completeWash,
              size: booking.size || 'small',
              extrasCatalog: EXTRAS_CATALOG
            });
            if (replacementBenefits.waxCreditCount !== Number(booking.membershipWaxCreditCount || 0) ||
                replacementBenefits.quickSealCreditCount !== Number(booking.membershipQuickSealCreditCount || 0) ||
                replacementBenefits.steamCreditCount !== Number(booking.membershipSteamCreditCount || 0)) {
              throw new Error('Det finns inte motsvarande medlemsförmån kvar i den nya perioden. Avboka i tid och boka om med tillvalet till medlemspris.');
            }
            if (hasReservedWash) {
              const targetUsage = membershipPeriodUsage({ planId: booking.membershipPlanId, membershipStartedAt, date: newDate, bookings: otherReservations });
              const replacementWash = membershipWashCredit({
                planId: booking.membershipPlanId,
                usedComplete: targetUsage.complete.used + targetUsage.complete.reserved,
                usedExterior: targetUsage.exterior.used + targetUsage.exterior.reserved,
                washService: booking.membershipCreditType === 'basic' ? 'basic' : 'premium',
                size: booking.size || 'small',
                servicePrices: SERVICE_CATALOG
              });
              if (!replacementWash.value) throw new Error('Ingen motsvarande tvättcredit finns i den nya perioden. Avboka i tid och boka om när en ny period har börjat.');
            }
            benefitPeriodKey = targetPeriod.key;
          }
        }

        const occupied = new Map();
        availabilitySnapshot.docs.forEach(doc => { if (doc.id !== bookingId) occupied.set(doc.id, doc.data()); });
        bookingsSnapshot.docs.forEach(doc => { if (doc.id !== bookingId && !occupied.has(doc.id)) occupied.set(doc.id, doc.data()); });
        for (let minute = startMinute; minute < startMinute + duration; minute++) {
          const overlaps = [...occupied.values()].filter(item => {
            const existingStart = Number(String(item.time || '').slice(0, 2)) * 60 + Number(String(item.time || '').slice(3, 5));
            return minute >= existingStart && minute < existingStart + customerBookingDuration(item);
          }).length;
          if (overlaps >= 2) throw new Error('Den valda tiden är fullbokad. Välj en annan tid.');
        }

        updatedBooking = {
          ...booking,
          date: newDate,
          time: newTime,
          sortKey: newStart,
          duration,
          membershipBenefitPeriodKey: benefitPeriodKey,
          membershipWashPeriodKey: hasReservedWash ? benefitPeriodKey : booking.membershipWashPeriodKey || null,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        };
        transaction.set(bookingRef, updatedBooking);
        transaction.set(availabilityRef, availabilityFromBooking(updatedBooking));
      });
      if (refundError) {
        response.status(502).json({ error: 'Bokningen är avbokad, men betalningsreferensen saknas. Kontakta oss för återbetalning.', booking: updatedBooking });
        return;
      }
      if (refundRequest) {
        try {
          const stripe = new Stripe(stripeSecretKey.value());
          const refund = await stripe.refunds.create({ payment_intent: refundRequest.paymentIntentId, amount: refundRequest.amount }, {
            idempotencyKey: refundIdempotencyKey || `booking-cancel-refund-${bookingId}`
          });
          const refundUpdate = {
            refundStatus: refund.status === 'succeeded' ? 'succeeded' : 'pending',
            refundedAmount: refund.amount / 100,
            stripeRefundId: refund.id,
            refundedAt: admin.firestore.FieldValue.serverTimestamp()
          };
          if (action === 'removeLine' && lineId) {
            const latestBooking = (await bookingRef.get()).data() || {};
            const pendingLineRefunds = { ...(latestBooking.pendingLineRefunds || {}) };
            delete pendingLineRefunds[lineId];
            refundUpdate.pendingLineRefunds = pendingLineRefunds;
          }
          await bookingRef.update(refundUpdate);
          updatedBooking.refundStatus = refund.status === 'succeeded' ? 'succeeded' : 'pending';
          updatedBooking.refundedAmount = refund.amount / 100;
        } catch (error) {
          await bookingRef.update({ refundStatus: 'failed', refundError: String(error.message || 'Stripe refund failed').slice(0, 300) });
          console.error('Booking refund failed:', error);
          response.status(502).json({ error: 'Bokningen är avbokad, men återbetalningen misslyckades. Försök igen eller kontakta oss.', booking: { ...updatedBooking, refundStatus: 'failed' } });
          return;
        }
      }
      response.status(200).json({ success: true, booking: updatedBooking });
    } catch (error) {
      console.error('Customer booking management error:', error);
      response.status(400).json({ error: error.message || 'Bokningen kunde inte uppdateras.' });
    }
  }
);

exports.manageVehicles = onRequest(
  { region: 'europe-west1', invoker: 'public' },
  async (request, response) => {
    allowCors(response);
    if (request.method === 'OPTIONS') { response.status(204).send(''); return; }
    if (request.method !== 'POST') { response.status(405).json({ error: 'Method not allowed' }); return; }

    try {
      const authorization = String(request.headers.authorization || '').replace(/^Bearer /i, '').trim();
      if (!authorization) throw new Error('Logga in för att hantera dina bilar.');
      const decoded = await admin.auth().verifyIdToken(authorization);
      const customerRef = admin.firestore().collection('customers').doc(decoded.uid);
      const customerSnapshot = await customerRef.get();
      const membership = customerSnapshot.data()?.membership;
      if (!membershipIsActive(membership)) throw new Error('Ett aktivt medlemskap krävs.');
      const check = validateVehicles(membership.planId, request.body?.vehicles, { requireOne: true });
      if (!check.ok) throw new Error(check.error);
      await customerRef.set({ vehicles: check.vehicles, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      response.status(200).json({ vehicles: check.vehicles, maxVehicles: MEMBERSHIP_CATALOG[membership.planId].maxVehicles });
    } catch (error) {
      console.error('Vehicle update error:', error);
      response.status(400).json({ error: error.message || 'Bilarna kunde inte sparas.' });
    }
  }
);

exports.manageMembership = onRequest(
  { region: 'europe-west1', secrets: [stripeSecretKey], invoker: 'public' },
  async (request, response) => {
    allowCors(response);
    if (request.method === 'OPTIONS') { response.status(204).send(''); return; }
    if (request.method !== 'POST') { response.status(405).json({ error: 'Method not allowed' }); return; }

    try {
      const authorization = String(request.headers.authorization || '').replace(/^Bearer /i, '').trim();
      if (!authorization) throw new Error('Logga in för att hantera medlemskapet.');
      const decoded = await admin.auth().verifyIdToken(authorization);
      const action = String(request.body?.action || 'status');
      const customerRef = admin.firestore().collection('customers').doc(decoded.uid);
      const customerSnapshot = await customerRef.get();
      const membership = customerSnapshot.data()?.membership;
      if (!membership || membership.status !== 'active') throw new Error('Inget aktivt medlemskap hittades.');
      const minimumTermEndMs = membershipMinimumTermEnd(membership);
      const minimumTermEnd = Number.isFinite(minimumTermEndMs) ? admin.firestore.Timestamp.fromMillis(minimumTermEndMs) : null;
      if (action === 'cancel' && !membershipCanBeCancelled(membership)) {
        throw new Error(minimumTermEnd
          ? `Du kan avsluta ditt medlemskap tidigast ${minimumTermEnd.toDate().toLocaleDateString('sv-SE')}.`
          : 'Det bundna medlemskapet kan inte avslutas före avtalstidens slut.');
      }

      const saveMembership = async fields => {
        await customerRef.set({
          membership: { ...fields, updatedAt: admin.firestore.FieldValue.serverTimestamp() }
        }, { merge: true });
        return { ...membership, ...fields };
      };

      if (membership.testMode === true) {
        let fields = {};
        if (action === 'cancel') {
          if (membership.cancelAtPeriodEnd) throw new Error('Uppsägningen är redan registrerad.');
          fields = {
            cancelAtPeriodEnd: true,
            currentPeriodEnd: admin.firestore.Timestamp.fromMillis(Date.now() + 30 * 24 * 60 * 60 * 1000)
          };
        } else if (action === 'changePlan') {
          const targetPlanId = String(request.body?.planId || '');
          const currentIndex = MEMBERSHIP_PLAN_ORDER.indexOf(membership.planId);
          const targetIndex = MEMBERSHIP_PLAN_ORDER.indexOf(targetPlanId);
          if (targetIndex < 0 || Math.abs(targetIndex - currentIndex) !== 1) throw new Error('Du kan bara ändra en nivå åt gången.');
          fields = { planId: targetPlanId, planName: MEMBERSHIP_CATALOG[targetPlanId].name };
        } else if (action !== 'status') {
          throw new Error('Ogiltig medlemskapsåtgärd.');
        }
        const updated = Object.keys(fields).length ? await saveMembership(fields) : membership;
        return response.status(200).json({
          planId: updated.planId,
          planName: updated.planName,
          status: updated.status,
          cancelAtPeriodEnd: updated.cancelAtPeriodEnd === true,
          testMode: true,
          period: updated.period,
          fixedTerm: ['3', '6', '12'].includes(String(updated.period || '')),
          minimumTermEnd: minimumTermEnd?.toDate?.().toISOString() || null,
          canCancel: membershipCanBeCancelled(updated),
          currentPeriodEnd: updated.currentPeriodEnd?.toDate?.().toISOString() || null,
          message: action === 'cancel' ? 'Uppsägningen är registrerad. Medlemskapet gäller till slutet av den betalda perioden.' :
            action === 'changePlan' ? 'Medlemskapet har uppdaterats.' : null
        });
      }

      if (!membershipCanBeCancelled(membership) || !membership.stripeSubscriptionId) {
        if (action === 'status') {
          return response.status(200).json({
            planId: membership.planId,
            planName: membership.planName,
            status: membership.status,
            cancelAtPeriodEnd: membership.cancelAtPeriodEnd === true,
            prepaid: membership.paymentOption !== 'installments',
            period: membership.period || 'monthly',
            fixedTerm: ['3', '6', '12'].includes(String(membership.period || '')),
            minimumTermEnd: minimumTermEnd?.toDate?.().toISOString() || null,
            canCancel: membershipCanBeCancelled(membership),
            paymentOption: membership.paymentOption || 'upfront',
            currentPeriodEnd: membership.currentPeriodEnd?.toDate?.().toISOString() || null
          });
        }
        throw new Error('Detta förbetalda medlemskap har inget löpande månadsabonnemang att ändra.');
      }

      const stripe = new Stripe(stripeSecretKey.value());
      let subscription = await stripe.subscriptions.retrieve(membership.stripeSubscriptionId);
      if (subscription.metadata?.firebaseUid && subscription.metadata.firebaseUid !== decoded.uid) {
        throw new Error('Abonnemanget tillhör inte detta konto.');
      }
      if (!['active', 'trialing'].includes(subscription.status)) {
        if (action !== 'status') throw new Error('Stripe-abonnemanget är inte aktivt.');
        await saveMembership({ status: 'inactive', cancelAtPeriodEnd: false, endedAt: admin.firestore.FieldValue.serverTimestamp() });
        return response.status(200).json({
          planId: membership.planId,
          planName: membership.planName,
          status: 'inactive',
          cancelAtPeriodEnd: false,
          currentPeriodEnd: membership.currentPeriodEnd?.toDate?.().toISOString() || null
        });
      }

      if (action === 'cancel') {
        if (!subscription.cancel_at_period_end) {
          subscription = await stripe.subscriptions.update(subscription.id, { cancel_at_period_end: true });
        }
      } else if (action === 'changePlan') {
        if (subscription.cancel_at_period_end) throw new Error('Uppsägningen är redan registrerad. Kontakta oss för att ändra abonnemanget.');
        const targetPlanId = String(request.body?.planId || '');
        const currentPlanId = String(subscription.metadata?.planId || membership.planId || '');
        const currentIndex = MEMBERSHIP_PLAN_ORDER.indexOf(currentPlanId);
        const targetIndex = MEMBERSHIP_PLAN_ORDER.indexOf(targetPlanId);
        if (targetIndex < 0 || Math.abs(targetIndex - currentIndex) !== 1) throw new Error('Du kan bara ändra en nivå åt gången.');
        const subscriptionItem = subscription.items?.data?.[0];
        if (!subscriptionItem) throw new Error('Stripe-abonnemangets prisrad kunde inte hittas.');
        const targetPlan = MEMBERSHIP_CATALOG[targetPlanId];
        const newPrice = await stripe.prices.create({
          currency: 'sek',
          unit_amount: targetPlan.monthlyPrice * 100,
          recurring: { interval: 'month' },
          product_data: { name: `${targetPlan.name} – månadsmedlemskap` }
        });
        subscription = await stripe.subscriptions.update(subscription.id, {
          items: [{ id: subscriptionItem.id, price: newPrice.id }],
          proration_behavior: targetIndex > currentIndex ? 'create_prorations' : 'none',
          metadata: { ...subscription.metadata, firebaseUid: decoded.uid, planId: targetPlanId }
        });
      } else if (action !== 'status') {
        throw new Error('Ogiltig medlemskapsåtgärd.');
      }

      const updatedPlanId = String(subscription.metadata?.planId || membership.planId);
      const updatedPlan = MEMBERSHIP_CATALOG[updatedPlanId];
      const currentPeriodEnd = subscription.current_period_end
        ? admin.firestore.Timestamp.fromMillis(subscription.current_period_end * 1000)
        : membership.currentPeriodEnd || null;
      const updated = await saveMembership({
        planId: updatedPlanId,
        planName: updatedPlan?.name || membership.planName,
        status: ['active', 'trialing'].includes(subscription.status) ? 'active' : 'inactive',
        period: 'monthly',
        stripeCustomerId: subscription.customer || membership.stripeCustomerId || null,
        stripeSubscriptionId: subscription.id,
        cancelAtPeriodEnd: subscription.cancel_at_period_end === true,
        currentPeriodEnd
      });
      return response.status(200).json({
        planId: updated.planId,
        planName: updated.planName,
        status: updated.status,
        cancelAtPeriodEnd: updated.cancelAtPeriodEnd === true,
        currentPeriodEnd: currentPeriodEnd?.toDate?.().toISOString() || null,
        message: action === 'cancel' ? 'Uppsägningen är registrerad till periodens slut.' :
          action === 'changePlan' ? 'Medlemskapet har uppdaterats. Uppgraderingar får en proraterad justering på nästa faktura.' : null
      });
    } catch (error) {
      console.error('Membership management error:', error);
      response.status(400).json({ error: error.message || 'Medlemskapet kunde inte uppdateras.' });
    }
  }
);

exports.createMembershipCheckout = onRequest(
  { region: 'europe-west1', secrets: [stripeSecretKey], invoker: 'public' },
  async (request, response) => {
    allowCors(response);
    if (request.method === 'OPTIONS') { response.status(204).send(''); return; }
    if (request.method !== 'POST') { response.status(405).json({ error: 'Method not allowed' }); return; }

    try {
      const authorization = String(request.headers.authorization || '').replace(/^Bearer /i, '').trim();
      if (!authorization) throw new Error('Du måste logga in för att välja medlemskap.');
      const decoded = await admin.auth().verifyIdToken(authorization);

      const planId = String(request.body?.planId || '').trim();
      const period = String(request.body?.period || 'monthly').trim();
      const paymentOption = period === 'monthly' ? 'monthly' : String(request.body?.paymentOption || 'upfront');
      const plan = MEMBERSHIP_CATALOG[planId];
      if (!plan) throw new Error('Ogiltigt medlemskap.');
      if (!['monthly', '6', '12'].includes(period)) throw new Error('Ogiltig betalningsperiod.');
      const vehicleCheck = validateVehicles(planId, request.body?.vehicles, { requireOne: true });
      if (!vehicleCheck.ok) throw new Error(vehicleCheck.error);

      const database = admin.firestore();
      const customerRef = database.collection('customers').doc(decoded.uid);
      await customerRef.set({
        name: String(decoded.name || request.body?.name || ''),
        email: String(decoded.email || ''),
        vehicles: vehicleCheck.vehicles,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      const stripe = new Stripe(stripeSecretKey.value());
      const siteUrl = 'https://primabilvard.com';
      const stripeCustomerId = await getOrCreateBillingCustomer(database, stripe, decoded.uid);
      const reservation = await reserveMembershipCheckout({
        database,
        uid: decoded.uid,
        planId,
        period,
        paymentOption,
        customerId: stripeCustomerId,
        email: decoded.email || '',
        now: Date.now()
      });
      const session = await createStripeMembershipSession({ stripe, uid: decoded.uid, reservation, siteUrl });
      const stateRef = database.collection('membershipCheckoutState').doc(decoded.uid);
      const reservationSaved = await database.runTransaction(async transaction => {
        const stateSnapshot = await transaction.get(stateRef);
        const state = stateSnapshot.data();
        if (!state || state.attemptId !== reservation.attemptId || !['creating', 'pending'].includes(state.status)) return false;
        transaction.set(stateRef, { ...state, status: 'pending', stripeSessionId: session.id });
        return true;
      });
      if (!reservationSaved) throw new Error('Medlemscheckouten har ändrats. Försök igen.');

      await customerRef.set({
        membershipCheckout: {
          planId, period, paymentOption, attemptId: reservation.attemptId,
          stripeSessionId: session.id, status: 'pending', updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }
      }, { merge: true });

      const checkoutPrice = membershipPrice(reservation);
      const firstPaymentAmount = reservation.paymentOption === 'installments' ? checkoutPrice.firstInstallmentAmount : checkoutPrice.total;
      response.status(200).json({ url: session.url, amountDue: firstPaymentAmount / 100 });
    } catch (error) {
      console.error('Membership checkout creation error:', error);
      response.status(400).json({ error: error.message || 'Medlemskapet kunde inte startas.' });
    }
  }
);

const OWNER_ADMIN_EMAILS = new Set(['74imadhallaq@gmail.com', 'mido@gmail.com']);

exports.listRegisteredCustomers = onRequest(
  { region: 'europe-west1', invoker: 'public' },
  async (request, response) => {
    allowCors(response);
    if (request.method === 'OPTIONS') { response.status(204).send(''); return; }
    if (request.method !== 'GET') { response.status(405).json({ error: 'Method not allowed' }); return; }

    try {
      const authorization = String(request.headers.authorization || '').replace(/^Bearer /i, '').trim();
      if (!authorization) throw new Error('Du måste logga in som ägare.');
      const decoded = await admin.auth().verifyIdToken(authorization);
      const email = String(decoded.email || '').trim().toLowerCase();
      if (!decoded.admin && !OWNER_ADMIN_EMAILS.has(email)) throw new Error('Du saknar ägarbehörighet.');

      const database = admin.firestore();
      const profileSnapshot = await database.collection('customers').get();
      const profiles = new Map(profileSnapshot.docs.map(doc => [doc.id, { uid: doc.id, ...doc.data() }]));
      const users = [];
      let pageToken;
      do {
        const page = await admin.auth().listUsers(1000, pageToken);
        page.users.forEach(user => {
          const profile = profiles.get(user.uid) || {};
          users.push({
            uid: user.uid,
            name: profile.name || user.displayName || 'Namnlös kund',
            email: profile.email || user.email || '-',
            phone: profile.phone || user.phoneNumber || '-',
            streetAddress: profile.streetAddress || '',
            postalCode: profile.postalCode || '',
            city: profile.city || '',
            marketingConsent: profile.marketingConsent || null,
            membership: profile.membership || null,
            isOwner: OWNER_ADMIN_EMAILS.has(String(user.email || '').trim().toLowerCase()),
            createdAt: profile.createdAt || null
          });
        });
        pageToken = page.pageToken;
      } while (pageToken);
      response.status(200).json({ customers: users });
    } catch (error) {
      console.error('Registered customer list error:', error);
      response.status(403).json({ error: error.message || 'Kundlistan kunde inte laddas.' });
    }
  }
);

// Combo bookings (wash + car service) have no pre-made Stripe Payment Link, since every
