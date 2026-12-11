'use strict';

function normalizeCustomerProfile(input = {}) {
  const name = String(input.name || '').trim();
  const phone = String(input.phone || '').trim();
  const streetAddress = String(input.streetAddress || '').trim();
  const postalCode = String(input.postalCode || '').trim();
  const city = String(input.city || '').trim();
  if (name.length < 2 || name.length > 100) throw new Error('Ange ett giltigt namn.');
  if (phone && (phone.length < 7 || phone.length > 24)) throw new Error('Ange ett giltigt telefonnummer.');
  const hasAnyAddress = Boolean(streetAddress || postalCode || city);
  if (hasAnyAddress && (!streetAddress || streetAddress.length > 120 || !/^\d{5}$/.test(postalCode) || !city || city.length > 80)) {
    throw new Error('Fyll i gatuadress, femsiffrigt postnummer och ort.');
  }
  return { name, phone, streetAddress, postalCode, city };
}

function stripeCustomerProfileUpdate(profile) {
  return {
    name: profile.name,
    phone: profile.phone || '',
    address: profile.streetAddress
      ? { line1: profile.streetAddress, postal_code: profile.postalCode, city: profile.city, country: 'SE' }
      : { line1: '', postal_code: '', city: '', country: 'SE' }
  };
}

module.exports = { normalizeCustomerProfile, stripeCustomerProfileUpdate };
