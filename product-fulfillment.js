'use strict';

function productCheckoutFulfillmentOptions(allItemsSupportPickup) {
  if (!allItemsSupportPickup) throw new Error('Leverans är tillfälligt inte tillgänglig. Välj produkter som kan hämtas hos Prima Bilvård.');
  return [{ label: 'Hämtas hos Prima Bilvård', value: 'pickup' }];
}

module.exports = { productCheckoutFulfillmentOptions };