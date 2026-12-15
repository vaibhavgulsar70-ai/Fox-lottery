/* FOX LOTTERY — wallet limits bridge (single bank account + single UPI ID + ₹100–₹50,000 withdrawals).
   The server (SQLite) enforces PK/UNIQUE constraints, password re-verification and DB CHECK limits;
   this script renders the saved-details UI, gates the Add buttons, and sends validated requests. */
'use strict';

var FPAY = { bank: null, upi: null, changes: [], ready: false };
var chg = null;
var chgMode = 'withdraw';

const FWS_LABEL = { pending: 'Pending', processing: 'Processing', approved: 'Approved', completed: 'Completed', rejected: 'Rejected' };

/* ---------- tiny API client ---------- */
async function FA(method, path, body) {
  try {
    const res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, offline: true, status: 0, data: {} };
  }
}

/* ---------- masking ---------- */
const fMaskAcc = n => { n = String(n || ''); return n.length <= 4 ? n : '•'.repeat(Math.max(2, n.length - 4)) + n.slice(-4); };
const fMaskUpi = u => {
  u = String(u || '');
  const at = u.indexOf('@');
  if (at < 0) return u;
  const a = u.slice(0, at), b = u.slice(at + 1);
  return (a.length <= 2 ? a.slice(0, 1) + '•' : a.slice(0, 2) + '•'.repeat(Math.max(2, a.length - 2))) + '@' + b;
};

/* ---------- state views ---------- */
const fSavedBank = () => {
  if (FPAY.bank && FPAY.bank.accountNo) {
    return { holder: FPAY.bank.holder, acc: String(FPAY.bank.accountNo), ifsc: FPAY.bank.ifsc, bank: 'Bank account' };
  }
  return null;
};
const fSavedUpi = () => {
  if (FPAY.upi && FPAY.upi.upiId) {
    return { upi: FPAY.upi.upiId, holder: (me && me.name) || 'Account holder' };
  }
  return null;
};

/* ---------- merge server records into the local demo history so the UI (and admin tables) reflect them ---------- */
const fAddOrUpdate = (arr, id, build) => {
  const i = arr.findIndex(x => x.id === id);
  const fresh = build();
  if (i >= 0) arr[i] = Object.assign({}, arr[i], fresh);
  else arr.unshift(fresh);
  return true;
};
function fApply(st, opts) {
  if (!st || !st.account) return;
  FPAY.ready = true;
  FPAY.bank = st.bank || null;
  FPAY.upi = st.upi || null;
  FPAY.changes = st.changeRequests || [];
  try {
    if (st.deposits && st.deposits.length) {
      const arr = WREQ.deps(); let changed = false;
      st.deposits.forEach(d => {
        changed = fAddOrUpdate(arr, d.ref, () => ({
          id: d.ref, u: st.account.key, uid: st.account.uid, name: st.account.name, t: d.created,
          amt: Math.round((+d.amountPaise || 0) / 100), m: d.method === 'UPI QR' ? 'qr' : 'app', txn: d.txn,
          st: FWS_LABEL[d.status] || 'Pending', credited: d.status === 'approved', server: true,
        })) || changed;
      });
      if (changed) WREQ.setDeps(arr);
    }
    if (st.withdrawals && st.withdrawals.length) {
      const arr = WREQ.wds(); let changed = false;
      st.withdrawals.forEach(w => {
        const det = w.details || {};
        changed = fAddOrUpdate(arr, w.ref, () => {
          const it = {
            id: w.ref, u: st.account.key, uid: st.account.uid, name: st.account.name, t: w.created,
            amt: Math.round((+w.amountPaise || 0) / 100), fee: Math.round((+w.feePaise || 0) / 100),
            net: Math.round((+w.netPaise || 0) / 100), method: w.methodType, holder: det.holder || '',
            st: FWS_LABEL[w.status] || 'Pending', refunded: w.status === 'rejected', server: true,
          };
          if (w.methodType === 'upi') it.upi = det.upiId || '';
          else { it.acc = det.accountNo || ''; it.ifsc = det.ifsc || ''; it.bank = 'Bank account'; }
          return it;
        }) || changed;
      });
      if (changed) WREQ.setWds(arr);
    }
  } catch (e) {}
  if (st.admin) fApplyAdmin(st.admin);
  try { if (typeof fwRefresh === 'function') fwRefresh(); } catch (e) {}
  try {
    const sh = document.getElementById('paysheet');
    if (sh && sh.closest('.dock.on') && payState && payState.stage === 'form' && !chg) renderWithdraw();
  } catch (e) {}
}

