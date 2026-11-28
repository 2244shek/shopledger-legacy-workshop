var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var os = require('os');

var DB_FILE = path.join(__dirname, '..', 'data', 'db.json');
var LOCK_FILE = DB_FILE + '.lock';
var ownerHost = Buffer.from(os.hostname()).toString('hex');

function ensureStructure(db) {
  if (!db.products) db.products = [];
  if (!db.orders) db.orders = [];
  if (!db.customers) db.customers = [];
  if (!db.settlements) db.settlements = [];
  if (!db.auditLog) db.auditLog = [];
  if (!db.nextOrderId) db.nextOrderId = 1001;
  if (!db.nextSettlementId) db.nextSettlementId = 501;
  return db;
}

exports.read = function () {
  var raw = fs.readFileSync(DB_FILE, 'utf8');
  var parsed = JSON.parse(raw);
  return ensureStructure(parsed);
};

exports.write = function (db) {
  ensureStructure(db);
  var temp = DB_FILE + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(db, null, 2), { flag: 'wx', flush: true });
    fs.renameSync(temp, DB_FILE);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
};

function lockOwnerIsGone(owner) {
  var parts = owner.split('-');
  if (parts[0] !== ownerHost || !/^\d+$/.test(parts[1])) return false;
  try {
    process.kill(Number(parts[1]), 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function clearOrphanLock() {
  try {
    var owners = fs.readdirSync(LOCK_FILE);
    if (owners.length === 1 && lockOwnerIsGone(owners[0])) {
      fs.unlinkSync(path.join(LOCK_FILE, owners[0]));
    }
    // A live lock always contains its unique owner marker.
    fs.rmdirSync(LOCK_FILE);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
  }
}

function installLock(candidate) {
  try {
    fs.renameSync(candidate, LOCK_FILE);
    return true;
  } catch (error) {
    if (!fs.existsSync(LOCK_FILE) && error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
    return false;
  }
}

// Publish the owner marker and directory together, so a live lock is never empty.
// Mutating handlers perform their complete read/modify/write synchronously.
exports.lockWrite = function (req, res, next) {
  var owner = ownerHost + '-' + process.pid + '-' + crypto.randomUUID();
  var candidate = fs.mkdtempSync(LOCK_FILE + '-');
  var acquired = false;
  try {
    fs.writeFileSync(path.join(candidate, owner), '');
    acquired = installLock(candidate);
    if (!acquired) {
      clearOrphanLock();
      acquired = installLock(candidate);
    }
    if (!acquired) return res.status(503).json({ error: 'The ledger is busy. Retry this request.' });
    next();
  } finally {
    var directory = acquired ? LOCK_FILE : candidate;
    var marker = path.join(directory, owner);
    if (fs.existsSync(marker)) fs.unlinkSync(marker);
    try {
      fs.rmdirSync(directory);
    } catch (error) {
      // The next writer may already have adopted the now-empty lock path.
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
    }
  }
};

exports.attempt = function (db, req, scope) {
  var key = req.get('Idempotency-Key');
  if (!key) return {};
  if (key.length > 128) return { status: 400, error: 'Idempotency key is too long' };
  var id = crypto.createHash('sha256').update(scope + ':' + key).digest('hex');
  var fingerprint = crypto.createHash('sha256').update(JSON.stringify(req.body || {})).digest('hex');
  var previous = db.attempts && db.attempts[id];
  if (previous && previous.fingerprint !== fingerprint) {
    return { status: 409, error: 'Idempotency key was already used for a different request' };
  }
  return { id: id, fingerprint: fingerprint, response: previous && previous.response };
};

exports.rememberAttempt = function (db, attempt, response) {
  if (!attempt.id) return;
  if (!db.attempts) db.attempts = {};
  db.attempts[attempt.id] = { fingerprint: attempt.fingerprint, response: response };
};

exports.appendAudit = function (db, action, details) {
  if (!db.auditLog) db.auditLog = [];
  db.auditLog.unshift({
    ts: new Date().toISOString(),
    action: action,
    details: details || ''
  });
  if (db.auditLog.length > 100) {
    db.auditLog = db.auditLog.slice(0, 100);
  }
};
