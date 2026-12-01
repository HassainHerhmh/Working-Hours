import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { v4 as uuid } from 'uuid';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import bcrypt from 'bcryptjs';
import * as chat from './chat.service.js';
import {
  initDb,
  queryAll,
  queryOne,
  execute,
  getDbType,
  nowExpr,
  migrateCaptainPasswordColumn,
  migrateCaptainUsernameColumn,
  migrateCaptainVisibilityColumn,
  migrateShiftPeriodColumns,
  migrateShiftReminderTable,
  migrateAttendanceTable,
  migrateCaptainGroupsAndAttendanceOverrides,
  migrateFinanceDiscountsTable,
  migrateFinanceTables,
  migrateOrdersTables,
  migrateOrderBusinessDateColumn,
  migrateOrdersUserColumns,
  migrateOrdersPaymentTypeColumn,
  migrateOrdersStatusTimestamps,
  migrateOrdersFinancePostedColumn,
  migrateOrderItemsInvoiceAmount,
  migrateOrderItemsExternalColumn,
  migrateFinanceVouchersTable,
  migrateCustomerVouchersTable,
  migrateFinanceInvoicePostingsTable,
  migrateFinanceInvoiceOrdersCountColumn,
  migrateFinanceInvoiceSalesDateColumn,
  migrateFinanceInvoicePerDate,
  migrateCaptainStoreInvoiceOrderLines,
  migrateFinanceCommissionPostingsTable,
  migrateFinanceCommissionSalesDateColumn,
  migrateFinanceCommissionPerDate,
  migrateFinanceVoucherDateColumn,
  migrateFinanceVoucherTransferColumns,
  migrateFixTransferVoucherTypes,
  migrateUsersPermissionsColumn,
  migrateOrderInvoiceAttachmentsTable,
  migrateOrderInvoiceAttachmentDataColumn,
  migrateStoredMediaColumns,
  migrateChatMessagesTable,
  migrateChatMessageAttachmentColumns,
  migrateFinanceStoreDiscountColumn,
  migrateChatMessageReadColumns,
  migrateMySQLTableCollations,
  migrateBackupConfigTable,
  toDbDateTime,
} from './database.js';
import { getUserPermissions, saveUserPermissions, resolveUserPermissions, createFullPermissions } from './permissions.js';
import * as smsGw from './smsGateway.service.js';
import * as shiftReminder from './shiftReminder.service.js';
import * as attendance from './attendance.service.js';
import * as captainGroups from './captainGroups.service.js';
import * as discounts from './discounts.service.js';
import * as finance from './finance.service.js';
import * as orders from './orders.service.js';
import * as backup from './backup.service.js';
import {
  checkPlatformLoginAllowed,
  recordPlatformLoginFailure,
  clearPlatformLoginFailures,
  clearAllPlatformLoginFailures,
  wait as loginWait,
} from './loginProtection.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3001;

const uploadsDir = path.join(__dirname, 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

const allowedOriginPatterns = [
  /^https:\/\/([a-z0-9-]+\.)*vercel\.app$/i,
  /^http:\/\/localhost(:\d+)?$/,
  /^http:\/\/127\.0\.0\.1(:\d+)?$/,
  /^https:\/\/([a-z0-9-]+\.)*hostingersite\.com$/i,
];

function resolveCorsOrigin(origin) {
  if (!origin) return true;
  if (allowedOriginPatterns.some((pattern) => pattern.test(origin))) return origin;
  return true;
}


app.use(cors({
  origin: true,
  methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Branch-Id'],
  optionsSuccessStatus: 204,
}));

app.options(/.*/, cors());
app.use(express.json());
app.use('/uploads', express.static(uploadsDir));

const storage = multer.diskStorage({
  destination: uploadsDir,
  filename: (_, file, cb) => cb(null, `${uuid()}${path.extname(file.originalname)}`)
});
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 } });

function readUploadedFileBuffer(file) {
  if (!file?.path) return null;
  try {
    return fs.readFileSync(file.path);
  } finally {
    try {
      fs.unlinkSync(file.path);
    } catch {
      // ignore temp file cleanup errors
    }
  }
}

function invoiceAttachmentPublicPath(id) {
  return `/api/attachments/invoices/${id}`;
}

function userPhotoPublicPath(id) {
  return `/api/attachments/users/${id}`;
}

function captainPhotoPublicPath(id) {
  return `/api/attachments/captains/${id}`;
}

function chatAttachmentPublicPath(id) {
  return `/api/attachments/chat/${id}`;
}

function guessMimeFromPath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const map = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.pdf': 'application/pdf',
  };
  return map[ext] || 'application/octet-stream';
}

function sendStoredFile(res, row, { dataKey, mimeKey, nameKey, pathKey }) {
  const data = row?.[dataKey];
  if (data) {
    res.setHeader('Content-Type', row[mimeKey] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    const fileName = row[nameKey];
    if (fileName) {
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(fileName)}"`);
    }
    return res.send(data);
  }

  const rel = String(row?.[pathKey] || '').replace(/^\/+/, '');
  const absPath = path.join(__dirname, rel);
  if (fs.existsSync(absPath)) {
    return res.sendFile(absPath);
  }
  return res.status(404).json({ error: 'الملف غير موجود' });
}

async function backfillOrderInvoiceAttachmentData() {
  const rows = await queryAll(
    'SELECT id, file_path FROM order_invoice_attachments WHERE file_data IS NULL'
  );
  for (const row of rows) {
    const currentPath = String(row.file_path || '');
    if (currentPath.startsWith('/api/attachments/invoices/')) continue;
    const rel = currentPath.replace(/^\/+/, '');
    const absPath = path.join(__dirname, rel);
    if (!fs.existsSync(absPath)) continue;
    const file_data = fs.readFileSync(absPath);
    await execute(
      'UPDATE order_invoice_attachments SET file_data = ?, file_path = ? WHERE id = ?',
      [file_data, invoiceAttachmentPublicPath(row.id), row.id]
    );
  }
}

async function backfillProfilePhotos(table, publicPathFn) {
  const rows = await queryAll(
    `SELECT id, photo FROM ${table} WHERE photo_data IS NULL AND photo IS NOT NULL AND photo != ''`
  );
  for (const row of rows) {
    const currentPath = String(row.photo || '');
    if (currentPath.startsWith('/api/attachments/')) continue;
    const rel = currentPath.replace(/^\/+/, '');
    const absPath = path.join(__dirname, rel);
    if (!fs.existsSync(absPath)) continue;
    const photo_data = fs.readFileSync(absPath);
    await execute(
      `UPDATE ${table} SET photo = ?, photo_data = ?, photo_mime = ? WHERE id = ?`,
      [publicPathFn(row.id), photo_data, guessMimeFromPath(currentPath), row.id]
    );
  }
}

async function backfillChatAttachmentData() {
  const rows = await queryAll(
    `SELECT id, attachment_path, attachment_mime
     FROM chat_messages
     WHERE attachment_data IS NULL
       AND attachment_path IS NOT NULL
       AND attachment_path != ''`
  );
  for (const row of rows) {
    const currentPath = String(row.attachment_path || '');
    if (currentPath.startsWith('/api/attachments/chat/')) continue;
    const rel = currentPath.replace(/^\/+/, '');
    const absPath = path.join(__dirname, rel);
    if (!fs.existsSync(absPath)) continue;
    const attachment_data = fs.readFileSync(absPath);
    await execute(
      'UPDATE chat_messages SET attachment_data = ?, attachment_path = ? WHERE id = ?',
      [attachment_data, chatAttachmentPublicPath(row.id), row.id]
    );
  }
}

