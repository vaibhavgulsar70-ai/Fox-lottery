/* FOX LOTTERY server: static SPA + SQLite-backed wallet API.
   Database-level enforcement:
   - bank_accounts.account_id PRIMARY KEY  => max ONE bank account per user
   - upi_ids.account_id PRIMARY KEY        => max ONE UPI ID per user
   - UNIQUE(account_no, ifsc) and UNIQUE(upi_id) => no duplicate payment details
   - withdrawals.amount_paise CHECK BETWEEN 10000 AND 5000000 => ₹100..₹50,000 per transaction
*/
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'fox.sqlite');
const MIN_PAISE = 10000;      // ₹100
const MAX_PAISE = 5000000;    // ₹50,000
const MIN_FEE_PAISE = 1000;   // ₹10
const MAX_FEE_PAISE = 50000;  // ₹500
const COOKIE = 'fox_sid';

let SQL, db;

/* ---------- database helpers ---------- */
function saveDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, Buffer.from(db.export()));
  fs.renameSync(tmp, DB_FILE);
}
function all(sql, params) {
  const st = db.prepare(sql);
  try {
    if (params) st.bind(params);
    const out = [];
    while (st.step()) out.push(st.getAsObject());
    return out;
  } finally { st.free(); }
}
function get(sql, params) { return all(sql, params)[0] || null; }
function run(sql, params) { db.run(sql, params || []); }
function tx(fn) {
  db.run('BEGIN IMMEDIATE');
  try { const r = fn(); db.run('COMMIT'); return r; }
  catch (e) { try { db.run('ROLLBACK'); } catch {} throw e; }
}
function now() { return Date.now(); }

function scryptHash(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const dk = crypto.scryptSync(String(pw), salt, 32).toString('hex');
  return salt + ':' + dk;
}
function scryptCheck(pw, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, want] = stored.split(':');
  const dk = crypto.scryptSync(String(pw || ''), salt, 32);
  const wb = Buffer.from(want, 'hex');
  return dk.length === wb.length && crypto.timingSafeEqual(dk, wb);
}

function initSchema() {
  db.run(`
    CREATE TABLE IF NOT EXISTS accounts(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT UNIQUE NOT NULL,
      uid TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      email TEXT, mob TEXT,
      pw_scrypt TEXT, client_salt TEXT, client_hash TEXT,
      role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','admin')),
      bal_paise INTEGER NOT NULL DEFAULT 0 CHECK(bal_paise >= 0),
      created INTEGER NOT NULL, last INTEGER, lc INTEGER DEFAULT 0,
      member_until INTEGER
    );
    CREATE TABLE IF NOT EXISTS sessions(
      sid TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      created INTEGER NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bank_accounts(
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      holder TEXT NOT NULL, account_no TEXT NOT NULL, ifsc TEXT NOT NULL,
      created INTEGER NOT NULL,
      UNIQUE(account_no, ifsc)
    );
    CREATE TABLE IF NOT EXISTS upi_ids(
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      upi_id TEXT NOT NULL UNIQUE,
      created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payment_change_requests(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK(type IN ('bank','upi')),
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      created INTEGER NOT NULL, decided_at INTEGER, decided_by INTEGER, note TEXT
    );
    CREATE TRIGGER IF NOT EXISTS one_pending_change_per_type
      BEFORE INSERT ON payment_change_requests
      WHEN NEW.status = 'pending' AND EXISTS (
        SELECT 1 FROM payment_change_requests
        WHERE account_id = NEW.account_id AND type = NEW.type AND status = 'pending')
      BEGIN SELECT RAISE(ABORT, 'A change request for this payment method is already pending verification.'); END;
    CREATE TABLE IF NOT EXISTS withdrawals(
      ref TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      amount_paise INTEGER NOT NULL CHECK(amount_paise BETWEEN ${MIN_PAISE} AND ${MAX_PAISE}),
      fee_paise INTEGER NOT NULL CHECK(fee_paise >= 0),
      net_paise INTEGER NOT NULL CHECK(net_paise >= 0),
      method_type TEXT NOT NULL CHECK(method_type IN ('bank','upi')),
      details TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','approved','completed','rejected')),
      created INTEGER NOT NULL, updated INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deposits(
      ref TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      amount_paise INTEGER NOT NULL CHECK(amount_paise >= 1000),
      method TEXT NOT NULL, txn TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','approved','rejected')),
      created INTEGER NOT NULL, updated INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wd_acc ON withdrawals(account_id, created);
    CREATE INDEX IF NOT EXISTS idx_dep_acc ON deposits(account_id, created);
  `);
}
async function openDb() {
  SQL = await require('sql.js')();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = fs.existsSync(DB_FILE) ? new SQL.Database(fs.readFileSync(DB_FILE)) : new SQL.Database();
  initSchema();
  saveDb();
}
function persist() { saveDb(); }

