const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const orderRoutes = require('../routes/orders');
const customerRoutes = require('../routes/customers');
const reportRoutes = require('../routes/reports');
const store = require('../lib/store');
const ledger = require('../lib/ledger');
const pricing = require('../lib/pricing');
const invoice = require('../lib/invoice');

function request(t, router, path, body, params = {}, key) {
  const route = router.stack.find(layer => layer.route?.path === path && layer.route.methods.post).route;
  const req = { body, params, get: name => name === 'Idempotency-Key' ? key : undefined };
  const result = { status: 200 };
  const res = {
    status(code) { result.status = code; return this; },
    json(value) { result.body = value; return this; },
  };
  route.stack.at(-1).handle(req, res);
  return result;
}

function database(t) {
  const db = {
    products: [{ id: 1, hsn: '1006', price: 100, stock: 10, gstRate: 12 }],
    customers: [{ id: 1, name: 'Test customer', creditLimit: 1000 }],
    orders: [], settlements: [], nextOrderId: 1, nextSettlementId: 1,
  };
  t.mock.method(store, 'read', () => db);
  t.mock.method(store, 'write', () => {});
  return db;
}

test('a retried checkout only bills and deducts stock once', t => {
  const db = database(t);
  const payload = { items: [{ id: 1, qty: 1 }], customerId: 1, paymentMode: 'khata' };
  const first = request(t, orderRoutes, '/orders', payload, {}, 'same-checkout');
  const retry = request(t, orderRoutes, '/orders', payload, {}, 'same-checkout');
  assert.equal(first.status, 201);
  assert.equal(retry.body.id, first.body.id);
  assert.equal(db.products[0].stock, 9);
  assert.equal(db.customers[0].totalBilled, first.body.total);
  assert.equal(request(t, orderRoutes, '/orders', { ...payload, items: [{ id: 1, qty: 2 }] }, {}, 'same-checkout').status, 409);
});

test('checkout and preview reject invalid quantities, and checkout rejects invalid initial status', t => {
  const db = database(t);
  for (const qty of [0, -1, 1.5, '2pack', null]) {
    const payload = { items: [{ id: 1, qty }] };
    assert.equal(request(t, orderRoutes, '/orders', payload).status, 400);
    assert.equal(request(t, reportRoutes, '/pricing/preview', payload).status, 400);
  }
  assert.equal(request(t, orderRoutes, '/orders', { items: [{ id: 1, qty: 1 }], status: 'cancelled' }).status, 400);
  assert.equal(db.products[0].stock, 10);
  assert.equal(db.orders.length, 0);
});

test('preview and checkout honor explicit GST, and a reprinted invoice keeps its billed figures', t => {
  const db = database(t);
  const payload = { items: [{ id: 1, qty: 1 }], coupon: 'WELCOME' };
  const preview = request(t, reportRoutes, '/pricing/preview', payload);
  const order = request(t, orderRoutes, '/orders', payload).body;
  assert.equal(preview.body.totals.tax, 11.4);
  assert.equal(order.tax, 11.4);
  const config = require('../config');
  const couponValue = config.coupons.WELCOME.value;
  t.after(() => { config.coupons.WELCOME.value = couponValue; });
  config.coupons.WELCOME.value = 25;
  db.products[0].gstRate = 18;
  assert.equal(order.items[0].gstRate, 0.12);
  const figures = invoice.computeInvoiceFigures(order);
  assert.equal(figures.rows[0].lineTax, 11.4);
  assert.equal(figures.discount, 5);
  assert.equal(figures.total, 106.4);
});

test('line discount rounding preserves the order discount', () => {
  const totals = pricing.computeTotals([{ price: 50.05, qty: 1 }, { price: 50.05, qty: 1 }], 'WELCOME');
  assert.equal(totals.discount, 5.01);
  assert.deepEqual(totals.lines.map(line => line.discount), [2.51, 2.5]);
});

test('older orders keep their original per-line discount rounding on reprint', () => {
  const item = { name: 'Tea', price: 50.09, qty: 1, hsn: '0902' };
  const items = [item, { ...item }];
  const order = { items, coupon: 'WELCOME', tax: 17.12, total: 112.29 };
  assert.equal(pricing.computeTotals(items, 'WELCOME').tax, 17.13);
  const figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures.rows.map(row => row.lineTax), [8.56, 8.56]);
  assert.equal(figures.tax, order.tax);
  assert.equal(figures.total, order.total);
});

test('a zero Khata limit is displayed and enforced', () => {
  const db = { customers: [{ id: 1, creditLimit: 0 }] };
  assert.equal(ledger.listCustomers(db)[0].creditLimit, 0);
  assert.equal(ledger.chargeOrderToKhata(db, 1, 100).ok, false);
});

