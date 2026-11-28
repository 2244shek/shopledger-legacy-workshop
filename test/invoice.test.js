const assert = require('node:assert/strict');
const { test } = require('node:test');
const invoice = require('../lib/invoice');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

function billedOrder(items, coupon = '') {
  const { subtotal, discount, tax, total } = pricing.computeTotals(items, coupon);
  return { id: 1001, date: '14/02/2021', items, coupon, subtotal, discount, tax, total };
}

test('discounted mixed-rate invoice shows the billed total and line GST', () => {
  const order = billedOrder([
    { name: 'Rice', hsn: '1006', price: 640, qty: 1 },
    { name: 'Ghee', hsn: '0405', price: 260, qty: 1 },
  ], 'SAVE10');
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.total, 866.88);
  assert.equal(order.tax, 56.88);
  assert.equal(figures.total, order.total);
  assert.equal(figures.tax, order.tax);
  assert.equal(figures.discount, order.discount);
  assert.equal(figures.cgst, 28.44);
  assert.equal(figures.sgst, 28.44);
  assert.deepEqual(figures.rows.map(({ gstPercent, lineTax }) => [gstPercent, lineTax]), [
    [5, 28.8],
    [12, 28.08],
  ]);

  const html = invoice.render(order);
  assert.match(html, /Invoice Total<\/td><td class="r">₹866\.88/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹56\.88/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
  assert.equal(reports.getGstReconciliation({ orders: [order] }).mismatchCount, 0);
});

test('invoice agrees with an undiscounted 18% checkout', () => {
  const order = billedOrder([{ name: 'Tea', hsn: '0902', price: 100, qty: 2 }]);
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.total, 236);
  assert.equal(figures.total, 236);
  assert.equal(figures.tax, 36);
  assert.equal(figures.cgst, 18);
  assert.equal(figures.sgst, 18);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice uses the 5% and 12% HSN rates for saved lines', () => {
  const order = billedOrder([
    { name: 'Rice', hsn: '1006', price: 100, qty: 1 },
    { name: 'Ghee', hsn: '0405', price: 100, qty: 1 },
  ]);
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.tax, 17);
  assert.equal(order.total, 217);
  assert.deepEqual(figures.rows.map(({ gstPercent, lineTax }) => [gstPercent, lineTax]), [
    [5, 5],
    [12, 12],
  ]);
  assert.equal(figures.tax, 17);
  assert.equal(figures.cgst, 8.5);
  assert.equal(figures.sgst, 8.5);
  assert.equal(figures.total, 217);

  const html = invoice.render(order);
  assert.match(html, /1006<\/td>.*>5%<\/td>.*>₹5\.00<\/td>/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹17\.00/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹217\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('flat coupon reduces taxable value on the invoice', () => {
  const order = billedOrder([{ name: 'Tea', hsn: '0902', price: 300, qty: 1 }], 'FLAT50');
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.discount, 50);
  assert.equal(order.tax, 45);
  assert.equal(order.total, 295);
  assert.equal(figures.discount, 50);
  assert.equal(figures.rows[0].lineTax, 45);
  assert.equal(figures.tax, 45);
  assert.equal(figures.total, 295);
});

test('invoice caps the percentage discount before applying GST', () => {
  const order = billedOrder([{ name: 'Tea', hsn: '0902', price: 2000, qty: 1 }], 'SAVE10');
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.discount, 150);
  assert.equal(order.tax, 333);
  assert.equal(order.total, 2183);
  assert.equal(figures.tax, 333);
  assert.equal(figures.discount, 150);
  assert.equal(figures.total, 2183);
});

test('invoice and checkout interpret a fractional explicit GST rate the same way', () => {
  const order = billedOrder([{ name: 'Legacy item', price: 100, qty: 1, gstRate: 0.05 }]);
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.tax, 5);
  assert.equal(order.total, 105);
  assert.equal(figures.rows[0].gstPercent, 5);
  assert.equal(figures.rows[0].lineTax, 5);
  assert.equal(figures.tax, 5);
  assert.equal(figures.total, 105);
});

test('invoice total GST sums the rounded line taxes', () => {
  const order = billedOrder([
    { name: 'Tea sample', hsn: '0902', price: 0.03, qty: 1 },
    { name: 'Coffee sample', hsn: '0901', price: 0.03, qty: 1 },
  ]);
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.tax, 0.02);
  assert.equal(order.total, 0.08);
  assert.deepEqual(figures.rows.map(({ lineTax }) => lineTax), [0.01, 0.01]);
  assert.equal(figures.tax, 0.02);
  assert.equal(figures.cgst, 0.01);
  assert.equal(figures.sgst, 0.01);
  assert.equal(figures.total, 0.08);
});

test('CURRENT BEHAVIOUR: reconciliation flags a GST-only mismatch without an invoice warning', () => {
  const order = {
    id: 1002,
    items: [{ name: 'Tea', hsn: '0902', price: 100, qty: 1 }],
    subtotal: 100,
    discount: 0,
    tax: 17,
    total: 118,
  };
  const report = reports.getGstReconciliation({ orders: [order] });

  assert.equal(report.totalChecked, 1);
  assert.equal(report.mismatchCount, 1);
  assert.equal(report.totalDelta, 0);
  assert.equal(report.rows[0].ledgerTax, 17);
  assert.equal(report.rows[0].invoiceTax, 18);
  assert.equal(report.rows[0].matched, false);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});
