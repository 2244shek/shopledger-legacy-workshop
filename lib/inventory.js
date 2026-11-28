var config = require('../config');
var tax = require('./tax');

function find(products, id) {
  for (var i = 0; i < products.length; i++) {
    if (products[i].id == id) return products[i];
  }
  return null;
}

exports.find = find;

exports.resolveItems = function (products, lines) {
  if (!Array.isArray(lines) || !lines.length) return { error: 'Pick at least one item to place an order' };
  var items = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i] || {};
    var product = find(products, line.id);
    if (!product) return { error: 'Unknown product ID ' + line.id };
    var qty = typeof line.qty === 'string' && /^\d+$/.test(line.qty) ? Number(line.qty) : line.qty;
    if (!Number.isSafeInteger(qty) || qty < 1) return { error: 'Quantity must be a positive whole number' };
    items.push({
      id: product.id, sku: product.sku, name: product.name, hsn: product.hsn,
      price: product.price, qty: qty, gstRate: tax.getRateForItem(product)
    });
  }
  return { items: items };
};

// Vikram (2021-06): sellable stock excludes units held for wholesale quotes
function getSellableStock(product) {
  if (!product) return 0;
  var reserved = Number(product.reserved || 0);
  return Math.max(0, Number(product.stock || 0) - reserved);
}

exports.getSellableStock = getSellableStock;

// returns {ok: true} or {ok: false, msg: '...'}
exports.check = function (products, items) {
  var requested = new Map();
  for (var i = 0; i < items.length; i++) {
    var p = find(products, items[i].id);
    if (!p) return { ok: false, msg: 'Unknown product ' + items[i].id };

    var sellable = getSellableStock(p);
    var quantity = (requested.get(p.id) || 0) + Number(items[i].qty);
    if (quantity > sellable) {
      return {
        ok: false,
        msg: p.name + ' is out of stock (' + sellable + ' sellable available)'
      };
    }
    requested.set(p.id, quantity);
  }
  return { ok: true };
};

// Deducts committed order quantities from physical stock
exports.reserve = function (products, items) {
  for (var i = 0; i < items.length; i++) {
    var p = find(products, items[i].id);
    if (p) {
      p.stock -= Number(items[i].qty);
    }
  }
};

exports.restore = function (products, items) {
  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    var product = find(products, item.id == null ? item.productId : item.id);
    if (product) product.stock = Number(product.stock) + Number(item.qty);
  }
};

// Releases held units back to inventory
exports.release = function (products, items) {
  for (var i = 0; i < items.length; i++) {
    var p = find(products, items[i].productId);
    if (!p) continue;
    p.reserved = Math.max(0, (p.reserved || 0) - Number(items[i].qty));
  }
};

exports.summarize = function (products) {
  var totalSkus = products.length;
  var outOfStockCount = 0;
  var lowStockCount = 0;
  var totalValuation = 0;

  for (var i = 0; i < products.length; i++) {
    var p = products[i];
    var sellable = getSellableStock(p);
    var reorder = p.reorderLevel || config.inventory.defaultReorderLevel;

    totalValuation += Number(p.stock || 0) * Number(p.price || 0);
    if (sellable === 0) {
      outOfStockCount++;
    } else if (sellable <= reorder) {
      lowStockCount++;
    }
  }

  return {
    totalSkus: totalSkus,
    outOfStockCount: outOfStockCount,
    lowStockCount: lowStockCount,
    totalValuation: Math.round(totalValuation * 100) / 100
  };
};