test('settlements reject fractions of a paisa and replay a repeated request without posting again', t => {
  const db = database(t);
  const params = { id: 1 };
  const path = '/customers/:id/settle';
  assert.equal(request(t, customerRoutes, path, { amount: 0.004 }, params).status, 400);
  assert.equal(db.settlements.length, 0);
  const body = { amount: '12.34' };
  const first = request(t, customerRoutes, path, body, params, 'same-settlement');
  const retry = request(t, customerRoutes, path, body, params, 'same-settlement');
  assert.equal(first.status, 201);
  assert.equal(retry.body.settlement.id, first.body.settlement.id);
  assert.equal(db.customers[0].totalSettled, 12.34);
  assert.equal(db.settlements.length, 1);
});

test('pending dispatch can be completed without deducting inventory again', t => {
  const db = database(t);
  const { body: order } = request(t, orderRoutes, '/orders', { items: [{ id: 1, qty: 1 }], status: 'pending' });
  const completed = request(t, orderRoutes, '/orders/:id/complete', {}, { id: order.id });
  assert.equal(completed.status, 200);
  assert.equal(completed.body.status, 'completed');
  assert.equal(db.products[0].stock, 9);
});

function browser(saved = new Map()) {
  const elements = new Map();
  const requests = [];
  function element(id) {
    if (!elements.has(id)) elements.set(id, { value: '', style: {} });
    return elements.get(id);
  }
  const context = vm.createContext({
    document: { getElementById: element, querySelectorAll: () => [], querySelector: element },
    window: {
      crypto: webcrypto,
      sessionStorage: {
        getItem: key => saved.get(key) || null,
        setItem: (key, value) => saved.set(key, value),
        removeItem: key => saved.delete(key),
      },
    },
    XMLHttpRequest: class {
      open(method, url) { this.url = url; }
      setRequestHeader(name, value) {
        if (name === 'Idempotency-Key') this.attemptKey = value;
      }
      send() { requests.push(this); }
      respond(status, data) {
        this.status = status;
        this.responseText = JSON.stringify(data);
        this.onload();
      }
    },
  });
  vm.runInContext(readFileSync(require.resolve('../public/js/app.js'), 'utf8'), context);
  return { element, requests, run: source => vm.runInContext(source, context) };
}

test('cart ignores stale preview responses after a quantity change or clear', () => {
  const app = browser();
  app.run("allProducts = [{ id: 1, name: 'Rice', price: 100 }]; cartQuantities[1] = 1; updateCartPreview();");
  const earlier = app.requests.at(-1);
  app.run('cartQuantities[1] = 2; updateCartPreview();');
  app.requests.at(-1).respond(200, { totals: { total: 210 } });
  earlier.respond(200, { totals: { total: 105 } });
  assert.equal(app.element('preview-total').textContent, '₹210.00');
  app.run('updateCartPreview();');
  const beforeClear = app.requests.at(-1);
  app.run('cartQuantities = {}; updateCartPreview();');
  beforeClear.respond(200, { totals: { total: 210 } });
  assert.equal(app.element('preview-total').textContent, '₹0.00');
});

test('checkout prevents a second click and recovers from a network error', () => {
  const app = browser();
  app.run("allProducts = [{ id: 1, name: 'Rice', price: 100 }]; cartQuantities[1] = 1;");
  const place = app.element('place');
  place.onclick();
  place.onclick();
  const checkouts = app.requests.filter(request => request.url === '/api/orders');
  assert.equal(checkouts.length, 1);
  checkouts[0].onerror();
  assert.equal(place.disabled, false);
  assert.match(app.element('msg').textContent, /network/i);
});

test('reloading the page retains an unresolved checkout key for the same payload', () => {
  const saved = new Map();
  const cart = "allProducts = [{ id: 1, name: 'Rice', price: 100 }]; cartQuantities[1] = 1;";
  const original = browser(saved);
  original.run(cart);
  original.element('place').onclick();
  const first = original.requests.at(-1);
  first.ontimeout();

  const reloaded = browser(saved);
  reloaded.run(cart);
  reloaded.element('place').onclick();
  const retry = reloaded.requests.at(-1);
  assert.ok(first.attemptKey);
  assert.equal(retry.attemptKey, first.attemptKey);
  retry.respond(201, { id: 1, total: 105 });
  assert.equal(saved.has('shopledger.checkout'), false);
});

test('a different checkout does not replace an unresolved checkout key', () => {
  const app = browser();
  const place = app.element('place');
  app.run("allProducts = [{ id: 1, name: 'Rice', price: 100 }]; cartQuantities[1] = 1;");
  place.onclick();
  const first = app.requests.at(-1);
  first.ontimeout();

  app.run('cartQuantities[1] = 2;');
  place.onclick();
  const second = app.requests.at(-1);
  assert.notEqual(second.attemptKey, first.attemptKey);
  second.respond(400, { error: 'Order rejected' });

  app.run('cartQuantities[1] = 1;');
  place.onclick();
  assert.equal(app.requests.at(-1).attemptKey, first.attemptKey);
});