/* ---------- validation ---------- */
const errs = (m, code = 400, extra) => Object.assign({ status: code, body: { error: m, ...(extra || {}) } }, { _err: true });
const normIfsc = v => String(v || '').trim().toUpperCase();
const normAcc = v => String(v || '').replace(/[\s-]/g, '');
const normUpi = v => String(v || '').trim().toLowerCase();
const normMobile = v => { let d = String(v || '').replace(/\D/g, ''); if (d.length === 12 && d.startsWith('91')) d = d.slice(2); return /^[6-9]\d{9}$/.test(d) ? d : ''; };

function validateBank(b) {
  const holder = String(b.holder || '').trim().replace(/\s+/g, ' ');
  const accountNo = normAcc(b.accountNo);
  const ifsc = normIfsc(b.ifsc);
  if (holder.length < 2 || holder.length > 80 || !/^[A-Za-z][A-Za-z .'-]*$/.test(holder)) return { error: 'Enter the account holder name as printed on the bank account.' };
  if (!/^\d{9,18}$/.test(accountNo)) return { error: 'Enter a valid bank account number (9 to 18 digits).' };
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return { error: 'Enter a valid IFSC code, like HDFC0001234.' };
  return { holder, accountNo, ifsc };
}
function validateUpi(u) {
  const upiId = normUpi(u.upiId);
  if (!/^[A-Za-z0-9._-]{2,64}@[A-Za-z][A-Za-z0-9.-]{1,64}$/.test(upiId)) return { error: 'Enter a valid UPI ID, like yourname@okhdfcbank.' };
  return { upiId };
}
function feePaise(amtPaise) { return Math.max(MIN_FEE_PAISE, Math.min(MAX_FEE_PAISE, Math.round(amtPaise * 0.02))); }

/* ---------- view of an account ---------- */
function maskAcc(n) { n = String(n); return n.length <= 4 ? n : '•'.repeat(Math.max(2, n.length - 4)) + n.slice(-4); }
function maskUpi(u) { const [a, b] = String(u).split('@'); return (a.length <= 2 ? a[0] + '•' : a.slice(0, 2) + '•'.repeat(Math.max(2, a.length - 2))) + '@' + b; }

function accountState(acc) {
  const bank = get('SELECT holder, account_no, ifsc, created FROM bank_accounts WHERE account_id=?', [acc.id]);
  const upi = get('SELECT upi_id, created FROM upi_ids WHERE account_id=?', [acc.id]);
  const withdrawals = all('SELECT * FROM withdrawals WHERE account_id=? ORDER BY created DESC LIMIT 100', [acc.id]).map(w => ({
    ref: w.ref, amountPaise: w.amount_paise, feePaise: w.fee_paise, netPaise: w.net_paise,
    methodType: w.method_type, details: JSON.parse(w.details || '{}'), status: w.status, created: w.created, updated: w.updated,
  }));
  const deposits = all('SELECT * FROM deposits WHERE account_id=? ORDER BY created DESC LIMIT 100', [acc.id]).map(d => ({
    ref: d.ref, amountPaise: d.amount_paise, method: d.method, txn: d.txn, status: d.status, created: d.created, updated: d.updated,
  }));
  const changes = all('SELECT id, type, payload, status, created, decided_at, note FROM payment_change_requests WHERE account_id=? ORDER BY created DESC LIMIT 20', [acc.id]).map(c => ({
    id: c.id, type: c.type, payload: JSON.parse(c.payload || '{}'), status: c.status, created: c.created, decidedAt: c.decided_at, note: c.note,
  }));
  return {
    account: { key: acc.key, uid: acc.uid, name: acc.name, email: acc.email, mob: acc.mob, role: acc.role, balPaise: acc.bal_paise, memberUntil: acc.member_until },
    bank: bank ? { holder: bank.holder, accountNo: bank.account_no, accountNoMasked: maskAcc(bank.account_no), ifsc: bank.ifsc, created: bank.created } : null,
    upi: upi ? { upiId: upi.upi_id, upiIdMasked: maskUpi(upi.upi_id), created: upi.created } : null,
    withdrawals, deposits, changeRequests: changes,
  };
}
function adminState() {
  const changes = all(`SELECT c.id, c.type, c.payload, c.status, c.created, c.note, a.uid, a.name, a.key
    FROM payment_change_requests c JOIN accounts a ON a.id=c.account_id WHERE c.status='pending' ORDER BY c.created DESC LIMIT 200`)
    .map(c => ({ id: c.id, type: c.type, payload: JSON.parse(c.payload || '{}'), status: c.status, created: c.created, note: c.note, uid: c.uid, name: c.name, key: c.key }));
  const wds = all(`SELECT w.ref, w.account_id, w.amount_paise, w.fee_paise, w.net_paise, w.method_type, w.details, w.status, w.created, a.uid, a.name
    FROM withdrawals w JOIN accounts a ON a.id=w.account_id ORDER BY w.created DESC LIMIT 200`)
    .map(w => ({ ref: w.ref, uid: w.uid, name: w.name, amountPaise: w.amount_paise, feePaise: w.fee_paise, netPaise: w.net_paise, methodType: w.method_type, details: JSON.parse(w.details || '{}'), status: w.status, created: w.created }));
  const deps = all(`SELECT d.ref, d.amount_paise, d.method, d.txn, d.status, d.created, a.uid, a.name
    FROM deposits d JOIN accounts a ON a.id=d.account_id ORDER BY d.created DESC LIMIT 200`)
    .map(d => ({ ref: d.ref, uid: d.uid, name: d.name, amountPaise: d.amount_paise, method: d.method, txn: d.txn, status: d.status, created: d.created }));
  return { changeRequests: changes, withdrawals: wds, deposits: deps };
}

/* ---------- sessions ---------- */
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function createSession(res, acc, remember) {
  const sid = crypto.randomBytes(32).toString('hex');
  const ttl = (remember ? 30 : 1) * 24 * 3600 * 1000;
  run('INSERT INTO sessions(sid, account_id, created, expires) VALUES(?,?,?,?)', [sid, acc.id, now(), now() + ttl]);
  persist();
  res.setHeader('Set-Cookie', `${COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ttl / 1000)}${reqIsHttps(res) ? '; Secure' : ''}`);
}
function reqIsHttps(res) { return res.req && (res.req.headers['x-forwarded-proto'] === 'https' || res.req.socket.encrypted); }
function destroySession(req, res) {
  const sid = parseCookies(req)[COOKIE];
  if (sid) { run('DELETE FROM sessions WHERE sid=?', [sid]); persist(); }
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${reqIsHttps(res) ? '; Secure' : ''}`);
}
function sessionAccount(req) {
  const sid = parseCookies(req)[COOKIE];
  if (!sid || !/^[a-f0-9]{64}$/.test(sid)) return null;
  const s = get('SELECT * FROM sessions WHERE sid=?', [sid]);
  if (!s) return null;
  if (s.expires < now()) { run('DELETE FROM sessions WHERE sid=?', [sid]); persist(); return null; }
  return get('SELECT * FROM accounts WHERE id=?', [s.account_id]);
}
function requireAccount(req) { const a = sessionAccount(req); if (!a) throw errs('Please log in to continue.', 401); return a; }
function requireAdmin(req) { const a = requireAccount(req); if (a.role !== 'admin') throw errs('Admin access is required for this action.', 403); return a; }

/* ---------- API handlers ---------- */
const api = {};

api['POST /api/auth/link'] = (req, body, res) => {
  const a = body.account || {};
  const key = String(a.key || '').trim().toLowerCase();
  const uid = String(a.uid || '').trim().toUpperCase();
  const name = String(a.name || '').trim();
  if (!/^[a-z0-9_x-]{2,40}$/.test(key) || !/^FX\d{6}$/.test(uid) || name.length < 2) throw errs('Invalid account details.', 400);
  const password = typeof body.password === 'string' ? body.password : '';
  const clientSalt = String(body.clientSalt || '').slice(0, 64);
  const clientHash = String(body.clientHash || '').slice(0, 128);
  let acc = get('SELECT * FROM accounts WHERE key=? OR uid=?', [key, uid]);
  const total = get('SELECT COUNT(*) AS n FROM accounts').n;
  let created = false;
  tx(() => {
    if (!acc) {
      const role = total === 0 ? 'admin' : 'user';
      const bal = Math.max(0, Math.floor(Number(body.balPaise) || 0));
      run(`INSERT INTO accounts(key,uid,name,email,mob,pw_scrypt,client_salt,client_hash,role,bal_paise,created,last)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        [key, uid, name, a.email || null, a.mob || null, password ? scryptHash(password) : null, clientSalt, clientHash, role, bal, now(), now()]);
      acc = get('SELECT * FROM accounts WHERE key=?', [key]);
      created = true;
      // migrate an existing locally saved payment method, once, honoring the one-per-type constraints
      try { if (body.bank) { const v = validateBank(body.bank); if (!v.error && !get('SELECT 1 AS x FROM bank_accounts WHERE account_id=?', [acc.id])) run('INSERT OR IGNORE INTO bank_accounts(account_id,holder,account_no,ifsc,created) VALUES(?,?,?,?,?)', [acc.id, v.holder, v.accountNo, v.ifsc, now()]); } } catch {}
      try { if (body.upi) { const v = validateUpi(body.upi); if (!v.error && !get('SELECT 1 AS x FROM upi_ids WHERE account_id=?', [acc.id])) run('INSERT OR IGNORE INTO upi_ids(account_id,upi_id,created) VALUES(?,?,?)', [acc.id, v.upiId, now()]); } } catch {}
    } else {
      const sc = password ? scryptHash(password) : acc.pw_scrypt;
      run('UPDATE accounts SET name=?, email=?, mob=?, pw_scrypt=?, client_salt=?, client_hash=?, last=?, lc=lc+1 WHERE id=?',
        [name, a.email || acc.email, a.mob || acc.mob, sc, clientSalt || acc.client_salt, clientHash || acc.client_hash, now(), acc.id]);
      acc = get('SELECT * FROM accounts WHERE id=?', [acc.id]);
    }
  });
  createSession(res, acc, !!body.remember);
  const state = accountState(acc);
  state.created = created;
  state.admin = acc.role === 'admin' ? adminState() : null;
  return state;
};