async function backfillStoredMediaData() {
  await backfillProfilePhotos('users', userPhotoPublicPath);
  await backfillProfilePhotos('captains', captainPhotoPublicPath);
  await backfillChatAttachmentData();
}

function requireGatewayAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token || token !== smsGw.getGatewayToken()) {
    return res.status(401).json({ message: 'رمز بوابة SMS غير صالح' });
  }
  next();
}

const DAYS = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

function formatBreakDuration(totalMinutes) {
  const minutes = Math.max(0, Number(totalMinutes) || 0);
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours && mins) return `${hours}س ${mins}د`;
  if (hours) return `${hours}س`;
  return `${mins}د`;
}

function normalizeTime(t) {
  if (!t || typeof t !== 'string') return '';
  const m = t.trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return t;
  return `${String(Number(m[1])).padStart(2, '0')}:${m[2]}`;
}

function enrichShift(shift) {
  if (!shift) return null;
  const period_count = Number(shift.period_count) === 1 ? 1 : 2;
  const period1_start = normalizeTime(shift.start_time);
  const period1_end = normalizeTime(shift.period1_end || '12:00');
  const break_minutes = Number(
    shift.break_minutes ?? Math.round(Number(shift.break_hours ?? 2) * 60)
  );
  const break_hours = Math.floor(break_minutes / 60);
  const break_mins = break_minutes % 60;
  const period2_start = normalizeTime(shift.period2_start || '14:00');
  const period2_end = normalizeTime(shift.end_time);
  const breakLabel = formatBreakDuration(break_minutes);
  const schedule_label = period_count === 1
    ? `${period1_start}–${period2_end}`
    : `${period1_start}–${period1_end} | راحة ${breakLabel} | ${period2_start}–${period2_end}`;
  return {
    ...shift,
    period_count,
    period1_start,
    period1_end: period_count === 1 ? period2_end : period1_end,
    break_minutes,
    break_hours,
    break_mins,
    period2_start,
    period2_end,
    break_label: breakLabel,
    schedule_label
  };
}

function isUniqueError(e) {
  return e.message?.includes('UNIQUE') || e.code === 'ER_DUP_ENTRY' || e.errno === 1062;
}

function sanitizeCaptain(captain) {
  if (!captain) return null;
  const { password_hash, photo_data, photo_mime, ...safe } = captain;
  return safe;
}

function sanitizeUser(user) {
  if (!user) return null;
  const { password_hash, photo_data, photo_mime, ...safe } = user;
  return {
    ...safe,
    permissions: resolveUserPermissions(safe),
  };
}

function sanitizeChatMessage(message) {
  if (!message) return null;
  const { attachment_data, ...safe } = message;
  return safe;
}

async function ensureCaptainPasswords() {
  const rows = await queryAll("SELECT id FROM captains WHERE password_hash IS NULL OR password_hash = ''");
  if (!rows.length) return;
  const hash = bcrypt.hashSync('123456', 10);
  for (const row of rows) {
    await execute('UPDATE captains SET password_hash = ? WHERE id = ?', [hash, row.id]);
  }
}

async function seedIfEmpty() {
  /*
    // تم إلغاء تفعيل دوال الـ Migration والإنشاء التلقائي لتجنب مشاكل الصلاحيات CREATE/ALTER
    await migrateCaptainPasswordColumn();
    await migrateCaptainUsernameColumn();
    await migrateCaptainVisibilityColumn();
    await migrateShiftPeriodColumns();
    await migrateShiftReminderTable();
    await migrateAttendanceTable();
    await migrateCaptainGroupsAndAttendanceOverrides();
    await migrateFinanceDiscountsTable();
    await migrateFinanceTables();
    await migrateOrdersTables();
    await migrateOrderBusinessDateColumn();
    await migrateOrdersUserColumns();
    await migrateOrdersPaymentTypeColumn();
    await migrateOrdersStatusTimestamps();
    await migrateOrdersFinancePostedColumn();
    await migrateOrderItemsInvoiceAmount();
    await migrateOrderItemsExternalColumn();
    await migrateFinanceVouchersTable();
    await migrateFinanceInvoicePostingsTable();
    await migrateFinanceInvoiceOrdersCountColumn();
    await migrateFinanceInvoiceSalesDateColumn();
    await migrateCaptainStoreInvoiceOrderLines();
    await migrateFinanceInvoicePerDate();
    await migrateFinanceCommissionPostingsTable();
    await migrateFinanceCommissionSalesDateColumn();
    await migrateFinanceCommissionPerDate();
    await migrateFinanceVoucherDateColumn();
    await migrateFinanceVoucherTransferColumns();
    await migrateFixTransferVoucherTypes();
    await migrateUsersPermissionsColumn();
    await migrateOrderInvoiceAttachmentsTable();
    await migrateOrderInvoiceAttachmentDataColumn();
    await migrateChatMessagesTable();
    await migrateChatMessageAttachmentColumns();
    await migrateStoredMediaColumns();
    await backfillOrderInvoiceAttachmentData();
    await backfillStoredMediaData();
    await migrateFinanceStoreDiscountColumn();
    await migrateChatMessageReadColumns();
    await migrateMySQLTableCollations();
    await migrateBackupConfigTable();
  */

  const captainCount = Number((await queryOne('SELECT COUNT(*) as c FROM captains')).c);
  if (captainCount === 0) {
    const captains = [
      { name: 'أحمد محمد', phone: '967771234567', captain_number: 'C001', username: 'c001' },
      { name: 'خالد علي', phone: '967772345678', captain_number: 'C002', username: 'c002' },
      { name: 'سعد يوسف', phone: '967773456789', captain_number: 'C003', username: 'c003' }
    ];
    const defaultHash = bcrypt.hashSync('123456', 10);

    for (const c of captains) {
      const id = uuid();
      await execute(
        'INSERT INTO captains (id, name, phone, captain_number, username, password_hash) VALUES (?, ?, ?, ?, ?, ?)',
        [id, c.name, c.phone, c.captain_number, c.username, defaultHash]
      );
      for (let day = 0; day <= 4; day++) {
        await execute(
          'INSERT INTO shifts (id, captain_id, day_of_week, start_time, end_time, period1_end, break_hours, break_minutes, period2_start, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [uuid(), id, day, '08:00', '17:00', '12:00', 2, 120, '14:00', 1]
        );
      }
    }
  }

  const userCount = Number((await queryOne('SELECT COUNT(*) as c FROM users')).c);
  if (userCount === 0) {
    const hash = bcrypt.hashSync('admin123', 10);
    await execute(`
      INSERT INTO users (id, name, email, phone, role, status, password_hash, permissions)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, [uuid(), 'المدير', 'admin@ebham.com', '967770000000', 'admin', 'active', hash, JSON.stringify(createFullPermissions())]);
  }
  await ensureCaptainPasswords();
}

// ─── Users ──────────────────────────────────────────────────

app.get('/api/users', async (_, res) => {
  const users = await queryAll('SELECT * FROM users ORDER BY created_at DESC');
  res.json(users.map(sanitizeUser));
});

app.post('/api/users', upload.single('photo'), async (req, res) => {
  const { name, email, phone, role, password } = req.body;
  if (!name || !password) {
    return res.status(400).json({ error: 'الاسم وكلمة المرور مطلوبة' });
  }
  const id = uuid();
  const hash = bcrypt.hashSync(password, 10);
  let photo = '';
  let photo_data = null;
  let photo_mime = null;
  if (req.file) {
    photo_data = readUploadedFileBuffer(req.file);
    photo = userPhotoPublicPath(id);
    photo_mime = req.file.mimetype || guessMimeFromPath(req.file.originalname);
  }
  try {
    await execute(`
      INSERT INTO users (id, name, email, phone, role, photo, photo_data, photo_mime, password_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [id, name, email || null, phone || null, role || 'employee', photo, photo_data, photo_mime, hash]);
    res.status(201).json(sanitizeUser(await queryOne('SELECT * FROM users WHERE id = ?', [id])));
  } catch (e) {
    if (isUniqueError(e)) {
      return res.status(409).json({ error: 'البريد الإلكتروني مستخدم مسبقاً' });
    }
    throw e;
  }
});