function fApplyAdmin(adm) {
  if (!adm) return;
  try { G.set('admfa', adm); } catch (e) {}
  try {
    if (Array.isArray(adm.withdrawals) && adm.withdrawals.length) {
      const arr = WREQ.wds(); let changed = false;
      adm.withdrawals.forEach(w => {
        const det = w.details || {};
        changed = fAddOrUpdate(arr, w.ref, () => {
          const it = {
            id: w.ref, u: w.key || w.u || w.uid || 'user', uid: w.uid || '', name: w.name || '', t: w.created,
            amt: Math.round((+w.amountPaise || 0) / 100), fee: Math.round((+w.feePaise || 0) / 100),
            net: Math.round((+w.netPaise || 0) / 100), method: w.methodType, holder: det.holder || '',
            st: FWS_LABEL[w.status] || 'Pending', server: true, refunded: w.status === 'rejected',
          };
          if (w.methodType === 'upi') it.upi = det.upiId || '';
          else { it.acc = det.accountNo || ''; it.ifsc = det.ifsc || ''; it.bank = 'Bank account'; }
          return it;
        }) || changed;
      });
      if (changed) WREQ.setWds(arr);
    }
    if (Array.isArray(adm.deposits) && adm.deposits.length) {
      const arr = WREQ.deps(); let changed = false;
      adm.deposits.forEach(d => {
        changed = fAddOrUpdate(arr, d.ref, () => ({
          id: d.ref, u: d.key || d.u || d.uid || 'user', uid: d.uid || '', name: d.name || '', t: d.created,
          amt: Math.round((+d.amountPaise || 0) / 100), m: d.method === 'UPI QR' ? 'qr' : 'app', txn: d.txn,
          st: FWS_LABEL[d.status] || 'Pending', server: true, credited: d.status === 'approved',
        })) || changed;
      });
      if (changed) WREQ.setDeps(arr);
    }
  } catch (e) {}
}

const fRefreshState = async () => {
  if (!me) return { ok: false, offline: true };
  const r = await FA('GET', '/api/auth/me');
  if (r.ok) fApply(r.data);
  return r;
};

/* migrate payment details that were saved locally before the backend existed (preserves existing info) */
const fMigrateLocal = async () => {
  if (!FPAY.ready) return;
  try {
    const bk = store.get('bank', {});
    if (!FPAY.bank && bk && bk.acc && bk.ifsc) {
      const r = await FA('POST', '/api/payment-methods', { type: 'bank', holder: bk.holder, accountNo: String(bk.acc), ifsc: bk.ifsc });
      if (r.ok) fApply(r.data);
    }
    const up = store.get('upib', {});
    if (!FPAY.upi && up && up.upi) {
      const r = await FA('POST', '/api/payment-methods', { type: 'upi', upiId: up.upi });
      if (r.ok) fApply(r.data);
    }
  } catch (e) {}
};

/* ---------- auth bridge ---------- */
async function fLink(pw, remember) {
  const cur = (typeof session === 'function' ? session() : null) || me;
  if (!cur) return { ok: false, offline: true };
  const bk = store.get('bank', {}), up = store.get('upib', {});
  const payload = {
    account: { key: cur.user, uid: cur.uid, name: cur.name, email: cur.email || null, mob: cur.mob || null },
    clientSalt: cur.salt || '', clientHash: cur.hash || '',
    balPaise: Math.max(0, Math.round((+bal || 0) * 100)),
    remember: !!remember,
    bank: (bk && bk.acc && bk.ifsc) ? { holder: bk.holder, accountNo: String(bk.acc), ifsc: bk.ifsc } : null,
    upi: (up && up.upi) ? { upiId: up.upi } : null,
  };
  if (typeof pw === 'string' && pw) payload.password = pw;
  const r = await FA('POST', '/api/auth/link', payload);
  if (r.ok) fApply(r.data);
  return r;
}