api['POST /api/auth/logout'] = (req, body, res) => { destroySession(req, res); return { ok: true }; };

api['GET /api/auth/me'] = (req) => {
  const acc = requireAccount(req);
  const state = accountState(acc);
  state.admin = acc.role === 'admin' ? adminState() : null;
  return state;
};

api['GET /api/wallet'] = (req) => {
  const acc = requireAccount(req);
  const state = accountState(acc);
  state.admin = acc.role === 'admin' ? adminState() : null;
  return state;
};

/* --- payment method add (DB UNIQUE enforces one bank + one UPI per user) --- */
api['POST /api/payment-methods'] = (req, body) => {
  const acc = requireAccount(req);
  const type = body.type === 'upi' ? 'upi' : body.type === 'bank' ? 'bank' : null;
  if (!type) throw errs('Choose Bank account or UPI ID.', 400);
  if (type === 'bank') {
    const v = validateBank(body);
    if (v.error) throw errs(v.error, 400);
    if (get('SELECT 1 AS x FROM bank_accounts WHERE account_id=?', [acc.id])) throw errs('Only one bank account is allowed. Your bank account is already saved — use "Change bank account" (verification required) to update it.', 409, { code: 'BANK_LIMIT' });
    const clash = get('SELECT 1 AS x FROM bank_accounts WHERE account_no=? AND ifsc=?', [v.accountNo, v.ifsc]);
    if (clash) throw errs('These bank details are already registered to another account.', 409, { code: 'DUPLICATE_DETAILS' });
    try { run('INSERT INTO bank_accounts(account_id,holder,account_no,ifsc,created) VALUES(?,?,?,?,?)', [acc.id, v.holder, v.accountNo, v.ifsc, now()]); }
    catch (e) { throw errs('Only one bank account is allowed. Your bank account is already saved.', 409, { code: 'BANK_LIMIT' }); }
  } else {
    const v = validateUpi(body);
    if (v.error) throw errs(v.error, 400);
    if (get('SELECT 1 AS x FROM upi_ids WHERE account_id=?', [acc.id])) throw errs('Only one UPI ID is allowed. Your UPI ID is already saved — use "Change UPI ID" (verification required) to update it.', 409, { code: 'UPI_LIMIT' });
    const clash = get('SELECT 1 AS x FROM upi_ids WHERE upi_id=?', [v.upiId]);
    if (clash) throw errs('This UPI ID is already registered to another account.', 409, { code: 'DUPLICATE_DETAILS' });
    try { run('INSERT INTO upi_ids(account_id,upi_id,created) VALUES(?,?,?)', [acc.id, v.upiId, now()]); }
    catch (e) { throw errs('Only one UPI ID is allowed. Your UPI ID is already saved.', 409, { code: 'UPI_LIMIT' }); }
  }
  persist();
  return accountState(get('SELECT * FROM accounts WHERE id=?', [acc.id]));
};

