import { v4 as uuid } from 'uuid';
import { yemenDateKey } from './attendance.service.js';

const ACTIVE_CAPTAIN_STATUSES = ['assigned', 'in_progress', 'on_delivery'];

function shiftDateKey(dateKey, days) {
  const [y, m, d] = String(dateKey || '').split('-').map(Number);
  if (!y || !m || !d) return yemenDateKey();
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + days);
  return yemenDateKey(dt);
}

function orderCreatedDateSql(column = 'o.created_at') {
  if (isMySQL) {
    return `COALESCE(o.business_date, DATE(CONVERT_TZ(${column}, '+00:00', '+03:00')))`;
  }
  return `COALESCE(o.business_date, date(${column}, '+3 hours'))`;
}

function appendOrderDateFilter(where, params, { period, date } = {}) {
  if (!period || period === 'all') return { where, params };

  const refDate = str(date) || yemenDateKey();
  const dateSql = orderCreatedDateSql();
  const connector = where ? ' AND ' : ' WHERE ';

  if (period === 'day') {
    return {
      where: `${where}${connector}${dateSql} = ?`,
      params: [...params, refDate],
    };
  }

  if (period === 'week') {
    return {
      where: `${where}${connector}${dateSql} >= ?`,
      params: [...params, shiftDateKey(refDate, -6)],
    };
  }

  return { where, params };
}

function appendCaptainDateFilter(where, params, { period = 'day', date } = {}) {
  if (!period || period === 'all') return { where, params };

  const refDate = str(date) || yemenDateKey();
  const dateSql = orderCreatedDateSql();
  const activeList = ACTIVE_CAPTAIN_STATUSES.map((status) => `'${status}'`).join(', ');
  const connector = where ? ' AND ' : ' WHERE ';

  if (period === 'day') {
    return {
      where: `${where}${connector}(${dateSql} = ? OR o.status IN (${activeList}))`,
      params: [...params, refDate],
    };
  }

  if (period === 'week') {
    return {
      where: `${where}${connector}(${dateSql} >= ? OR o.status IN (${activeList}))`,
      params: [...params, shiftDateKey(refDate, -6)],
    };
  }

  return { where, params };
}
import { execute, queryAll, queryOne, isMySQL } from './database.js';
import { postCompletedOrderFinance, reconcileCaptainDayFinance } from './finance.service.js';
import { itemStorePricing, summarizeOrderPricing, pickDiscountsForDate } from './orderPricing.js';
import { getAllDiscountsCached } from './discounts.service.js';

function num(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function str(v) {
  return String(v || '').trim();
}

function hasField(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

function fieldFromPayload(payload, key, fallback = '') {
  if (hasField(payload, key)) return str(payload[key]);
  return fallback == null ? '' : String(fallback);
}

const ORDER_STATUSES = ['new', 'assigned', 'in_progress', 'on_delivery', 'done', 'cancelled'];
const PAYMENT_TYPES = ['cash', 'transfer', 'credit'];

const CAPTAIN_STATUS_FLOW = {
  new: 'in_progress',
  assigned: 'in_progress',
  in_progress: ['on_delivery', 'cancelled'],
  on_delivery: ['done', 'cancelled'],
};

function normalizeStatus(v) {
  const status = str(v).toLowerCase();
  return ORDER_STATUSES.includes(status) ? status : 'new';
}

function normalizePaymentType(v) {
  const payment = str(v).toLowerCase();
  return PAYMENT_TYPES.includes(payment) ? payment : 'cash';
}

function toOrderSalesDate(order) {
  const raw = order?.business_date || order?.created_at || order?.done_at || order?.updated_at;
  if (!raw) return '';
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return yemenDateKey(raw);
  const value = String(raw);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const isoDate = value.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoDate && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(value)) return isoDate[1];
  const d = new Date(value.includes('T') ? value : value.replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return value.slice(0, 10);
  return yemenDateKey(d);
}

function normalizeBusinessDate(value) {
  const date = str(value);
  if (!date) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error('تاريخ الطلب غير صالح');
  }
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error('تاريخ الطلب غير صالح');
  }
  return date;
}

