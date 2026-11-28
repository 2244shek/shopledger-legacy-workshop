var express = require('express');
var store = require('../lib/store');
var ledger = require('../lib/ledger');

var router = express.Router();

router.get('/customers', function (req, res) {
  var db = store.read();
  res.json({
    customers: ledger.listCustomers(db),
    settlements: (db.settlements || []).slice(0, 25)
  });
});

router.post('/customers/:id/settle', store.lockWrite, function (req, res) {
  var db = store.read();
  var body = req.body || {};
  var attempt = store.attempt(db, req, 'settle:' + req.params.id);
  if (attempt.error) return res.status(attempt.status).json({ error: attempt.error });
  if (attempt.response) return res.status(201).json(attempt.response);

  // Pass amount directly from request payload
  var result = ledger.recordSettlement(
    db,
    req.params.id,
    body.amount,
    body.mode || 'upi',
    body.note || ''
  );

  if (!result.ok) {
    return res.status(400).json({ error: result.error });
  }

  store.appendAudit(
    db,
    'KHATA_SETTLEMENT',
    result.customer.name + ' settled ₹' + body.amount + ' via ' + (body.mode || 'upi').toUpperCase()
  );
  store.rememberAttempt(db, attempt, result);
  store.write(db);

  res.status(201).json(result);
});

module.exports = router;