/* --- change existing saved details: password re-auth + admin verification --- */
api['POST /api/payment-methods/change-request'] = (req, body) => {
  const acc = requireAccount(req);
  const type = body.type === 'upi' ? 'upi' : body.type === 'bank' ? 'bank' : null;
  if (!type) throw errs('Choose Bank account or UPI ID.', 400);
  if (!scryptCheck(body.password, acc.pw_scrypt)) throw errs('Password is incorrect. Changing saved payment details requires verification of your account password.', 403, { code: 'REAUTH_FAILED' });
  let payload;
  if (type === 'bank') {
    const cur = get('SELECT * FROM bank_accounts WHERE account_id=?', [acc.id]);
    if (!cur) throw errs('Add a bank account first. Saved details can only be changed through verification.', 400);
    const v = validateBank(body); if (v.error) throw errs(v.error, 400);
    if (v.accountNo === cur.account_no && v.ifsc === cur.ifsc && v.holder === cur.holder) throw errs('These are already your saved bank details. Enter the new bank account you want to switch to.', 400);
    if (get('SELECT 1 AS x FROM bank_accounts WHERE account_no=? AND ifsc=? AND account_id<>?', [v.accountNo, v.ifsc, acc.id])) throw errs('These bank details are already registered to another account.', 409);
    payload = v;
  } else {
    const cur = get('SELECT * FROM upi_ids WHERE account_id=?', [acc.id]);
    if (!cur) throw errs('Add a UPI ID first. Saved details can only be changed through verification.', 400);
    const v = validateUpi(body); if (v.error) throw errs(v.error, 400);
    if (v.upiId === cur.upi_id) throw errs('This is already your saved UPI ID. Enter the new UPI ID you want to switch to.', 400);
    if (get('SELECT 1 AS x FROM upi_ids WHERE upi_id=? AND account_id<>?', [v.upiId, acc.id])) throw errs('This UPI ID is already registered to another account.', 409);
    payload = v;
  }
  if (get("SELECT 1 AS x FROM payment_change_requests WHERE account_id=? AND type=? AND status='pending'", [acc.id, type])) throw errs('You already have a ' + (type === 'bank' ? 'bank account' : 'UPI ID') + ' change awaiting verification.', 409, { code: 'CHANGE_PENDING' });
  try { run('INSERT INTO payment_change_requests(account_id,type,payload,status,created) VALUES(?,?,?,?,?)', [acc.id, type, JSON.stringify(payload), 'pending', now()]); }
  catch (e) { throw errs('You already have a change awaiting verification.', 409, { code: 'CHANGE_PENDING' }); }
  persist();
  return accountState(get('SELECT * FROM accounts WHERE id=?', [acc.id]));
};