app.put('/api/users/:id', upload.single('photo'), async (req, res) => {
  const existing = await queryOne('SELECT * FROM users WHERE id = ?', [req.params.id]);
  if (!existing) return res.status(404).json({ error: 'المستخدم غير موجود' });

  const { name, email, phone, role, status, password } = req.body;
  let photo = existing.photo;
  let photo_data = existing.photo_data ?? null;
  let photo_mime = existing.photo_mime ?? null;
  if (req.file) {
    photo_data = readUploadedFileBuffer(req.file);
    photo = userPhotoPublicPath(existing.id);
    photo_mime = req.file.mimetype || guessMimeFromPath(req.file.originalname);
  }
  const hash = password ? bcrypt.hashSync(password, 10) : existing.password_hash;

  try {
    await execute(`
      UPDATE users SET name = ?, email = ?, phone = ?, role = ?, status = ?, photo = ?, photo_data = ?, photo_mime = ?, password_hash = ?
      WHERE id = ?
    `, [
      name ?? existing.name,
      email !== undefined ? (email || null) : existing.email,
      phone !== undefined ? (phone || null) : existing.phone,
      role ?? existing.role,
      status ?? existing.status,
      photo,
      photo_data,
      photo_mime,
      hash,
      req.params.id
    ]);
    res.json(sanitizeUser(await queryOne('SELECT * FROM users WHERE id = ?', [req.params.id])));
  } catch (e) {
    if (isUniqueError(e)) {
      return res.status(409).json({ error: 'البريد الإلكتروني مستخدم مسبقاً' });
    }
    throw e;
  }
});

app.patch('/api/users/:id/status', async (req, res) => {
  const existing = await queryOne('SELECT * FROM users WHERE id = ?', [req.params.id]);
  if (!existing) return res.status(404).json({ error: 'المستخدم غير موجود' });
  const status = existing.status === 'active' ? 'inactive' : 'active';
  await execute('UPDATE users SET status = ? WHERE id = ?', [status, req.params.id]);
  res.json(sanitizeUser(await queryOne('SELECT * FROM users WHERE id = ?', [req.params.id])));
});

app.patch('/api/users/:id/reset-password', async (req, res) => {
  const existing = await queryOne('SELECT * FROM users WHERE id = ?', [req.params.id]);
  if (!existing) return res.status(404).json({ error: 'المستخدم غير موجود' });
  const { password } = req.body;
  if (!password || String(password).length < 6) {
    return res.status(400).json({ error: 'كلمة المرور يجب أن تكون 6 أحرف على الأقل' });
  }
  const hash = bcrypt.hashSync(password, 10);
  await execute('UPDATE users SET password_hash = ? WHERE id = ?', [hash, req.params.id]);
  res.json({ ok: true, message: 'تم إعادة تعيين كلمة المرور' });
});

app.delete('/api/users/:id', async (req, res) => {
  await execute('DELETE FROM users WHERE id = ?', [req.params.id]);
  res.json({ ok: true });
});