window.FoxAuth = {
  linkAfterLogin: async (pw, rem) => { try { const r = await fLink(pw, rem); if (r.ok) await fMigrateLocal(); } catch (e) {} },
  logout: () => {
    try {
      if (navigator.sendBeacon) navigator.sendBeacon('/api/auth/logout');
      else fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    } catch (e) {}
    FPAY = { bank: null, upi: null, changes: [], ready: false };
    chg = null;
  },
};

/* ---------- rendered pieces ---------- */
const fwMethodCards = () => {
  const sb = fSavedBank(), su = fSavedUpi();
  const card = (title, type, has, detail) => `<div class="dcard" style="padding:18px"><div style="display:flex;justify-content:space-between;align-items:center;gap:10px"><h3 style="margin:0">${title}</h3><small class="note">${has ? 'Saved' : 'Not added'}</small></div>
<div class="fw-kv"><div><span>${has ? 'Saved details (max 1)' : 'Status'}</span><b>${has ? esc(detail) : '<span class="note">No ' + title.toLowerCase() + ' saved yet</span>'}</b></div></div>
<div class="fw-btnrow" style="margin-top:12px">${has ? `<button type="button" class="fw-btn ghost" data-wallet-change="${type}">Change ${title} (verification required)</button>` : `<button type="button" class="fw-btn" data-wallet-open="${type}">Add ${title}</button>`}</div></div>`;
  return `<div style="display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));margin-bottom:14px">${card('Bank account', 'bank', !!sb, sb ? sb.holder + ' · A/C ' + fMaskAcc(sb.acc) + ' · ' + sb.ifsc : '')}${card('UPI ID', 'upi', !!su, su ? fMaskUpi(su.upi) + ' · ' + (su.holder || (me && me.name) || '') : '')}</div>`;
};

const fwChangeForm = type => {
  const sb = fSavedBank(), su = fSavedUpi();
  const fields = type === 'upi'
    ? `<div class="pfield"><label for="chgUpi">New UPI ID</label><input id="chgUpi" autocomplete="off" autocapitalize="none" maxlength="80" placeholder="newid@okhdfcbank"><small>Current saved UPI ID: ${esc(su ? fMaskUpi(su.upi) : '—')} · only one UPI ID is allowed</small></div>`
    : `<div class="pfield"><label for="chgHolder">New account holder name</label><input id="chgHolder" autocomplete="name" placeholder="As per bank records"><small>Current saved account: ${esc(sb ? fMaskAcc(sb.acc) : '—')} · only one bank account is allowed</small></div>
<div class="pfield"><label for="chgAcc">New bank account number</label><input id="chgAcc" inputmode="numeric" autocomplete="off" placeholder="9 to 18 digits"></div>
<div class="pfield"><label for="chgIfsc">New IFSC code</label><input id="chgIfsc" autocapitalize="characters" maxlength="11" placeholder="e.g. HDFC0001234"></div>`;
  return `<div class="fw-step" data-chgform="${type}" style="border-color:rgba(245,166,35,.45)"><div class="fw-stepttl"><i>!</i><div><b>Change saved ${type === 'upi' ? 'UPI ID' : 'bank account'} — verification required</b><small>Each user can hold only ONE ${type === 'upi' ? 'UPI ID' : 'bank account'}. Confirm your account password to submit the change for admin verification.</small></div></div>
${type === 'bank' ? `<div class="pfield"><label for="chgPw">Account password</label><input id="chgPw" type="password" autocomplete="current-password" placeholder="Confirm it is you"><small>Your password is verified before the request is accepted.</small></div>` : ''}
${fields}
${type === 'upi' ? `<div class="pfield"><label for="chgPw">Account password</label><input id="chgPw" type="password" autocomplete="current-password" placeholder="Confirm it is you"><small>Your password is verified before the request is accepted.</small></div>` : ''}
<p class="perr" data-chgerr role="alert"></p>
<div class="fw-btnrow"><button type="button" class="fw-btn ghost" data-chgcancel>Cancel</button><button type="button" class="fw-btn" data-chgsave="${type}">Submit change for verification</button></div></div>`;
};