/* --- withdrawals: backend + DB CHECK enforce ₹100 .. ₹50,000 --- */
api['POST /api/withdrawals'] = (req, body) => {
  const acc = requireAccount(req);
  const amt = Number(body.amount);
  if (!Number.isFinite(amt) || amt !== Math.floor(amt) || amt <= 0) throw errs('Enter a valid withdrawal amount in whole rupees.', 400, { code: 'INVALID_AMOUNT' });
  if (amt < 100) throw errs('Minimum withdrawal amount is ₹100.', 400, { code: 'BELOW_MIN' });
  if (amt > 50000) throw errs('Maximum withdrawal amount is ₹50,000 per transaction.', 400, { code: 'ABOVE_MAX' });
  const methodType = body.methodType === 'bank' ? 'bank' : body.methodType === 'upi' ? 'upi' : null;
  if (!methodType) throw errs('Choose Bank account or UPI ID as the payout method.', 400);
  const ref = String(body.ref || '').trim();
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(ref)) throw errs('Invalid request reference.', 400);
  // idempotency: duplicate submission with same ref returns the existing request, no second hold
  const existing = get('SELECT * FROM withdrawals WHERE ref=?', [ref]);
  if (existing) {
    if (existing.account_id !== acc.id) throw errs('Duplicate request reference.', 409);
    const st = accountState(get('SELECT * FROM accounts WHERE id=?', [acc.id]));
    st.duplicate = true;
    return st;
  }
  const amtPaise = amt * 100;
  if (amtPaise < MIN_PAISE || amtPaise > MAX_PAISE) throw errs(amtPaise < MIN_PAISE ? 'Minimum withdrawal amount is ₹100.' : 'Maximum withdrawal amount is ₹50,000 per transaction.', 400);
  let details;
  if (methodType === 'bank') {
    const b = get('SELECT * FROM bank_accounts WHERE account_id=?', [acc.id]);
    if (!b) throw errs('Add and save your bank account in Account → Wallet before withdrawing.', 400, { code: 'NO_METHOD' });
    details = { holder: b.holder, accountNo: b.account_no, accountNoMasked: maskAcc(b.account_no), ifsc: b.ifsc };
  } else {
    const u = get('SELECT * FROM upi_ids WHERE account_id=?', [acc.id]);
    if (!u) throw errs('Add and save your UPI ID in Account → Wallet before withdrawing.', 400, { code: 'NO_METHOD' });
    details = { upiId: u.upi_id, upiIdMasked: maskUpi(u.upi_id) };
  }
  // reconcile wallet balance with the client's registered demo wallet before holding funds
  if (body.balancePaise != null) {
    const cb = Math.max(0, Math.floor(Number(body.balancePaise) || 0));
    run('UPDATE accounts SET bal_paise=? WHERE id=?', [cb, acc.id]);
  }
  const fee = feePaise(amtPaise);
  const net = amtPaise - fee;
  tx(() => {
    run('UPDATE accounts SET bal_paise = bal_paise - ? WHERE id=? AND bal_paise >= ?', [amtPaise, acc.id, amtPaise]);
    if (db.getRowsModified() !== 1) throw errs('Insufficient wallet balance for this withdrawal.', 400, { code: 'INSUFFICIENT' });
    run('INSERT INTO withdrawals(ref,account_id,amount_paise,fee_paise,net_paise,method_type,details,status,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [ref, acc.id, amtPaise, fee, net, methodType, JSON.stringify(details), 'pending', now(), now()]);
  });
  persist();
  return accountState(get('SELECT * FROM accounts WHERE id=?', [acc.id]));
};

