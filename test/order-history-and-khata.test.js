const assert = require('node:assert/strict');
const { test } = require('node:test');
const orders = require('../lib/orders');
const ledger = require('../lib/ledger');

const db = { orders: [
  { id: 1, date: '28/12/2021' },
  { id: 2, date: '01/01/2022' },
  { id: 3, date: '31/01/2022' },
  { id: 4, date: '04/03/2022' },
  { id: 5, date: '15/03/2022' },
] };

test('sorts order history newest first across month and year boundaries', () => {
  assert.deepEqual(orders.list(db).map(order => order.id), [5, 4, 3, 2, 1]);
});

test('includes both date-range endpoints and supports either date format', () => {
  const january = orders.list(db, { from: '2022-01-01', to: '31/01/2022' });
  assert.deepEqual(january.map(order => order.id), [3, 2]);
});

test('adds an HTML form settlement amount numerically', () => {
  const customer = { id: 1, openingBalance: 450, totalBilled: 1982.01, totalSettled: 1200 };
  const db = { customers: [customer], nextSettlementId: 1 };
  const result = ledger.recordSettlement(db, 1, '500', 'cash');

  assert.equal(result.ok, true);
  assert.equal(result.settlement.amount, 500);
  assert.equal(customer.totalSettled, 1700);
  assert.equal(customer.balance, 732.01);
});

test('rejects a nonnumeric settlement without changing the account or adding a receipt', () => {
  const customer = { id: 1, totalSettled: 1200 };
  const db = { customers: [customer], settlements: [], nextSettlementId: 1 };

  assert.equal(ledger.recordSettlement(db, 1, 'invalid', 'cash').ok, false);
  assert.equal(customer.totalSettled, 1200);
  assert.deepEqual(db.settlements, []);
  assert.equal(db.nextSettlementId, 1);
});

test('rejects a fractional paisa instead of recording a receipt without credit', () => {
  const customer = { id: 1, totalSettled: 1200 };
  const db = { customers: [customer], settlements: [], nextSettlementId: 1 };

  assert.equal(ledger.recordSettlement(db, 1, 0.004, 'cash').ok, false);
  assert.equal(customer.totalSettled, 1200);
  assert.deepEqual(db.settlements, []);
});