const fwPayoutBody = wm => {
  const type = wm === 'upi' ? 'upi' : 'bank';
  if (chg && chg.type === type) { chgMode = 'withdraw'; return fwChangeForm(type); }
  const sb = fSavedBank(), su = fSavedUpi();
  const pending = (FPAY.changes || []).some(c => c.type === type && c.status === 'pending');
  const pendHtml = pending ? '<p class="perr" role="status">A change request for this payment method is awaiting admin verification.</p>' : '';
  if (type === 'upi') {
    if (su) return `<div data-saved="upi"><div class="fw-kv"><div><span>Saved UPI ID (one per user)</span><b>${esc(fMaskUpi(su.upi))}</b></div><div><span>Holder name</span><b>${esc(su.holder || '')}</b></div></div><p class="note">Only one UPI ID can be saved, so the Add UPI ID option is disabled. Changing it requires your account password and admin approval.</p>${pendHtml}</div>`;
    return `<div class="pfield"><label for="wdUpi">Add UPI ID</label><input id="wdUpi" autocomplete="off" autocapitalize="none" maxlength="80" value="${esc((payState.f || {}).wdUpi || '')}" placeholder="yourname@okhdfcbank"><small>Example: name@okhdfcbank · only one UPI ID per user</small></div>
<div class="pfield"><label for="wdUpiHolder">Account holder name</label><input id="wdUpiHolder" autocomplete="name" value="${esc((payState.f || {}).wdUpiHolder || '')}" placeholder="As per bank records"></div>
<div class="fw-btnrow"><button type="button" class="fw-btn" id="wdSaveUpi" data-save="upi">Save UPI ID</button></div>
<p class="note">You can save only ONE UPI ID. Once saved, the Add UPI ID option is disabled and any change requires verification.</p>${pendHtml}`;
  }
  if (sb) return `<div data-saved="bank"><div class="fw-kv"><div><span>Saved bank account (one per user)</span><b>${esc(fMaskAcc(sb.acc))}</b></div><div><span>Account holder</span><b>${esc(sb.holder)}</b></div><div><span>IFSC</span><b>${esc(sb.ifsc)}</b></div></div><p class="note">Only one bank account can be saved, so the Add Bank Account option is disabled. Changing it requires your account password and admin approval.</p>${pendHtml}</div>`;
  return `<div class="pfield"><label for="wdHolder">Add bank account — account holder name</label><input id="wdHolder" autocomplete="name" value="${esc((payState.f || {}).wdHolder || '')}" placeholder="As per bank records"></div>
<div class="pfield"><label for="wdAcc">Bank account number</label><input id="wdAcc" inputmode="numeric" autocomplete="off" value="${esc((payState.f || {}).wdAcc || '')}" placeholder="9 to 18 digits"></div>
<div class="pfield"><label for="wdIfsc">IFSC code</label><input id="wdIfsc" autocapitalize="characters" autocomplete="off" maxlength="11" value="${esc((payState.f || {}).wdIfsc || '')}" placeholder="e.g. HDFC0001234"></div>
<div class="fw-btnrow"><button type="button" class="fw-btn" id="wdSaveBank" data-save="bank">Save bank account</button></div>
<p class="note">You can save only ONE bank account. Once saved, the Add Bank Account option is disabled and any change requires verification.</p>${pendHtml}`;
};