/* --- deposits (kept working; admin verification before credit) --- */
api['POST /api/deposits'] = (req, body) => {
  const acc = requireAccount(req);
  const amt = Number(body.amount);
  if (!Number.isFinite(amt) || amt !== Math.floor(amt) || amt < 10) throw errs('Enter a valid deposit amount (minimum ₹10).', 400);
  const txn = String(body.txn || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6,40}$/.test(txn)) throw errs('Enter a valid UTR / transaction ID (6–40 letters or digits).', 400);
  const ref = String(body.ref || '').trim();
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(ref)) throw errs('Invalid request reference.', 400);
  const existing = get('SELECT * FROM deposits WHERE ref=? OR txn=?', [ref, txn]);
  if (existing) {
    if (existing.txn === txn && existing.account_id !== acc.id) throw errs('This transaction ID has already been submitted.', 409, { code: 'DUPLICATE_TXN' });
    const st = accountState(get('SELECT * FROM accounts WHERE id=?', [acc.id])); st.duplicate = existing.account_id === acc.id; return st;
  }
  const method = ['UPI App', 'UPI QR'].includes(body.method) ? body.method : 'UPI QR';
  try { run('INSERT INTO deposits(ref,account_id,amount_paise,method,txn,status,created,updated) VALUES(?,?,?,?,?,?,?,?)', [ref, acc.id, amt * 100, method, txn, 'pending', now(), now()]); }
  catch (e) { throw errs('This transaction ID has already been submitted.', 409, { code: 'DUPLICATE_TXN' }); }
  persist();
  return accountState(get('SELECT * FROM accounts WHERE id=?', [acc.id]));
};

