const assert = require('node:assert/strict');
const { test } = require('node:test');
const inventory = require('../lib/inventory');
const orders = require('../lib/orders');

test('allows an exact-stock sale while keeping wholesale stock reserved', () => {
  const products = [
    { id: 1, name: 'Ghee', stock: 1 },
    { id: 2, name: 'Chilli', stock: 4, reserved: 3 },
  ];
  const items = [{ id: 1, qty: 1 }, { id: 2, qty: 1 }];

  assert.equal(inventory.check(products, [{ id: 2, qty: 2 }]).ok, false);
  assert.equal(inventory.check(products, [{ id: 2, qty: 1 }, { id: '2', qty: 1 }]).ok, false);
  assert.deepEqual(inventory.check(products, items), { ok: true });
  inventory.reserve(products, items);
  assert.deepEqual(products.map(product => product.stock), [0, 3]);
  assert.equal(products[1].reserved, 3);
});

test('cancelling a pending order restores physical stock once and preserves reservations', () => {
  const product = { id: 2, stock: 3, reserved: 3 };
  const order = { id: 10, status: 'pending', items: [{ id: 2, qty: 1 }] };
  const db = { products: [product], orders: [order] };

  assert.equal(orders.cancel(db, 10).ok, true);
  assert.equal(order.status, 'cancelled');
  assert.equal(product.stock, 4);
  assert.equal(product.reserved, 3);
  assert.equal(inventory.getSellableStock(product), 1);
  assert.equal(orders.cancel(db, 10).ok, false);
  assert.equal(product.stock, 4);
});