/* ---------- admin: payment detail change requests ---------- */
const fwAdminChanges = A => {
  if (!A) return;
  const adm = G.get('admfa', {}) || {};
  const cr = adm.changeRequests || [];
  const rows = cr.map(c => {
    const p = c.payload || {};
    const det = c.type === 'bank'
      ? `Bank · ${esc(p.holder || '')} · A/C ${esc(p.accountNo || '')} · IFSC ${esc(p.ifsc || '')}`
      : `UPI · ${esc(p.upiId || '')}`;
    return `<tr><td>#${esc(String(c.id))}<br><small class="note">${fmtT(c.created)}</small></td><td>${esc(c.name || '')}<br><small class="note">${esc(c.uid || '')} · @${esc(c.key || '')}</small></td><td>${c.type === 'bank' ? 'Bank account' : 'UPI ID'}</td><td>${det}</td><td><span class="fw-badge fw-st-pending">Pending verification</span></td><td><button type="button" class="reset sm" data-cchg="${esc(String(c.id))}" data-cact="approve">Approve</button> <button type="button" class="reset sm" data-cchg="${esc(String(c.id))}" data-cact="reject">Reject</button></td></tr>`;
  }).join('');
  const html = `<h3 style="margin:18px 0 10px">Payment detail change requests</h3><div class="fine" style="margin:0 0 14px">Each user may hold only one bank account and one UPI ID. Approving replaces the saved details with the verified new ones.</div>` + (cr.length ? `<div class="scroll"><table><thead><tr><th>Request</th><th>User</th><th>Type</th><th>New details</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="dcard"><p class="note">No pending payment detail change requests.</p></div>');
  A.innerHTML = html + A.innerHTML;
};

/* ---------- withdrawal validation + submit (client-side mirror of backend/DB limits) ---------- */
const foxPayErr = () => document.querySelector('[data-chgerr]') || document.getElementById('payErr');
const foxMsg = (m, sel) => {
  const err = foxPayErr() || document.getElementById('payErr');
  if (err) err.textContent = m;
  if (sel) { const i = document.getElementById(sel); if (i) { i.setAttribute('aria-invalid', 'true'); i.focus(); } }
};

window.FoxWD = {
  openChange: type => {
    const t = type === 'upi' ? 'upi' : 'bank';
    chg = { type: t }; chgMode = 'dialog';
    payDock();
    const sh = document.getElementById('paysheet');
    if (!sh) return;
    sh.innerHTML = `<div class="fw-head"><div><span class="fw-eyebrow">Wallet · Verify change</span><h3 id="payT">Change ${t === 'upi' ? 'UPI ID' : 'bank account'}</h3></div><button type="button" class="pclose" data-pclose aria-label="Close">×</button></div>` + fwChangeForm(t);
    payOpen();
  },
  review: () => {
    const sh = document.getElementById('paysheet'), err = document.getElementById('payErr');
    const val = id => String((sh && sh.querySelector('#' + id) && sh.querySelector('#' + id).value) || '').trim();
    const fail = (m, sel) => { if (err) err.textContent = m; if (sel) { const i = sh && sh.querySelector('#' + sel); if (i) { i.setAttribute('aria-invalid', 'true'); i.focus(); } } };
    if (chg) return fail('Submit or cancel the payment-detail change first.', 'chgPw');
    const amt = amtVal(val('wdAmt'));
    if (amt < WD_MIN) return fail(bal < WD_MIN ? `Minimum withdrawal amount is ₹100. Your balance is ${inr(bal)}.` : 'Minimum withdrawal amount is ₹100.', 'wdAmt');
    if (amt > WD_MAX) return fail('Maximum withdrawal amount is ₹50,000 per transaction.', 'wdAmt');
    if (amt > Math.floor(bal)) return fail(`Insufficient balance. You can withdraw up to ${inr(Math.min(WD_MAX, Math.floor(bal)))}.`, 'wdAmt');
    const method = payState.wmethod === 'upi' ? 'upi' : 'bank';
    let w;
    if (method === 'upi') {
      const su = fSavedUpi();
      if (!su) return fail('Save your UPI ID first (tap “Save UPI ID”), then review the withdrawal.', 'wdSaveUpi');
      w = { amt, method, upi: su.upi, holder: su.holder || (me && me.name) || 'Account holder' };
    } else {
      const sb = fSavedBank();
      if (!sb) return fail('Save your bank account first (tap “Save bank account”), then review the withdrawal.', 'wdSaveBank');
      w = { amt, method, holder: sb.holder, acc: sb.acc, ifsc: sb.ifsc, bank: sb.bank || 'Bank account' };
    }
    if (err) err.textContent = '';
    const fee = wdFee(amt);
    payState.wd = Object.assign({}, w, { fee, net: Math.max(0, amt - fee) });
    payState.stage = 'review';
    renderWithdraw();
  },
  commit: async () => {
    if (payState.wdBusy || !payState.wd) return;
    const err = document.getElementById('payErr');
    const w = payState.wd;
    if (w.amt < WD_MIN || w.amt > WD_MAX || w.amt > Math.floor(bal)) {
      payState.stage = 'form';
      if (w.amt > WD_MAX) toast('Maximum withdrawal amount is ₹50,000 per transaction.');
      else if (w.amt < WD_MIN) toast('Minimum withdrawal amount is ₹100.');
      else toast('Your balance or limits changed. Please review the amount again.');
      return renderWithdraw();
    }
    payState.wdBusy = true;
    const btn = document.getElementById('wdConfirm');
    if (btn) { btn.disabled = true; btn.textContent = 'Processing…'; }
    const id = 'WD' + Date.now().toString(36).toUpperCase().slice(-6) + rnd(1).toUpperCase();
    const r = await FA('POST', '/api/withdrawals', {
      ref: id, amount: w.amt, methodType: w.method,
      balancePaise: Math.max(0, Math.round((+bal || 0) * 100)),
    });
    if (!r.ok && !r.offline) {
      payState.wdBusy = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Confirm withdrawal'; }
      if (r.status === 401) { toast('Your session expired. Please log in again.'); return; }
      if (err) err.textContent = r.data.error || 'Withdrawal could not be submitted. Please try again.';
      if (r.data && r.data.code === 'BELOW_MIN') toast('Minimum withdrawal amount is ₹100.');
      if (r.data && r.data.code === 'ABOVE_MAX') toast('Maximum withdrawal amount is ₹50,000 per transaction.');
      return;
    }
    /* local wallet bookkeeping for the demo wallet */
    bal -= w.amt;
    try { save(); showBal(); } catch (e) {}
    try { ledger(`Withdrawal request · ${inr(w.amt)} · ${w.method === 'upi' ? 'UPI ' + fMaskUpi(w.upi) : 'A/C ' + fMaskAcc(w.acc)}`, -w.amt); } catch (e) {}
    const item = { id, u: me.user, uid: me.uid, name: me.name, t: Date.now(), amt: w.amt, fee: w.fee, net: w.net, method: w.method, holder: w.holder, st: 'Pending', server: r.ok };
    if (w.method === 'upi') item.upi = w.upi; else { item.acc = w.acc; item.ifsc = w.ifsc; item.bank = w.bank || 'Bank account'; }
    const wds = WREQ.wds();
    if (!wds.some(x => x.id === id)) { wds.unshift(item); WREQ.setWds(wds); }
    if (r.ok) fApply(r.data);
    try { alog('Withdrawal request submitted', id + ' · ' + inr(w.amt)); } catch (e) {}
    payState.wdBusy = false; payState.wd = null; payState.stage = 'form'; payState.f = {}; payState.wamt = '';
    const sh = document.getElementById('paysheet');
    if (sh) sh.innerHTML = `<div class="fw-success"><div class="fw-ico"><svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg></div>
<h3>Withdrawal request submitted</h3><div class="fw-amount-big">${inr(item.amt)}</div><p>Your request is Pending admin review. ${inr(item.amt)} has been held from your wallet.</p>
<div class="fw-kv"><div><span>Reference</span><b>${esc(item.id)}</b></div><div><span>Processing fee</span><b>− ${inr(item.fee)}</b></div><div><span>You will receive</span><b>${inr(item.net)}</b></div><div><span>Payout</span><b>${item.method === 'upi' ? 'UPI · ' + esc(fMaskUpi(item.upi)) : 'Bank · A/C ' + esc(fMaskAcc(item.acc))}</b></div><div><span>Status</span><b>${fwBadge('Pending')}</b></div><div><span>Wallet balance</span><b>${inr(bal)}</b></div></div>
<div class="fw-btnrow"><button type="button" class="fw-btn ghost" data-pclose>Done</button><button type="button" class="fw-btn" id="payHistory">View history</button></div></div>`;
    toast(`${inr(item.amt)} withdrawal requested · ${item.id}`);
    try { fwRefresh(); } catch (e) {}
  },
};

/* ---------- admin wrapper: call server first, then local bookkeeping, then refresh server state ---------- */
var fwAdminAction = async function (kind, id, act) {
  if (!me || me.role !== 'admin') return;
  const apiAct = kind === 'dep'
    ? (act === 'process' ? 'process' : act === 'approve' ? 'approve' : 'reject')
    : (act === 'process' ? 'processing' : act === 'approve' ? 'approved' : act === 'complete' ? 'completed' : 'reject');
  let r = { ok: false, offline: true };
  try {
    r = await FA('POST', (kind === 'dep' ? '/api/admin/deposits/' : '/api/admin/withdrawals/') + encodeURIComponent(id), { action: apiAct });
  } catch (e) {}
  if (!r.ok && !r.offline && r.status === 403) { toast('Admin access is required for this action.'); return; }
  try { fwAdminLocal(kind, id, act); } catch (e) {}
  if (r.ok) {
    try {
      const cur = await FA('GET', '/api/auth/me');
      if (cur.ok) { FPAY.changes = cur.data.changeRequests || FPAY.changes; fApplyAdmin(cur.data.admin); }
    } catch (e) {}
  }
  try { drawAdmin(); } catch (e) {}
  try { fwRefresh(); } catch (e) {}
};

/* ---------- delegated UI events (add / change / admin change requests) ---------- */
document.addEventListener('click', async e => {
  const t = e.target;
  if (!t || !t.closest) return;

  const saveBtn = t.closest('[data-save]');
  if (saveBtn) {
    const sh = document.getElementById('paysheet');
    const val = id => String((sh && sh.querySelector('#' + id) && sh.querySelector('#' + id).value) || '').trim();
    const err = document.getElementById('payErr');
    const amtEl = sh && sh.querySelector('#wdAmt');
    if (amtEl) payState.wamt = amtVal(amtEl.value);
    const type = saveBtn.dataset.save === 'upi' ? 'upi' : 'bank';
    if (type === 'upi') {
      if (fSavedUpi()) { if (err) err.textContent = 'Only one UPI ID is allowed. Your UPI ID is already saved.'; return; }
      const upiId = val('wdUpi').toLowerCase();
      if (!/^[A-Za-z0-9._-]{2,64}@[A-Za-z][A-Za-z0-9.-]{1,64}$/.test(upiId)) { if (err) err.textContent = 'Enter a valid UPI ID, like name@okhdfcbank.'; return; }
      if (err) err.textContent = '';
      saveBtn.disabled = true;
      const r = await FA('POST', '/api/payment-methods', { type: 'upi', upiId });
      if (r.ok) { fApply(r.data); toast('UPI ID saved'); payState.f = {}; renderWithdraw(); return; }
      if (r.offline) {
        store.set('upib', { upi: upiId, holder: (me && me.name) || 'Account holder' });
        toast('UPI ID saved'); payState.f = {}; renderWithdraw(); return;
      }
      saveBtn.disabled = false;
      if (err) err.textContent = r.data.error || 'Could not save UPI ID.';
      return;
    }
    if (fSavedBank()) { if (err) err.textContent = 'Only one bank account is allowed. Your bank account is already saved.'; return; }
    const holder = val('wdHolder').replace(/\s+/g, ' ');
    const accountNo = val('wdAcc').replace(/\s+/g, '');
    const ifsc = val('wdIfsc').replace(/\s+/g, '').toUpperCase();
    if (holder.length < 2) { if (err) err.textContent = 'Enter the account holder name as printed on the bank account.'; return; }
    if (!/^\d{9,18}$/.test(accountNo)) { if (err) err.textContent = 'Enter a valid bank account number (9 to 18 digits).'; return; }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) { if (err) err.textContent = 'Enter a valid IFSC code, like HDFC0001234.'; return; }
    if (err) err.textContent = '';
    saveBtn.disabled = true;
    const r = await FA('POST', '/api/payment-methods', { type: 'bank', holder, accountNo, ifsc });
    if (r.ok) { fApply(r.data); toast('Bank account saved'); payState.f = {}; renderWithdraw(); return; }
    if (r.offline) {
      store.set('bank', { holder, acc: accountNo, ifsc, bank: '' });
      toast('Bank account saved'); payState.f = {}; renderWithdraw(); return;
    }
    saveBtn.disabled = false;
    if (err) err.textContent = r.data.error || 'Could not save bank account.';
    return;
  }

  const openBtn = t.closest('[data-wallet-open]');
  if (openBtn) {
    payState.wmethod = openBtn.dataset.walletOpen === 'upi' ? 'upi' : 'bank';
    payState.stage = 'form'; payState.wd = null;
    renderWithdraw();
    return;
  }

  const changeBtn = t.closest('[data-wallet-change]');
  if (changeBtn) { window.FoxWD.openChange(changeBtn.dataset.walletChange); return; }

  const cancelBtn = t.closest('[data-chgcancel]');
  if (cancelBtn) {
    chg = null;
    if (chgMode === 'withdraw') renderWithdraw();
    else { try { payClose(); } catch (e) {} }
    return;
  }

  const chgSave = t.closest('[data-chgsave]');
  if (chgSave) {
    const sh = document.getElementById('paysheet');
    const val = id => String((sh && sh.querySelector('#' + id) && sh.querySelector('#' + id).value) || '').trim();
    const type = chgSave.dataset.chgsave === 'upi' ? 'upi' : 'bank';
    const password = val('chgPw');
    if (!password) { foxMsg('Enter your account password to verify this change.', 'chgPw'); return; }
    const payload = { type, password };
    if (type === 'upi') {
      payload.upiId = val('chgUpi').toLowerCase();
      if (!/^[A-Za-z0-9._-]{2,64}@[A-Za-z][A-Za-z0-9.-]{1,64}$/.test(payload.upiId)) { foxMsg('Enter a valid UPI ID, like name@okhdfcbank.', 'chgUpi'); return; }
    } else {
      payload.holder = val('chgHolder').replace(/\s+/g, ' ');
      payload.accountNo = val('chgAcc').replace(/\s+/g, '');
      payload.ifsc = val('chgIfsc').replace(/\s+/g, '').toUpperCase();
      if (payload.holder.length < 2) { foxMsg('Enter the account holder name as printed on the bank account.', 'chgHolder'); return; }
      if (!/^\d{9,18}$/.test(payload.accountNo)) { foxMsg('Enter a valid bank account number (9 to 18 digits).', 'chgAcc'); return; }
      if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(payload.ifsc)) { foxMsg('Enter a valid IFSC code, like HDFC0001234.', 'chgIfsc'); return; }
    }
    const err = foxPayErr(); if (err) err.textContent = '';
    chgSave.disabled = true;
    const r = await FA('POST', '/api/payment-methods/change-request', payload);
    if (r.ok) {
      fApply(r.data); chg = null;
      toast('Change request submitted for admin verification');
      if (chgMode === 'withdraw') renderWithdraw(); else { try { payClose(); } catch (e) {} }
      return;
    }
    if (r.offline) {
      let ok = false;
      try { ok = (await hashPw(password, me.salt)) === me.hash; } catch (e) {}
      if (!ok) { chgSave.disabled = false; foxMsg('Password is incorrect. Changing saved payment details requires verification of your account password.', 'chgPw'); return; }
      if (type === 'upi') store.set('upib', { upi: payload.upiId, holder: (me && me.name) || 'Account holder' });
      else store.set('bank', { holder: payload.holder, acc: payload.accountNo, ifsc: payload.ifsc, bank: '' });
      chg = null; toast('Saved details updated');
      if (chgMode === 'withdraw') renderWithdraw(); else { try { payClose(); } catch (e) {} }
      return;
    }
    chgSave.disabled = false;
    foxMsg(r.data.error || 'Could not submit the change request.', r.status === 403 ? 'chgPw' : '');
    return;
  }

  const admBtn = t.closest('[data-cchg]');
  if (admBtn) {
    const id = admBtn.dataset.cchg;
    const approve = admBtn.dataset.cact === 'approve';
    admBtn.disabled = true;
    const r = await FA('POST', '/api/admin/payment-change-requests/' + encodeURIComponent(id), { approve });
    if (!r.ok) { admBtn.disabled = false; toast(r.data.error || 'Action failed. Please log in as admin.'); return; }
    fApplyAdmin(r.data.admin);
    toast('Payment detail change ' + (approve ? 'approved' : 'rejected'));
    const cur = await FA('GET', '/api/auth/me');
    if (cur.ok) { FPAY.ready = true; FPAY.bank = cur.data.bank || null; FPAY.upi = cur.data.upi || null; FPAY.changes = cur.data.changeRequests || []; fApplyAdmin(cur.data.admin); }
    try { drawAdmin(); } catch (e) {}
    return;
  }
});

/* ---------- initial sync with the server session ---------- */
if (typeof me !== 'undefined' && me) {
  fRefreshState().then(r => {
    if (r.ok) return fMigrateLocal();
    if (!r.offline && r.status === 401) return fLink(null, false).then(l => { if (l.ok) return fMigrateLocal(); });
  }).catch(() => {});
}