/* --- admin verification APIs (admin session required) --- */
api['POST /api/admin/payment-change-requests/:id'] = (req, body, res, params) => {
  const admin = requireAdmin(req);
  const id = Number(params.id);
  const c = get('SELECT * FROM payment_change_requests WHERE id=?', [id]);
  if (!c) throw errs('Change request not found.', 404);
  if (c.status !== 'pending') throw errs('This change request has already been decided.', 409);
  const approve = body.approve === true;
  if (approve) {
    const p = JSON.parse(c.payload || '{}');
    try {
      tx(() => {
        if (c.type === 'bank') {
          if (get('SELECT 1 AS x FROM bank_accounts WHERE account_no=? AND ifsc=? AND account_id<>?', [p.accountNo, p.ifsc, c.account_id])) throw errs('These bank details are already registered to another account.', 409);
          run('DELETE FROM bank_accounts WHERE account_id=?', [c.account_id]);
          run('INSERT INTO bank_accounts(account_id,holder,account_no,ifsc,created) VALUES(?,?,?,?,?)', [c.account_id, p.holder, p.accountNo, p.ifsc, now()]);
        } else {
          if (get('SELECT 1 AS x FROM upi_ids WHERE upi_id=? AND account_id<>?', [p.upiId, c.account_id])) throw errs('This UPI ID is already registered to another account.', 409);
          run('DELETE FROM upi_ids WHERE account_id=?', [c.account_id]);
          run('INSERT INTO upi_ids(account_id,upi_id,created) VALUES(?,?,?)', [c.account_id, p.upiId, now()]);
        }
        run("UPDATE payment_change_requests SET status='approved', decided_at=?, decided_by=? WHERE id=?", [now(), admin.id, id]);
      });
    } catch (e) { if (e && e._err) throw e; throw errs('These payment details could not be saved (duplicate or invalid).', 409); }
  } else {
    run("UPDATE payment_change_requests SET status='rejected', decided_at=?, decided_by=?, note=? WHERE id=?", [now(), admin.id, body.note || null, id]);
  }
  persist();
  return { ok: true, admin: adminState() };
};
api['POST /api/admin/payment-change-requests/:id/reject'] = (req, body, res, params) =>
  api['POST /api/admin/payment-change-requests/:id'](req, { approve: false, note: body.note }, res, params);
api['POST /api/admin/payment-change-requests/:id/approve'] = (req, body, res, params) =>
  api['POST /api/admin/payment-change-requests/:id'](req, { approve: true }, res, params);

const WD_NEXT = { pending: ['processing', 'approved', 'rejected'], processing: ['approved', 'rejected'], approved: ['completed', 'rejected'], completed: [], rejected: [] };
api['POST /api/admin/withdrawals/:ref'] = (req, body, res, params) => {
  const admin = requireAdmin(req);
  const ref = String(params.ref || '');
  const w = get('SELECT * FROM withdrawals WHERE ref=?', [ref]);
  if (!w) throw errs('Withdrawal request not found.', 404);
  const action = body.action === 'reject' ? 'rejected' : String(body.action || '');
  if (!WD_NEXT[w.status] || !WD_NEXT[w.status].includes(action)) throw errs('This status change is not allowed from ' + w.status + '.', 409);
  tx(() => {
    if (action === 'rejected') {
      run('UPDATE accounts SET bal_paise = bal_paise + ? WHERE id=?', [w.amount_paise, w.account_id]);
    }
    run('UPDATE withdrawals SET status=?, updated=? WHERE ref=?', [action, now(), ref]);
  });
  persist();
  return { ok: true, admin: adminState() };
};
// convenience action routes used by the admin UI
['process', 'approve', 'complete', 'reject'].forEach(a => {
  api[`POST /api/admin/withdrawals/:ref/${a}`] = (req, b, res, params) => api['POST /api/admin/withdrawals/:ref'](req, { action: a === 'reject' ? 'reject' : a === 'process' ? 'processing' : a === 'approve' ? 'approved' : 'completed' }, res, params);
});