app.get('/api/users/:id/permissions', async (req, res) => {
  try {
    res.json({ success: true, ...(await getUserPermissions(req.params.id, queryOne)) });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

app.put('/api/users/:id/permissions', async (req, res) => {
  try {
    const result = await saveUserPermissions(req.params.id, req.body || {}, { queryOne, execute });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─── Captains ───────────────────────────────────────────────

app.get('/api/captain-groups', async (_, res) => {
  res.json(await captainGroups.listCaptainGroups());
});

app.post('/api/captain-groups', async (req, res) => {
  try {
    const group = await captainGroups.createCaptainGroup(req.body?.name);
    res.status(201).json(group);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/captain-groups/:id', async (req, res) => {
  try {
    res.json(await captainGroups.updateCaptainGroup(req.params.id, req.body?.name));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/captain-groups/:id', async (req, res) => {
  try {
    res.json(await captainGroups.deleteCaptainGroup(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/captains', async (_, res) => {
  const captains = await queryAll(`
    SELECT c.*, g.name AS group_name
    FROM captains c
    LEFT JOIN captain_groups g ON g.id = c.group_id
    ORDER BY c.created_at DESC
  `);
  const balances = await finance.getCaptainBalancesMap();
  res.json(captains.map(captain => ({
    ...sanitizeCaptain(captain),
    group_id: captain.group_id || null,
    group_name: captain.group_name || '',
    balance: Number(balances[captain.id] || 0),
  })));
});

app.patch('/api/captains/:id/visibility', async (req, res) => {
  const captain = await queryOne(
    'SELECT id, is_visible FROM captains WHERE id = ?',
    [req.params.id]
  );

  if (!captain) {
    return res.status(404).json({ error: 'الكابتن غير موجود' });
  }

  const nextVisibility = Number(captain.is_visible) === 0 ? 1 : 0;

  await execute(
    'UPDATE captains SET is_visible = ? WHERE id = ?',
    [nextVisibility, req.params.id]
  );

  const updated = await queryOne(
    'SELECT * FROM captains WHERE id = ?',
    [req.params.id]
  );

  res.json(sanitizeCaptain(updated));
});

app.get('/api/captains/:id', async (req, res) => {
  const captain = await queryOne('SELECT * FROM captains WHERE id = ?', [req.params.id]);
  if (!captain) return res.status(404).json({ error: 'الكابتن غير موجود' });
  res.json(sanitizeCaptain(captain));
});

app.post('/api/captains', upload.single('photo'), async (req, res) => {
  const { name, phone, captain_number, username, password, group_id } = req.body;
  if (!name || !phone || !captain_number || !username) {
    return res.status(400).json({ error: 'الاسم والهاتف ورقم الكابتن واسم المستخدم مطلوبة' });
  }
  const id = uuid();
  const hash = bcrypt.hashSync(password || '123456', 10);
  const normalizedUsername = String(username).trim().toLowerCase();
  const normalizedGroupId = String(group_id || '').trim() || null;
  let photo = '';
  let photo_data = null;
  let photo_mime = null;
  if (req.file) {
    photo_data = readUploadedFileBuffer(req.file);
    photo = captainPhotoPublicPath(id);
    photo_mime = req.file.mimetype || guessMimeFromPath(req.file.originalname);
  }
  try {
    await execute(
      'INSERT INTO captains (id, name, phone, captain_number, username, photo, photo_data, photo_mime, password_hash, group_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, name, phone, captain_number, normalizedUsername, photo, photo_data, photo_mime, hash, normalizedGroupId]
    );
    res.status(201).json(sanitizeCaptain(await queryOne('SELECT * FROM captains WHERE id = ?', [id])));
  } catch (e) {
    if (isUniqueError(e)) {
      return res.status(409).json({ error: 'رقم الهاتف أو رقم الكابتن أو اسم المستخدم مستخدم مسبقاً' });
    }
    throw e;
  }
});

app.put('/api/captains/:id', upload.single('photo'), async (req, res) => {
  const existing = await queryOne('SELECT * FROM captains WHERE id = ?', [req.params.id]);
  if (!existing) return res.status(404).json({ error: 'الكابتن غير موجود' });

  const { name, phone, captain_number, username, password, group_id } = req.body;
  let photo = existing.photo;
  let photo_data = existing.photo_data ?? null;
  let photo_mime = existing.photo_mime ?? null;
  if (req.file) {
    photo_data = readUploadedFileBuffer(req.file);
    photo = captainPhotoPublicPath(existing.id);
    photo_mime = req.file.mimetype || guessMimeFromPath(req.file.originalname);
  }
  const hash = password ? bcrypt.hashSync(password, 10) : existing.password_hash;
  const normalizedUsername = username
    ? String(username).trim().toLowerCase()
    : existing.username;
  const normalizedGroupId = group_id !== undefined
    ? (String(group_id || '').trim() || null)
    : (existing.group_id || null);

  try {
    await execute(
      'UPDATE captains SET name = ?, phone = ?, captain_number = ?, username = ?, photo = ?, photo_data = ?, photo_mime = ?, password_hash = ?, group_id = ? WHERE id = ?',
      [
        name || existing.name,
        phone || existing.phone,
        captain_number || existing.captain_number,
        normalizedUsername,
        photo,
        photo_data,
        photo_mime,
        hash,
        normalizedGroupId,
        req.params.id
      ]
    );
    res.json(sanitizeCaptain(await queryOne('SELECT * FROM captains WHERE id = ?', [req.params.id])));
  } catch (e) {
    if (isUniqueError(e)) {
      return res.status(409).json({ error: 'رقم الهاتف أو رقم الكابتن أو اسم المستخدم مستخدم مسبقاً' });
    }
    throw e;
  }
});

app.delete('/api/captains/:id', async (req, res) => {
  await execute('DELETE FROM captains WHERE id = ?', [req.params.id]);
  res.json({ ok: true });
});

app.patch('/api/captains/:id/reset-password', async (req, res) => {
  const existing = await queryOne('SELECT * FROM captains WHERE id = ?', [req.params.id]);
  if (!existing) return res.status(404).json({ error: 'الكابتن غير موجود' });
  const { password } = req.body;
  if (!password || String(password).length < 6) {
    return res.status(400).json({ error: 'كلمة المرور يجب أن تكون 6 أحرف على الأقل' });
  }
  const hash = bcrypt.hashSync(password, 10);
  await execute('UPDATE captains SET password_hash = ? WHERE id = ?', [hash, req.params.id]);
  res.json({ ok: true, message: 'تم إعادة تعيين كلمة المرور' });
});

// ─── Shifts ─────────────────────────────────────────────────

app.get('/api/shifts', async (req, res) => {
  const { captain_id } = req.query;
  let shifts;
  if (captain_id) {
    shifts = await queryAll('SELECT * FROM shifts WHERE captain_id = ? ORDER BY day_of_week', [captain_id]);
  } else {
    shifts = await queryAll(`
      SELECT s.*, c.name as captain_name, c.captain_number
      FROM shifts s JOIN captains c ON c.id = s.captain_id
      ORDER BY c.name, s.day_of_week
    `);
  }
  res.json(shifts.map(s => enrichShift({ ...s, day_name: DAYS[s.day_of_week] })));
});

app.put('/api/shifts/captain/:captainId', async (req, res) => {
  const { shifts } = req.body;
  if (!Array.isArray(shifts)) return res.status(400).json({ error: 'بيانات الدوام غير صالحة' });

  const captain = await queryOne('SELECT id FROM captains WHERE id = ?', [req.params.captainId]);
  if (!captain) return res.status(404).json({ error: 'الكابتن غير موجود' });

  await execute('DELETE FROM shifts WHERE captain_id = ?', [req.params.captainId]);
  for (const s of shifts) {
    if (s.is_active !== false) {
      const period1_start = s.period1_start || s.start_time || '08:00';
      const period1_end = s.period1_end || '12:00';
      const period_count = Number(s.period_count) === 1 ? 1 : 2;
      const break_minutes = period_count === 1 ? 0 : (
        s.break_minutes != null
          ? Number(s.break_minutes)
          : Math.round(Number(s.break_hours ?? 2) * 60) + Number(s.break_mins ?? 0)
      );
      const period2_start = s.period2_start || '14:00';
      const period2_end = period_count === 1
        ? (s.period1_end || s.end_time || '17:00')
        : (s.period2_end || s.end_time || '17:00');
      const end_time = period2_end;
      await execute(
        'INSERT INTO shifts (id, captain_id, day_of_week, start_time, end_time, period1_end, break_hours, break_minutes, period2_start, period_count, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          uuid(), req.params.captainId, s.day_of_week,
          period1_start, end_time,
          period_count === 1 ? end_time : period1_end,
          break_minutes / 60, break_minutes, period2_start, period_count, 1
        ]
      );
    }
  }

  const result = await queryAll('SELECT * FROM shifts WHERE captain_id = ? ORDER BY day_of_week', [req.params.captainId]);
  res.json(result.map(s => enrichShift({ ...s, day_name: DAYS[s.day_of_week] })));
});

// ─── SMS Messages ───────────────────────────────────────────

app.get('/api/sms/messages', async (_, res) => {
  const messages = await queryAll(`
    SELECT m.*, c.name as captain_name, c.phone as captain_phone
    FROM sms_messages m
    LEFT JOIN captains c ON c.id = m.captain_id
    ORDER BY m.created_at DESC
  `);
  res.json(messages);
});

app.post('/api/sms/messages', async (req, res) => {
  const { title, body, captain_id, scheduled_at, repeat_type } = req.body;
  if (!title || !body || !scheduled_at) {
    return res.status(400).json({ error: 'العنوان والنص ووقت الإرسال مطلوبة' });
  }
  const id = uuid();
  await execute(`
    INSERT INTO sms_messages (id, title, body, captain_id, scheduled_at, repeat_type)
    VALUES (?, ?, ?, ?, ?, ?)
  `, [id, title, body, captain_id || null, toDbDateTime(scheduled_at), repeat_type || 'once']);

  res.status(201).json(await queryOne('SELECT * FROM sms_messages WHERE id = ?', [id]));
});

app.put('/api/sms/messages/:id', async (req, res) => {
  const existing = await queryOne('SELECT * FROM sms_messages WHERE id = ?', [req.params.id]);
  if (!existing) return res.status(404).json({ error: 'الرسالة غير موجودة' });

  const { title, body, captain_id, scheduled_at, repeat_type, is_active } = req.body;
  await execute(`
    UPDATE sms_messages SET title = ?, body = ?, captain_id = ?, scheduled_at = ?,
    repeat_type = ?, is_active = ? WHERE id = ?
  `, [
    title ?? existing.title,
    body ?? existing.body,
    captain_id !== undefined ? (captain_id || null) : existing.captain_id,
    scheduled_at !== undefined ? toDbDateTime(scheduled_at) : toDbDateTime(existing.scheduled_at),
    repeat_type ?? existing.repeat_type,
    is_active ?? existing.is_active,
    req.params.id
  ]);
  res.json(await queryOne('SELECT * FROM sms_messages WHERE id = ?', [req.params.id]));
});

app.delete('/api/sms/messages/:id', async (req, res) => {
  await execute('DELETE FROM sms_messages WHERE id = ?', [req.params.id]);
  res.json({ ok: true });
});

app.get('/api/sms/shift-reminder', async (_, res) => {
  res.json(await shiftReminder.getShiftReminderConfig());
});

app.put('/api/sms/shift-reminder', async (req, res) => {
  const { send_time, body_work, body_off, is_active } = req.body;
  const saved = await shiftReminder.saveShiftReminderConfig({
    send_time, body_work, body_off, is_active,
  });
  res.json(saved);
});

app.post('/api/sms/shift-reminder/test', async (_, res) => {
  const config = await shiftReminder.getShiftReminderConfig();
  const captains = await queryAll('SELECT * FROM captains LIMIT 1');
  if (!captains.length) return res.status(400).json({ error: 'لا يوجد كباتن' });
  const captain = captains[0];
  const tomorrow = shiftReminder.getYemenNow();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const shift = await queryOne(
    'SELECT * FROM shifts WHERE captain_id = ? AND day_of_week = ? AND is_active = 1',
    [captain.id, tomorrow.getDay()]
  );
  const preview = shiftReminder.buildTomorrowMessage(captain, shift, config);
  res.json({ preview, captain: captain.name, hasShift: Boolean(shift) });
});

app.post('/api/sms/shift-reminder/send-now', async (req, res) => {
  try {
    const { body_work, body_off } = req.body || {};
    const result = await shiftReminder.sendShiftRemindersNow({ body_work, body_off });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─── SMS Log & Simulator ────────────────────────────────────

app.get('/api/sms/log', async (req, res) => {
  const { limit = 50 } = req.query;
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const logs = await queryAll(`SELECT * FROM sms_log ORDER BY sent_at DESC LIMIT ${safeLimit}`);
  res.json(logs);
});

app.post('/api/sms/send-now', async (req, res) => {
  const { message_id, captain_id, body } = req.body;

  if (message_id) {
    const msg = await queryOne('SELECT * FROM sms_messages WHERE id = ?', [message_id]);
    if (!msg) return res.status(404).json({ error: 'الرسالة غير موجودة' });

    const queued = await smsGw.queueMessageToCaptains(msg);
    await execute(`UPDATE sms_messages SET last_sent_at = ${nowExpr()} WHERE id = ?`, [msg.id]);
    return res.json({ queued: queued.length, messages: queued });
  }

  if (captain_id && body) {
    const captain = await queryOne('SELECT * FROM captains WHERE id = ?', [captain_id]);
    if (!captain) return res.status(404).json({ error: 'الكابتن غير موجود' });
    const queued = await smsGw.queueSms({
      recipientPhone: captain.phone,
      message: body,
      captainId: captain.id,
      captainName: captain.name,
      smsType: 'shift'
    });
    return res.json({ queued: 1, message: queued });
  }

  res.status(400).json({ error: 'حدد message_id أو captain_id + body' });
});

app.get('/api/sms/gateway-status', async (_, res) => {
  res.json({ stats: await smsGw.getGatewayStats(), tokenConfigured: Boolean(smsGw.getGatewayToken()) });
});

// ─── SMS Gateway (بوابة الإرسال) ───────────────────────────

app.get('/api/sms-gateway/stats', requireGatewayAuth, async (_, res) => {
  await smsGw.touchGatewayHeartbeat();
  res.json({ stats: await smsGw.getGatewayStats() });
});

app.get('/api/sms-gateway/pending', requireGatewayAuth, async (req, res) => {
  await smsGw.touchGatewayHeartbeat();
  const messages = await smsGw.getPendingSms(req.query.limit);
  res.json({ messages });
});

app.post('/api/sms-gateway/:id/sent', requireGatewayAuth, async (req, res) => {
  const row = await smsGw.markSmsSent(req.params.id);
  if (!row) return res.status(404).json({ message: 'الرسالة غير موجودة' });
  res.json({ ok: true, message: row });
});

app.post('/api/sms-gateway/:id/failed', requireGatewayAuth, async (req, res) => {
  const row = await smsGw.markSmsFailed(req.params.id, req.body?.error);
  if (!row) return res.status(404).json({ message: 'الرسالة غير موجودة' });
  res.json({ ok: true, message: row });
});

app.get('/api/sms/simulator/inbox/:captainId', async (req, res) => {
  const logs = await queryAll(`
    SELECT * FROM sms_log WHERE captain_id = ? ORDER BY sent_at DESC LIMIT 30
  `, [req.params.captainId]);
  res.json(logs);
});

// ─── Platform Admin Login ───────────────────────────────────

app.post('/api/platform-auth/unlock', (req, res) => {
  const token = String(req.body?.token || req.headers['x-unlock-token'] || '');
  const expected = String(process.env.LOGIN_UNLOCK_TOKEN || 'captain-unlock-2026');
  if (!token || token !== expected) {
    return res.status(403).json({ error: 'رمز فك الحظر غير صحيح' });
  }
  clearAllPlatformLoginFailures();
  res.json({ ok: true });
});

app.post('/api/platform-auth/login', async (req, res) => {
  const { username, password, website } = req.body || {};
  if (website) {
    return res.status(400).json({ error: 'البريد الإلكتروني أو رقم الهاتف أو كلمة المرور غير صحيحة' });
  }
  if (!username || !password) {
    return res.status(400).json({ error: 'البريد الإلكتروني أو رقم الهاتف وكلمة المرور مطلوبة' });
  }
  if (String(password).length > 128) {
    return res.status(400).json({ error: 'البريد الإلكتروني أو رقم الهاتف أو كلمة المرور غير صحيحة' });
  }

  const guard = checkPlatformLoginAllowed(req, username);
  if (!guard.allowed) {
    return res.status(429).json({
      error: 'تم تجاوز عدد محاولات الدخول. حاول لاحقاً.',
      retry_after: guard.retryAfter,
    });
  }

  const key = String(username).trim();
  const user = await queryOne(
    'SELECT * FROM users WHERE email = ? OR phone = ?',
    [key, key]
  );

  const invalidCredentials = async () => {
    recordPlatformLoginFailure(req, username);
    await loginWait(guard.delayMs || 800);
    return res.status(401).json({ error: 'البريد الإلكتروني أو رقم الهاتف أو كلمة المرور غير صحيحة' });
  };

  if (!user || !user.password_hash) {
    return invalidCredentials();
  }
  if (user.status !== 'active') {
    recordPlatformLoginFailure(req, username);
    await loginWait(guard.delayMs || 800);
    return res.status(403).json({ error: 'الحساب معطّل — تواصل مع المدير' });
  }
  if (!bcrypt.compareSync(password, user.password_hash)) {
    return invalidCredentials();
  }

  clearPlatformLoginFailures(req, username);
  res.json({ user: sanitizeUser(user), token: user.id });
});

// ─── Captain App Login (simple phone lookup) ────────────────

app.post('/api/captain-auth/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'اسم المستخدم وكلمة المرور مطلوبة' });
  }
  const key = String(username).trim().toLowerCase();
  const captain = await queryOne(
    'SELECT * FROM captains WHERE username = ?',
    [key]
  );
  if (!captain || !captain.password_hash) {
    return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
  }
  if (!bcrypt.compareSync(password, captain.password_hash)) {
    return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
  }
  res.json({ captain: sanitizeCaptain(captain), token: captain.id });
});

app.get('/api/captain-auth/me/:id', async (req, res) => {
  const captain = await queryOne('SELECT * FROM captains WHERE id = ?', [req.params.id]);
  if (!captain) return res.status(404).json({ error: 'غير موجود' });

  const shifts = (await queryAll('SELECT * FROM shifts WHERE captain_id = ? AND is_active = 1 ORDER BY day_of_week', [captain.id]))
    .map(s => enrichShift({ ...s, day_name: DAYS[s.day_of_week] }));

  const today = new Date().getDay();
  const todayShift = shifts.find(s => s.day_of_week === today);
  const attendanceStatus = await attendance.getCheckInStatus(captain.id);

  res.json({
    captain: sanitizeCaptain(captain),
    shifts,
    todayShift,
    todayName: DAYS[today],
    attendance: attendanceStatus,
  });
});

// ─── Finance ────────────────────────────────────────────────

app.get('/api/finance/config', async (_, res) => {
  res.json(await finance.getFinanceConfig());
});

app.put('/api/finance/config', async (req, res) => {
  try {
    res.json(await finance.saveFinanceConfig(req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/finance/stores', async (_, res) => {
  res.json(await finance.listStores());
});

app.post('/api/finance/stores', async (req, res) => {
  try {
    const store = await finance.createStore(req.body.name);
    res.status(201).json(store);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/finance/discounts', async (_, res) => {
  res.json(await discounts.listDiscounts());
});

app.post('/api/finance/discounts', async (req, res) => {
  try {
    res.status(201).json(await discounts.createDiscount(req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/finance/discounts/:id', async (req, res) => {
  try {
    res.json(await discounts.updateDiscount(req.params.id, req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/finance/discounts/:id', async (req, res) => {
  try {
    res.json(await discounts.deleteDiscount(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/finance/stores/:id', async (req, res) => {
  try {
    res.json(await finance.updateStore(req.params.id, req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/finance/stores/:id', async (req, res) => {
  await finance.deleteStore(req.params.id);
  res.json({ ok: true });
});

app.get('/api/finance/captain/:captainId', async (req, res) => {
  try {
    const { period, date, from, to, sales_date } = req.query;
    res.json(await finance.getCaptainFinance(req.params.captainId, { period, date, from, to, sales_date }));
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

app.put('/api/finance/captain/:captainId', async (req, res) => {
  try {
    res.json(await finance.saveCaptainFinance(req.params.captainId, req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/finance/vouchers', async (req, res) => {
  res.json(await finance.listAllVouchers(req.query.captain_id || undefined));
});

app.get('/api/finance/captain/:captainId/vouchers', async (req, res) => {
  res.json(await finance.listCaptainVouchers(req.params.captainId));
});

app.post('/api/finance/captain/:captainId/vouchers', async (req, res) => {
  try {
    const voucher = await finance.createVoucher(req.params.captainId, req.body);
    res.status(201).json(voucher);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/finance/vouchers/:id', async (req, res) => {
  await finance.deleteVoucher(req.params.id);
  res.json({ ok: true });
});

app.put('/api/finance/vouchers/:id', async (req, res) => {
  try {
    res.json(await finance.updateVoucher(req.params.id, req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/finance/transfer-vouchers', async (req, res) => {
  try {
    const transfer = await finance.createTransferVoucher(req.body);
    res.status(201).json(transfer);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/finance/transfer-vouchers/:groupId', async (req, res) => {
  try {
    res.json(await finance.updateTransferVoucher(req.params.groupId, req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/finance/invoice-postings', async (_, res) => {
  res.json(await finance.listInvoicePostings());
});

app.delete('/api/finance/invoice-postings/:id', async (req, res) => {
  try {
    res.json(await finance.deleteInvoicePosting(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/finance/captain/:captainId/commission', async (req, res) => {
  try {
    res.json(await finance.saveCaptainCommission(req.params.captainId, req.body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/finance/commission-postings', async (_, res) => {
  res.json(await finance.listCommissionPostings());
});

app.get('/api/reports/sales', async (req, res) => {
  const { period = 'day', date, from, to, captain_id } = req.query;
  res.json(await finance.getSalesReport({ period, date, from, to, captain_id }));
});

app.get('/api/reports/commissions', async (req, res) => {
  const { period = 'day', date, from, to, captain_id } = req.query;
  res.json(await finance.getCommissionReport({ period, date, from, to, captain_id }));
});

app.get('/api/reports/rent', async (req, res) => {
  const { period = 'day', date, from, to, captain_id } = req.query;
  res.json(await finance.getRentReport({ period, date, from, to, captain_id }));
});

app.get('/api/reports/stores', async (req, res) => {
  const { period = 'day', date, from, to } = req.query;
  res.json(await finance.getStoresReport({ period, date, from, to }));
});

app.get('/api/reports/credit-transfer', async (req, res) => {
  try {
    const { period = 'day', date, from, to, captain_id, payment_type } = req.query;
    res.json(await finance.getCreditTransferReport({
      period,
      date,
      from,
      to,
      captain_id,
      payment_type,
    }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/reports/account-statement', async (req, res) => {
  try {
    const {
      period = 'month',
      date,
      from,
      to,
      captain_id,
      store_id,
      customer_id,
      customer_name,
      customer_phone,
      mode,
      include_opening,
    } = req.query;
    const options = {
      period,
      date,
      from,
      to,
      mode: mode === 'summary' ? 'summary' : 'detailed',
      include_opening: include_opening !== 'false',
    };
    if (store_id) {
      return res.json(await finance.getStoreAccountStatement({ ...options, store_id }));
    }
    if (customer_id || customer_name) {
      return res.json(await finance.getCustomerAccountStatement({
        ...options,
        customer_id,
        customer_name,
        customer_phone,
      }));
    }
    if (captain_id) {
      return res.json(await finance.getCaptainAccountStatement({ ...options, captain_id }));
    }
    return res.status(400).json({ error: 'الكابتن أو المحل أو العميل مطلوب' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/reports/credit-customers', async (req, res) => {
  try {
    res.json(await finance.searchCreditCustomers(req.query.q || ''));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/finance/customer-vouchers', async (req, res) => {
  try {
    res.json(await finance.listCustomerVouchers(req.query));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/finance/customer-vouchers', async (req, res) => {
  try {
    const voucher = await finance.createCustomerVoucher(req.body || {});
    res.status(201).json(voucher);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/finance/customer-vouchers/:id', async (req, res) => {
  try {
    res.json(await finance.updateCustomerVoucher(req.params.id, req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/finance/customer-vouchers/:id', async (req, res) => {
  try {
    await finance.deleteCustomerVoucher(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/orders/customers', async (req, res) => {
  res.json(await orders.listCustomers(req.query.q || ''));
});

app.get('/api/customers', async (req, res) => {
  try {
    res.json(await orders.listCustomers(req.query.q || '', { limit: req.query.limit }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/customers/:id', async (req, res) => {
  try {
    res.json(await orders.updateCustomer(req.params.id, req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/backup/browse', async (req, res) => {
  try {
    res.json(await backup.browseBackupDirectory(req.query.path || ''));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/backup/browse/mkdir', async (req, res) => {
  try {
    const { parent_path, folder_name } = req.body || {};
    res.json(await backup.createBackupFolder(parent_path, folder_name));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/backup/config', async (_, res) => {
  try {
    res.json(await backup.getBackupConfig());
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/backup/config', async (req, res) => {
  try {
    res.json(await backup.saveBackupConfig(req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/backup/history', async (req, res) => {
  try {
    res.json(await backup.listBackupHistory(req.query.limit));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/backup/run-now', async (_, res) => {
  try {
    res.json(await backup.runBackup({ force: true }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/backup/download/:fileName', async (req, res) => {
  try {
    const config = await backup.getBackupConfig();
    const fullPath = backup.resolveBackupFile(config, req.params.fileName);
    res.download(fullPath, path.basename(fullPath));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/orders', async (req, res) => {
  res.json(await orders.listOrders({
    status: req.query.status,
    period: req.query.period,
    date: req.query.date,
  }));
});

app.post('/api/orders', async (req, res) => {
  try {
    const order = await orders.createOrder(req.body || {});
    res.status(201).json(order);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/orders/:id', async (req, res) => {
  try {
    res.json(await orders.updateOrder(req.params.id, req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/captain/orders/:captainId', async (req, res) => {
  try {
    res.json(await orders.listCaptainOrders(req.params.captainId, {
      status: req.query.status,
      period: req.query.period,
      date: req.query.date,
    }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/captain/orders/:captainId/:orderId/status', async (req, res) => {
  try {
    const order = await orders.updateCaptainOrderStatus(
      req.params.captainId,
      req.params.orderId,
      {
        status: req.body?.status,
        payment_type: req.body?.payment_type,
      }
    );
    res.json(order);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/captain/orders/:captainId/:orderId/items', async (req, res) => {
  try {
    const order = await orders.updateCaptainOrderItems(
      req.params.captainId,
      req.params.orderId,
      req.body?.items || []
    );
    res.json(order);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/attachments/invoices/:id', async (req, res) => {
  try {
    const row = await queryOne(
      'SELECT file_path, file_name, mime_type, file_data FROM order_invoice_attachments WHERE id = ?',
      [req.params.id]
    );
    if (!row) return res.status(404).json({ error: 'المرفق غير موجود' });
    return sendStoredFile(res, row, {
      dataKey: 'file_data',
      mimeKey: 'mime_type',
      nameKey: 'file_name',
      pathKey: 'file_path',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/attachments/users/:id', async (req, res) => {
  try {
    const row = await queryOne(
      'SELECT photo AS file_path, photo_data AS file_data, photo_mime AS mime_type FROM users WHERE id = ?',
      [req.params.id]
    );
    if (!row?.file_data && !row?.file_path) return res.status(404).json({ error: 'الصورة غير موجودة' });
    return sendStoredFile(res, row, {
      dataKey: 'file_data',
      mimeKey: 'mime_type',
      pathKey: 'file_path',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/attachments/captains/:id', async (req, res) => {
  try {
    const row = await queryOne(
      'SELECT photo AS file_path, photo_data AS file_data, photo_mime AS mime_type FROM captains WHERE id = ?',
      [req.params.id]
    );
    if (!row?.file_data && !row?.file_path) return res.status(404).json({ error: 'الصورة غير موجودة' });
    return sendStoredFile(res, row, {
      dataKey: 'file_data',
      mimeKey: 'mime_type',
      pathKey: 'file_path',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/attachments/chat/:id', async (req, res) => {
  try {
    const row = await queryOne(
      `SELECT attachment_path AS file_path, attachment_name AS file_name,
              attachment_mime AS mime_type, attachment_data AS file_data
       FROM chat_messages WHERE id = ?`,
      [req.params.id]
    );
    if (!row) return res.status(404).json({ error: 'المرفق غير موجود' });
    return sendStoredFile(res, row, {
      dataKey: 'file_data',
      mimeKey: 'mime_type',
      nameKey: 'file_name',
      pathKey: 'file_path',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/orders/:orderId/invoices', async (req, res) => {
  const rows = await queryAll(
    `SELECT a.*, c.name AS captain_name
     FROM order_invoice_attachments a
     LEFT JOIN captains c ON c.id = a.captain_id
     WHERE a.order_id = ?
     ORDER BY a.created_at DESC`,
    [req.params.orderId]
  );
  res.json(rows);
});

app.post('/api/captain/orders/:captainId/:orderId/invoices', upload.single('invoice'), async (req, res) => {
  try {
    const order = await queryOne(
      'SELECT id, captain_id, status FROM `orders` WHERE id = ? AND captain_id = ?',
      [req.params.orderId, req.params.captainId]
    );
    if (!order) return res.status(404).json({ error: 'الطلب غير موجود أو غير معيّن لك' });
    if (!['in_progress', 'on_delivery'].includes(String(order.status || ''))) {
      return res.status(400).json({ error: 'الإرفاق متاح فقط في قيد التنفيذ أو قيد التوصيل' });
    }
    if (!req.file) return res.status(400).json({ error: 'ملف الفاتورة مطلوب' });

    const id = uuid();
    const fileBuffer = readUploadedFileBuffer(req.file);
    if (!fileBuffer?.length) return res.status(400).json({ error: 'تعذر قراءة ملف الفاتورة' });

    await execute(
      `INSERT INTO order_invoice_attachments (id, order_id, captain_id, file_path, file_name, mime_type, file_data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        req.params.orderId,
        req.params.captainId,
        invoiceAttachmentPublicPath(id),
        req.file.originalname || req.file.filename,
        req.file.mimetype || '',
        fileBuffer,
      ]
    );
    res.status(201).json(await queryOne('SELECT * FROM order_invoice_attachments WHERE id = ?', [id]));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/captain/orders/:captainId/:orderId/invoices/:invoiceId', async (req, res) => {
  const row = await queryOne(
    `SELECT * FROM order_invoice_attachments
     WHERE id = ? AND order_id = ? AND captain_id = ?`,
    [req.params.invoiceId, req.params.orderId, req.params.captainId]
  );
  if (!row) return res.status(404).json({ error: 'المرفق غير موجود' });
  try {
    const rel = String(row.file_path || '').replace(/^\/+/, '');
    if (rel.startsWith('uploads/')) {
      const absPath = path.join(__dirname, rel);
      if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
    }
  } catch {
    // ignore file delete errors
  }
  await execute('DELETE FROM order_invoice_attachments WHERE id = ?', [req.params.invoiceId]);
  res.json({ ok: true });
});

app.get('/api/chat/threads', async (_req, res) => {
  try {
    const rows = await queryAll(`
    SELECT c.id, c.name, c.captain_number, c.photo,
      (
        SELECT message FROM chat_messages
        WHERE captain_id = c.id
        ORDER BY created_at DESC
        LIMIT 1
      ) AS last_message,
      (
        SELECT attachment_name FROM chat_messages
        WHERE captain_id = c.id AND attachment_path IS NOT NULL AND attachment_path != ''
        ORDER BY created_at DESC
        LIMIT 1
      ) AS last_attachment_name,
      (
        SELECT created_at FROM chat_messages
        WHERE captain_id = c.id
        ORDER BY created_at DESC
        LIMIT 1
      ) AS last_message_at,
      (
        SELECT sender_type FROM chat_messages
        WHERE captain_id = c.id
        ORDER BY created_at DESC
        LIMIT 1
      ) AS last_sender_type,
      (
        SELECT COUNT(*) FROM chat_messages
        WHERE captain_id = c.id
          AND sender_type = 'captain'
          AND read_by_platform_at IS NULL
      ) AS unread_count
    FROM captains c
    ORDER BY last_message_at IS NULL, last_message_at DESC, c.name ASC
  `);
    res.json(rows);
  } catch (err) {
    console.error('chat/threads error:', err);
    res.status(500).json({ error: 'تعذر تحميل المحادثات' });
  }
});

app.get('/api/chat/unread-summary', async (_req, res) => {
  try {
    const rows = await queryAll(`
      SELECT c.id, c.name, c.captain_number,
        (
          SELECT message FROM chat_messages
          WHERE captain_id = c.id
          ORDER BY created_at DESC
          LIMIT 1
        ) AS last_message,
        (
          SELECT attachment_name FROM chat_messages
          WHERE captain_id = c.id AND attachment_path IS NOT NULL AND attachment_path != ''
          ORDER BY created_at DESC
          LIMIT 1
        ) AS last_attachment_name,
        (
          SELECT created_at FROM chat_messages
          WHERE captain_id = c.id
          ORDER BY created_at DESC
          LIMIT 1
        ) AS last_message_at,
        (
          SELECT COUNT(*) FROM chat_messages
          WHERE captain_id = c.id
            AND sender_type = 'captain'
            AND read_by_platform_at IS NULL
        ) AS unread_count
      FROM captains c
      HAVING unread_count > 0
      ORDER BY last_message_at DESC
    `);
    res.json(rows);
  } catch (err) {
    console.error('chat/unread-summary error:', err);
    res.status(500).json({ error: 'تعذر تحميل إشعارات الدردشة' });
  }
});

app.get('/api/chat/:captainId', async (req, res) => {
  const rows = await queryAll(
    `SELECT id, captain_id, sender_type, sender_id, sender_name, message,
            attachment_path, attachment_name, attachment_mime, created_at,
            read_by_platform_at, read_by_captain_at
     FROM chat_messages
     WHERE captain_id = ?
     ORDER BY created_at ASC`,
    [req.params.captainId]
  );
  res.json(rows.map(sanitizeChatMessage));
});

app.post('/api/chat/:captainId/read', async (req, res) => {
  try {
    res.json(await chat.markChatReadByPlatform(req.params.captainId));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/chat/:captainId', upload.single('attachment'), async (req, res) => {
  try {
    const message = String(req.body?.message || '').trim();
    const hasFile = Boolean(req.file);
    if (!message && !hasFile) return res.status(400).json({ error: 'نص الرسالة أو مرفق مطلوب' });
    const captain = await queryOne('SELECT id FROM captains WHERE id = ?', [req.params.captainId]);
    if (!captain) return res.status(404).json({ error: 'الكابتن غير موجود' });

    const id = uuid();
    const attachment_data = hasFile ? readUploadedFileBuffer(req.file) : null;
    await execute(
      `INSERT INTO chat_messages (
        id, captain_id, sender_type, sender_id, sender_name, message,
        attachment_path, attachment_name, attachment_mime, attachment_data
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        req.params.captainId,
        'platform',
        req.body?.sender_id || null,
        req.body?.sender_name || 'المنصة',
        message,
        hasFile ? chatAttachmentPublicPath(id) : null,
        hasFile ? (req.file.originalname || req.file.filename) : null,
        hasFile ? (req.file.mimetype || '') : null,
        attachment_data,
      ]
    );
    res.status(201).json(sanitizeChatMessage(await queryOne('SELECT * FROM chat_messages WHERE id = ?', [id])));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/captain/chat/:captainId', async (req, res) => {
  const rows = await queryAll(
    `SELECT id, captain_id, sender_type, sender_id, sender_name, message,
            attachment_path, attachment_name, attachment_mime, created_at,
            read_by_platform_at, read_by_captain_at
     FROM chat_messages
     WHERE captain_id = ?
     ORDER BY created_at ASC`,
    [req.params.captainId]
  );
  res.json(rows.map(sanitizeChatMessage));
});

app.post('/api/captain/chat/:captainId/read', async (req, res) => {
  try {
    res.json(await chat.markChatReadByCaptain(req.params.captainId));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/captain/chat/:captainId', upload.single('attachment'), async (req, res) => {
  try {
    const message = String(req.body?.message || '').trim();
    const hasFile = Boolean(req.file);
    if (!message && !hasFile) return res.status(400).json({ error: 'نص الرسالة أو مرفق مطلوب' });
    const captain = await queryOne('SELECT id, name FROM captains WHERE id = ?', [req.params.captainId]);
    if (!captain) return res.status(404).json({ error: 'الكابتن غير موجود' });

    const id = uuid();
    const attachment_data = hasFile ? readUploadedFileBuffer(req.file) : null;
    await execute(
      `INSERT INTO chat_messages (
        id, captain_id, sender_type, sender_id, sender_name, message,
        attachment_path, attachment_name, attachment_mime, attachment_data
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        req.params.captainId,
        'captain',
        req.params.captainId,
        captain.name || 'الكابتن',
        message,
        hasFile ? chatAttachmentPublicPath(id) : null,
        hasFile ? (req.file.originalname || req.file.filename) : null,
        hasFile ? (req.file.mimetype || '') : null,
        attachment_data,
      ]
    );
    res.status(201).json(sanitizeChatMessage(await queryOne('SELECT * FROM chat_messages WHERE id = ?', [id])));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/finance/commission-postings/:id', async (req, res) => {
  try {
    res.json(await finance.deleteCommissionPosting(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─── Attendance ─────────────────────────────────────────────

app.post('/api/attendance/check-in', async (req, res) => {
  const { captain_id } = req.body;
  if (!captain_id) return res.status(400).json({ error: 'معرّف الكابتن مطلوب' });
  try {
    const result = await attendance.recordCheckIn(captain_id);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/attendance/status/:captainId', async (req, res) => {
  const status = await attendance.getCheckInStatus(req.params.captainId);
  res.json(status);
});

app.get('/api/attendance/report', async (req, res) => {
  const { period = 'day', date, captain_id, group_id } = req.query;
  const report = await attendance.getAttendanceReport({
    period: ['day', 'week', 'month'].includes(period) ? period : 'day',
    date: date || undefined,
    captain_id: captain_id || undefined,
    group_id: group_id || undefined,
  });
  res.json(report);
});

app.get('/api/reports/attendance-monthly', async (req, res) => {
  const { date, captain_id, group_id } = req.query;
  res.json(await attendance.getAttendanceMonthlyMatrix({
    date: date || undefined,
    captain_id: captain_id || undefined,
    group_id: group_id || undefined,
  }));
});

app.put('/api/attendance/override', async (req, res) => {
  try {
    const { captain_id, check_date, status, note } = req.body || {};
    res.json(await attendance.saveAttendanceOverride({ captain_id, check_date, status, note }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/attendance/override', async (req, res) => {
  try {
    const { captain_id, check_date } = req.query;
    res.json(await attendance.clearAttendanceOverride(captain_id, check_date));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─── Scheduler (checks every 30s) ───────────────────────────

async function processScheduledMessages() {
  await shiftReminder.processShiftReminders().catch(err => console.error('Shift reminder error:', err));
  await backup.processScheduledBackup().catch(err => console.error('Backup error:', err));

  const now = new Date();
  const currentTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const currentDay = now.getDay();

  const messages = await queryAll('SELECT * FROM sms_messages WHERE is_active = 1');

  for (const msg of messages) {
    const schedDate = new Date(msg.scheduled_at);
    const schedTime = `${String(schedDate.getHours()).padStart(2, '0')}:${String(schedDate.getMinutes()).padStart(2, '0')}`;

    if (schedTime !== currentTime) continue;

    if (msg.repeat_type === 'once') {
      const lastSent = msg.last_sent_at ? new Date(msg.last_sent_at) : null;
      if (lastSent && (now - lastSent) < 60000) continue;
      if (lastSent) continue;
    }

    if (msg.repeat_type === 'weekly') {
      if (schedDate.getDay() !== currentDay) continue;
    }

    const targets = msg.captain_id
      ? [await queryOne('SELECT * FROM captains WHERE id = ?', [msg.captain_id])].filter(Boolean)
      : await queryAll('SELECT * FROM captains');

    if (targets.length === 0) continue;

    await smsGw.queueMessageToCaptains(msg);

    await execute(`UPDATE sms_messages SET last_sent_at = ${nowExpr()} WHERE id = ?`, [msg.id]);

    if (msg.repeat_type === 'once') {
      await execute('UPDATE sms_messages SET is_active = 0 WHERE id = ?', [msg.id]);
    }
  }
}

setInterval(() => {
  processScheduledMessages().catch(err => console.error('Scheduler error:', err));
}, 30000);

app.get('/api/health', (_, res) => res.json({ status: 'ok', days: DAYS, db: getDbType() }));

async function start() {
  await initDb();
  try {
    await migrateCustomerVouchersTable();
  } catch (err) {
    console.warn('⚠️ customer_vouchers migrate skipped:', err.message);
  }
  await seedIfEmpty();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Captain Platform API running on http://0.0.0.0:${PORT} [${getDbType()}]`);
  });
}

start().catch(err => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