const EXTERNAL_STORE_NAME = 'طلب خارجي';

function isExternalItem(row) {
  return Boolean(row?.is_external) || row?.store_id === '__external__';
}

function normalizeOrderItemInput(row) {
  const external = isExternalItem(row);
  return {
    store_id: external ? null : (str(row.store_id) || null),
    details: str(row.details),
    is_external: external,
    invoice_amount: num(row.invoice_amount),
  };
}

const STATUS_TIMESTAMP_COL = {
  assigned: 'assigned_at',
  in_progress: 'in_progress_at',
  on_delivery: 'on_delivery_at',
  done: 'done_at',
  cancelled: 'cancelled_at',
};

async function touchStatusTimestamp(orderId, status, existing = {}) {
  const col = STATUS_TIMESTAMP_COL[normalizeStatus(status)];
  if (!col || existing[col]) return;
  const updatedAt = isMySQL ? 'NOW()' : "datetime('now')";
  await execute(`UPDATE \`orders\` SET ${col} = ${updatedAt} WHERE id = ?`, [orderId]);
}

async function upsertCustomer(payload) {
  const customerName = str(payload.customer_name || payload.name);
  if (!customerName) throw new Error('اسم العميل مطلوب');

  const customerPhone = str(payload.customer_phone || payload.phone);
  const addressText = str(payload.address_text);
  const mapLink = str(payload.map_link);
  const updatedAt = isMySQL ? 'NOW()' : "datetime('now')";

  let customer = null;
  if (customerPhone) {
    customer = await queryOne('SELECT * FROM customers WHERE phone = ? ORDER BY created_at DESC LIMIT 1', [customerPhone]);
  }
  if (!customer) {
    customer = await queryOne('SELECT * FROM customers WHERE name = ? ORDER BY created_at DESC LIMIT 1', [customerName]);
  }

  if (!customer) {
    const id = uuid();
    await execute(
      'INSERT INTO customers (id, name, phone, address_text, map_link) VALUES (?, ?, ?, ?, ?)',
      [id, customerName, customerPhone, addressText, mapLink]
    );
    return queryOne('SELECT * FROM customers WHERE id = ?', [id]);
  }

  await execute(
    `UPDATE customers
     SET name = ?, phone = ?, address_text = ?, map_link = ?, updated_at = ${updatedAt}
     WHERE id = ?`,
    [
      customerName,
      customerPhone || customer.phone || '',
      hasField(payload, 'address_text') ? str(payload.address_text) : (customer.address_text || ''),
      hasField(payload, 'map_link') ? str(payload.map_link) : (customer.map_link || ''),
      customer.id,
    ]
  );
  return queryOne('SELECT * FROM customers WHERE id = ?', [customer.id]);
}