api['POST /api/admin/deposits/:ref'] = (req, body, res, params) => {
  const admin = requireAdmin(req);
  const ref = String(params.ref || '');
  const d = get('SELECT * FROM deposits WHERE ref=?', [ref]);
  if (!d) throw errs('Deposit request not found.', 404);
  if (d.status !== 'pending') throw errs('This deposit has already been reviewed.', 409);
  if (body.action === 'process') {
    run("UPDATE deposits SET status='processing', updated=? WHERE ref=? AND status='pending'", [now(), ref]);
    persist();
    return { ok: true, admin: adminState() };
  }
  if (body.action === 'approve' || body.approve === true) {
    tx(() => {
      run('UPDATE accounts SET bal_paise = bal_paise + ? WHERE id=?', [d.amount_paise, d.account_id]);
      run("UPDATE deposits SET status='approved', updated=? WHERE ref=?", [now(), ref]);
    });
  } else if (body.action === 'reject' || body.approve === false) {
    run("UPDATE deposits SET status='rejected', updated=? WHERE ref=?", [now(), ref]);
  } else throw errs('Specify approve or reject.', 400);
  persist();
  return { ok: true, admin: adminState() };
};

/* ---------- HTTP plumbing ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8' };
const STATIC_FILES = new Set(['index.html', 'qr.js', 'vercel.json']);
function sendJson(res, status, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(s);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 65536) { reject(errs('Request too large.', 413)); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(errs('Invalid JSON body.', 400)); }
    });
    req.on('error', reject);
  });
}
function matchApi(method, pathname) {
  for (const key of Object.keys(api)) {
    const [m, p] = key.split(' ');
    if (m !== method) continue;
    const pp = p.split('/'); const ap = pathname.split('/');
    if (pp.length !== ap.length) continue;
    const params = {}; let ok = true;
    for (let i = 0; i < pp.length; i++) {
      if (pp[i].startsWith(':')) params[pp[i].slice(1)] = decodeURIComponent(ap[i]);
      else if (pp[i] !== ap[i]) { ok = false; break; }
    }
    if (ok) return { fn: api[key], params };
  }
  return null;
}
function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  const name = pathname.replace(/^\/+/, '');
  if (!STATIC_FILES.has(name)) return sendJson(res, 404, { error: 'Not found' });
  const fp = path.join(ROOT, name);
  if (!fs.existsSync(fp)) return sendJson(res, 404, { error: 'Not found' });
  const ext = path.extname(fp);
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN' };
  if (ext === '.html') headers['Cache-Control'] = 'no-cache';
  res.writeHead(200, headers);
  fs.createReadStream(fp).pipe(res);
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(u.pathname);
  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' });
    return serveStatic(req, res, pathname);
  }
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) && !origin.endsWith('.onappjet.com')) throw errs('Cross-origin request blocked.', 403);
    }
    const m = matchApi(req.method, pathname);
    if (!m) throw errs('Endpoint not found.', 404);
    const body = req.method === 'GET' || req.method === 'HEAD' ? {} : await readBody(req);
    const result = m.fn(req, body, res, m.params);
    sendJson(res, 200, result);
  } catch (e) {
    if (e && e._err) return sendJson(res, e.status, e.body);
    console.error('[fox] api error', pathname, e && e.message);
    sendJson(res, 500, { error: 'Something went wrong on the server. Please try again.' });
  }
});

openDb().then(() => {
  server.listen(PORT, HOST, () => console.log(`FOX LOTTERY listening on ${HOST}:${PORT} (SQLite: ${DB_FILE})`));
  const stop = () => { try { persist(); } catch {} process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}).catch(e => { console.error('Failed to start FOX LOTTERY server:', e); process.exit(1); });
