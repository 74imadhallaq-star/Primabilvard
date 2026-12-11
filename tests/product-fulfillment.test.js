'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { productCheckoutFulfillmentOptions } = require('../product-fulfillment');

test('checkout offers pickup when every item supports it', () => {
  assert.deepEqual(productCheckoutFulfillmentOptions(true), [
    { label: 'Hämtas hos Prima Bilvård', value: 'pickup' }
  ]);
});

test('checkout blocks items requiring unpriced delivery', () => {
  assert.throws(() => productCheckoutFulfillmentOptions(false), /Leverans är tillfälligt inte tillgänglig/);
});