async function attachItems(orders) {
  if (!orders.length) return orders;
  const placeholders = orders.map(() => '?').join(', ');
  const rows = await queryAll(
    `SELECT oi.*, s.name AS finance_store_name,
           o.done_at, o.updated_at, o.created_at, o.business_date
     FROM order_items oi
     LEFT JOIN finance_stores s ON s.id = oi.store_id
     INNER JOIN \`orders\` o ON o.id = oi.order_id
     WHERE oi.order_id IN (${placeholders})
     ORDER BY oi.created_at ASC`,
    orders.map(o => o.id)
  );
  const discountsList = await getAllDiscountsCached();
  const orderDiscountCache = new Map();
  const map = new Map();
  for (const row of rows) {
    const current = map.get(row.order_id) || [];
    const isExternal = Boolean(row.is_external);
    const orderDate = row.business_date || row.created_at || row.done_at || row.updated_at;
    if (!orderDiscountCache.has(row.order_id)) {
      orderDiscountCache.set(row.order_id, pickDiscountsForDate(discountsList, orderDate));
    }
    const { storeMap } = orderDiscountCache.get(row.order_id);
    const effectiveDiscount = isExternal ? 0 : (storeMap.get(String(row.store_id)) || 0);
    const pricing = itemStorePricing(
      row.invoice_amount,
      isExternal,
      effectiveDiscount
    );
    current.push({
      id: row.id,
      store_id: row.store_id,
      store_name: isExternal ? EXTERNAL_STORE_NAME : (row.finance_store_name || row.store_name || 'بدون محل'),
      details: row.details || '',
      invoice_amount: num(row.invoice_amount),
      is_external: isExternal,
      store_discount_percent: pricing.discount_percent,
      discount_amount: pricing.discount_amount,
      net_invoice_amount: pricing.net,
    });
    map.set(row.order_id, current);
  }
  const attachmentRows = await queryAll(
    `SELECT id, order_id, file_path, file_name, mime_type, created_at
     FROM order_invoice_attachments
     WHERE order_id IN (${placeholders})
     ORDER BY created_at DESC`,
    orders.map(o => o.id)
  );
  const attachmentMap = new Map();
  for (const row of attachmentRows) {
    const current = attachmentMap.get(row.order_id) || [];
    current.push({
      id: row.id,
      file_path: row.file_path,
      file_name: row.file_name,
      mime_type: row.mime_type,
      created_at: row.created_at,
    });
    attachmentMap.set(row.order_id, current);
  }
  return orders.map((order) => {
    const items = map.get(order.id) || [];
    const orderDate = order.business_date || order.created_at || order.done_at || order.updated_at;
    const { deliveryPercent } = orderDiscountCache.get(order.id)
      || pickDiscountsForDate(discountsList, orderDate);
    const pricing = summarizeOrderPricing(items, order.delivery_fee, deliveryPercent);
    return {
      ...order,
      items,
      invoice_attachments: attachmentMap.get(order.id) || [],
      ...pricing,
    };
  });
}

function withDisplayNumbers(orders) {
  return orders.map((order, index) => ({ ...order, display_number: index + 1 }));
}

export async function listCustomers(queryText = '', { limit = 500 } = {}) {
  const q = `%${str(queryText)}%`;
  const maxRows = Math.min(Math.max(Number(limit) || 500, 1), 1000);
  const rows = await queryAll(
    `SELECT c.*,
            (SELECT COUNT(*) FROM \`orders\` o WHERE o.customer_id = c.id) AS order_count
     FROM customers c
     WHERE c.name LIKE ? OR c.phone LIKE ? OR c.address_text LIKE ?
     ORDER BY order_count DESC, c.updated_at DESC, c.created_at DESC
     LIMIT ${maxRows}`,
    [q, q, q]
  );
  return rows.map((row) => ({
    ...row,
    order_count: Number(row.order_count || 0),
  }));
}

export async function updateCustomer(customerId, payload = {}) {
  const existing = await queryOne('SELECT * FROM customers WHERE id = ?', [customerId]);
  if (!existing) throw new Error('العميل غير موجود');

  const name = str(payload.name) || existing.name;
  if (!name) throw new Error('اسم العميل مطلوب');

  const phone = hasField(payload, 'phone') ? str(payload.phone) : (existing.phone || '');
  const addressText = hasField(payload, 'address_text') ? str(payload.address_text) : (existing.address_text || '');
  const mapLink = hasField(payload, 'map_link') ? str(payload.map_link) : (existing.map_link || '');
  const updatedAt = isMySQL ? 'NOW()' : "datetime('now')";

  await execute(
    `UPDATE customers
     SET name = ?, phone = ?, address_text = ?, map_link = ?, updated_at = ${updatedAt}
     WHERE id = ?`,
    [name, phone, addressText, mapLink, customerId]
  );

  return queryOne('SELECT * FROM customers WHERE id = ?', [customerId]);
}

export async function listOrders({ status, period, date } = {}) {
  let params = [];
  let where = '';
  if (status) {
    where = 'WHERE o.status = ?';
    params.push(normalizeStatus(status));
  }
  ({ where, params } = appendOrderDateFilter(where, params, { period, date }));
  const rows = await queryAll(
    `SELECT o.*, c.name AS captain_name, c.captain_number
     FROM \`orders\` o
     LEFT JOIN captains c ON c.id = o.captain_id
     ${where}
     ORDER BY o.created_at DESC`,
    params
  );
  return attachItems(rows);
}

export async function listCaptainOrders(captainId, { status, period = 'day', date } = {}) {
  let params = [captainId];
  let where = 'WHERE o.captain_id = ?';
  if (status && status !== 'all') {
    where += ' AND o.status = ?';
    params.push(normalizeStatus(status));
  } else {
    where += " AND o.status != 'new'";
  }
  ({ where, params } = appendCaptainDateFilter(where, params, { period, date }));
  const rows = await queryAll(
    `SELECT o.*
     FROM \`orders\` o
     ${where}
     ORDER BY o.created_at DESC`,
    params
  );
  const withItems = await attachItems(rows);
  return withDisplayNumbers(withItems);
}

function orderUserFields(payload) {
  return {
    userId: str(payload.user_id) || null,
    userName: str(payload.user_name) || '',
  };
}

async function notifyCaptainOrderAssigned(captainId, { customerName, addressText } = {}) {
  if (!captainId) return;

  const captain = await queryOne('SELECT id, name, phone FROM captains WHERE id = ?', [captainId]);
  if (!captain) return;

  const body = `طلب جديد معيّن لك — العميل: ${customerName || '—'}${addressText ? ` — ${addressText}` : ''}`;
  const logId = uuid();

  await execute(
    `INSERT INTO sms_log (id, message_id, captain_id, captain_name, captain_phone, body, status, source)
     VALUES (?, NULL, ?, ?, ?, ?, 'sent', 'order')`,
    [logId, captain.id, captain.name, captain.phone || '', body]
  );
}

export async function createOrder(payload) {
  const requestedStatus = normalizeStatus(payload.status || 'new');
  const requestedCaptainId = payload.captain_id || null;
  if (requestedStatus === 'done' && !requestedCaptainId) {
    throw new Error('يجب تحديد الكابتن قبل إكمال الطلب');
  }

  const businessDate = normalizeBusinessDate(payload.business_date);
  const customer = await upsertCustomer(payload);
  const detailsRows = Array.isArray(payload.items) ? payload.items : [];
  const validItems = detailsRows
    .map((row) => normalizeOrderItemInput(row))
    .filter(row => row.details);
  if (!validItems.length) throw new Error('أدخل تفاصيل الطلب');

  const orderId = uuid();
  const orderAddress = fieldFromPayload(payload, 'address_text', customer.address_text || '');
  const orderMap = fieldFromPayload(payload, 'map_link', customer.map_link || '');
  const { userId, userName: rawUserName } = orderUserFields(payload);
  const userName = rawUserName || 'مستخدم';
  await execute(
    `INSERT INTO \`orders\`
      (id, customer_id, customer_name, customer_phone, address_text, map_link, delivery_fee, captain_id, status, payment_type, business_date,
       created_by_user_id, created_by_user_name, updated_by_user_id, updated_by_user_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      orderId,
      customer.id,
      customer.name,
      customer.phone || '',
      orderAddress,
      orderMap,
      num(payload.delivery_fee),
      requestedCaptainId,
      requestedStatus,
      normalizePaymentType(payload.payment_type),
      businessDate,
      userId,
      userName,
      userId,
      userName,
    ]
  );

  await touchStatusTimestamp(orderId, requestedStatus, {});

  for (const item of validItems) {
    const storeName = item.is_external
      ? EXTERNAL_STORE_NAME
      : (item.store_id
        ? ((await queryOne('SELECT name FROM finance_stores WHERE id = ?', [item.store_id]))?.name || 'بدون محل')
        : 'بدون محل');
    await execute(
      'INSERT INTO order_items (id, order_id, store_id, store_name, details, invoice_amount, is_external) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [uuid(), orderId, item.store_id, storeName, item.details, item.invoice_amount, item.is_external ? 1 : 0]
    );
  }

  if (payload.captain_id) {
    await notifyCaptainOrderAssigned(payload.captain_id, {
      customerName: customer.name,
      addressText: orderAddress,
    });
  }

  if (requestedStatus === 'done' && requestedCaptainId) {
    const full = await queryOne('SELECT * FROM `orders` WHERE id = ?', [orderId]);
    const [enriched] = await attachItems([full]);
    await postCompletedOrderFinance(enriched);
  }

  const rows = await listOrders({});
  return rows.find(r => r.id === orderId) || null;
}

export async function updateOrder(orderId, payload) {
  const existing = await queryOne('SELECT * FROM `orders` WHERE id = ?', [orderId]);
  if (!existing) throw new Error('الطلب غير موجود');

  const customerName = str(payload.customer_name) || existing.customer_name;
  const customerPhone = str(payload.customer_phone) || existing.customer_phone || '';
  const customer = await upsertCustomer({
    name: customerName,
    phone: customerPhone,
  });

  const orderAddress = fieldFromPayload(payload, 'address_text', existing.address_text || '');
  const orderMap = fieldFromPayload(payload, 'map_link', existing.map_link || '');
  const detailsRows = Array.isArray(payload.items) ? payload.items : null;
  const updatedAt = isMySQL ? 'NOW()' : "datetime('now')";
  const { userId, userName: rawUserName } = orderUserFields(payload);
  const nextUserName = rawUserName || existing.updated_by_user_name || existing.created_by_user_name || '';
  const nextStatus = payload.status ? normalizeStatus(payload.status) : normalizeStatus(existing.status);
  const prevCaptainId = existing.captain_id || null;
  const nextCaptainId = payload.captain_id !== undefined ? (payload.captain_id || null) : prevCaptainId;

  if (nextStatus === 'done' && !nextCaptainId) {
    throw new Error('يجب تحديد الكابتن قبل إكمال الطلب');
  }
  if (normalizeStatus(existing.status) === 'done' && existing.finance_posted_at
      && nextCaptainId !== prevCaptainId) {
    throw new Error('لا يمكن تغيير الكابتن بعد ترحيل الفاتورة المالية');
  }

  await execute(
    `UPDATE \`orders\`
     SET customer_id = ?, customer_name = ?, customer_phone = ?, address_text = ?, map_link = ?,
         delivery_fee = ?, captain_id = ?, status = ?, payment_type = ?, updated_at = ${updatedAt},
         updated_by_user_id = ?, updated_by_user_name = ?
     WHERE id = ?`,
    [
      customer.id,
      customer.name,
      customer.phone || '',
      orderAddress,
      orderMap,
      payload.delivery_fee !== undefined ? num(payload.delivery_fee) : num(existing.delivery_fee),
      nextCaptainId,
      nextStatus,
      payload.payment_type !== undefined ? normalizePaymentType(payload.payment_type) : normalizePaymentType(existing.payment_type),
      userId || existing.updated_by_user_id || existing.created_by_user_id || null,
      nextUserName,
      orderId,
    ]
  );

  if (nextStatus !== normalizeStatus(existing.status)) {
    await touchStatusTimestamp(orderId, nextStatus, existing);
  }

  if (detailsRows) {
    const validItems = detailsRows
      .map((row) => normalizeOrderItemInput(row))
      .filter(row => row.details);

    await execute('DELETE FROM order_items WHERE order_id = ?', [orderId]);
    for (const item of validItems) {
      const storeName = item.is_external
        ? EXTERNAL_STORE_NAME
        : (item.store_id
          ? ((await queryOne('SELECT name FROM finance_stores WHERE id = ?', [item.store_id]))?.name || 'بدون محل')
          : 'بدون محل');
      await execute(
        'INSERT INTO order_items (id, order_id, store_id, store_name, details, invoice_amount, is_external) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [uuid(), orderId, item.store_id, storeName, item.details, item.invoice_amount, item.is_external ? 1 : 0]
      );
    }
  }

  if (nextCaptainId && nextCaptainId !== prevCaptainId) {
    await notifyCaptainOrderAssigned(nextCaptainId, {
      customerName: customer.name,
      addressText: orderAddress,
    });
  }

  const rows = await listOrders({});
  const updated = rows.find(r => r.id === orderId) || null;

  // ترحيل أي طلب مكتمل لم يسبق ترحيله، بما في ذلك الطلبات القديمة
  // التي أُكملت أولاً ثم عُيّن لها كابتن لاحقاً.
  if (nextStatus === 'done' && nextCaptainId && !existing.finance_posted_at) {
    const full = await queryOne('SELECT * FROM `orders` WHERE id = ?', [orderId]);
    const [enriched] = await attachItems([full]);
    await postCompletedOrderFinance(enriched);
  } else if (existing.finance_posted_at && normalizeStatus(existing.status) === 'done') {
    if (existing.captain_id) {
      await reconcileCaptainDayFinance(existing.captain_id, toOrderSalesDate(existing));
    }
  }

  return updated;
}

function assertCaptainStatusTransition(currentStatus, nextStatus) {
  const current = normalizeStatus(currentStatus);
  const next = normalizeStatus(nextStatus);
  if (current === next) return next;
  const allowed = CAPTAIN_STATUS_FLOW[current];
  if (!allowed) {
    throw new Error('لا يمكن تحديث حالة هذا الطلب');
  }
  if (Array.isArray(allowed)) {
    if (!allowed.includes(next)) throw new Error('انتقال الحالة غير مسموح');
    return next;
  }
  if (allowed !== next) throw new Error('انتقال الحالة غير مسموح');
  return next;
}

export async function updateCaptainOrderStatus(captainId, orderId, input) {
  const existing = await queryOne('SELECT * FROM `orders` WHERE id = ? AND captain_id = ?', [orderId, captainId]);
  if (!existing) throw new Error('الطلب غير موجود أو غير معيّن لك');

  const nextStatus = typeof input === 'string' ? input : input?.status;
  const nextPaymentType = input && typeof input === 'object' ? input.payment_type : undefined;
  const status = assertCaptainStatusTransition(existing.status, nextStatus);
  const currentStatus = normalizeStatus(existing.status);
  const canEditPayment = ['assigned', 'in_progress', 'on_delivery'].includes(currentStatus);
  if (nextPaymentType !== undefined && !canEditPayment) {
    throw new Error('لا يمكن تعديل طريقة الدفع بعد اكتمال أو إلغاء الطلب');
  }
  const captain = await queryOne('SELECT name FROM captains WHERE id = ?', [captainId]);
  const updatedAt = isMySQL ? 'NOW()' : "datetime('now')";
  const paymentType = nextPaymentType !== undefined
    ? normalizePaymentType(nextPaymentType)
    : normalizePaymentType(existing.payment_type);
  await execute(
    `UPDATE \`orders\` SET status = ?, payment_type = ?, updated_at = ${updatedAt}, updated_by_user_id = ?, updated_by_user_name = ? WHERE id = ?`,
    [status, paymentType, captainId, captain?.name || 'كابتن', orderId]
  );

  if (status !== currentStatus) {
    await touchStatusTimestamp(orderId, status, existing);
  }

  const order = await queryOne('SELECT * FROM `orders` WHERE id = ?', [orderId]);
  const [enriched] = await attachItems([order]);

  if (status === 'done' && currentStatus !== 'done') {
    await postCompletedOrderFinance(enriched);
  }

  return enriched;
}

export async function updateCaptainOrderItems(captainId, orderId, items) {
  const existing = await queryOne('SELECT * FROM `orders` WHERE id = ? AND captain_id = ?', [orderId, captainId]);
  if (!existing) throw new Error('الطلب غير موجود أو غير معيّن لك');

  const status = normalizeStatus(existing.status);
  if (!['assigned', 'in_progress', 'on_delivery'].includes(status)) {
    throw new Error('لا يمكن تعديل الفاتورة في هذه الحالة');
  }

  const rows = Array.isArray(items) ? items : [];
  for (const row of rows) {
    const itemId = str(row.id);
    if (!itemId) continue;
    await execute(
      'UPDATE order_items SET invoice_amount = ? WHERE id = ? AND order_id = ?',
      [num(row.invoice_amount), itemId, orderId]
    );
  }

  const order = await queryOne('SELECT * FROM `orders` WHERE id = ?', [orderId]);
  const [enriched] = await attachItems([order]);
  return enriched;
}
