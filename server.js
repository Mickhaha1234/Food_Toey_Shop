// ===== Baitoey Sovado — Server =====
// ออเดอร์กลาง + รูปเมนู + ตรวจสลิป SlipOK + แจ้งเตือน LINE + Google Sheets
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');

const app = express();
const env = process.env;
const PORT = env.PORT || 3000;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.set('trust proxy', 1);
app.use(cors({ origin: env.ALLOWED_ORIGIN ? env.ALLOWED_ORIGIN.split(',').map((s) => s.trim()) : true }));
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/* ---------- ตัวช่วย ---------- */
const nowISO = () => new Date().toISOString();
const ymdTH = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' }).replace(/-/g, '');
const money = (n) => Number(n).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/* ---------- เชื่อม Google Apps Script ---------- */
async function google(action, payload = {}) {
  if (!env.SHEET_WEBHOOK_URL) throw new Error('ยังไม่ได้ตั้งค่า SHEET_WEBHOOK_URL');
  const res = await fetch(env.SHEET_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: env.SHEET_SECRET, action, ...payload })
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error('Google Script ตอบกลับผิดรูปแบบ (เช็คการ Deploy และสิทธิ์ "ทุกคน")'); }
  if (!json.ok) throw new Error('Google Script: ' + json.error);
  return json;
}

/* ---------- ข้อมูลในหน่วยความจำ ---------- */
let STORE = null;
let ORDERS = [];
let loading = null;

function ensureLoaded() {
  if (!loading) {
    loading = google('load')
      .then((r) => {
        STORE = r.store || null;
        ORDERS = Array.isArray(r.orders) ? r.orders : [];
        console.log(`โหลดข้อมูลแล้ว: ออเดอร์ ${ORDERS.length} รายการ`);
      })
      .catch((e) => { loading = null; throw e; });
  }
  return loading;
}

let queue = Promise.resolve();
function saveOrders(row) {
  ORDERS = ORDERS.slice(0, 1000);
  const job = queue.then(() => google('saveOrders', { orders: ORDERS, row }));
  queue = job.catch(() => {});
  return job;
}

app.get('/api/health', (req, res) => res.json({ ok: true, time: nowISO() }));

app.use('/api', async (req, res, next) => {
  if (req.path === '/health' || req.path.startsWith('/img/') || req.path.startsWith('/line/')) return next();
  try { await ensureLoaded(); next(); }
  catch (e) { res.status(503).json({ ok: false, message: 'เชื่อมต่อฐานข้อมูล Google ไม่ได้: ' + e.message }); }
});

/* ---------- แอดมิน ---------- */
const fails = new Map();
function requireAdmin(req, res, next) {
  if (!env.ADMIN_PASSWORD || req.get('x-admin-key') !== env.ADMIN_PASSWORD)
    return res.status(401).json({ ok: false, message: 'unauthorized' });
  next();
}

app.post('/api/admin/login', (req, res) => {
  if (!env.ADMIN_PASSWORD) return res.json({ ok: false, message: 'ยังไม่ได้ตั้งค่า ADMIN_PASSWORD บน Render' });
  const ip = req.ip;
  const f = fails.get(ip) || { n: 0, until: 0 };
  if (f.until > Date.now()) return res.json({ ok: false, message: 'ใส่ผิดหลายครั้ง กรุณารอ 1 นาที' });
  if (req.body?.password === env.ADMIN_PASSWORD) { fails.delete(ip); return res.json({ ok: true }); }
  f.n++; if (f.n >= 5) { f.until = Date.now() + 60000; f.n = 0; }
  fails.set(ip, f);
  res.json({ ok: false, message: 'รหัสผ่านไม่ถูกต้อง' });
});

app.get('/api/admin/config', requireAdmin, (req, res) => res.json({
  ok: true,
  sheet: !!(env.SHEET_WEBHOOK_URL && env.SHEET_SECRET),
  line: !!(env.LINE_CHANNEL_ACCESS_TOKEN && env.LINE_TARGET_ID),
  slipok: !!(env.SLIPOK_BRANCH_ID && env.SLIPOK_API_KEY)
}));

/* ---------- ข้อมูลร้าน ---------- */
app.get('/api/store', (req, res) => res.json({ ok: true, data: STORE }));

function cleanStore(d) {
  const img = (x) => ({ ...x, image: typeof x.image === 'string' && !x.image.startsWith('data:') ? x.image.slice(0, 600) : '' });
  return { version: 2, settings: d.settings, products: d.products.slice(0, 300).map(img), addons: d.addons.slice(0, 100).map(img), updatedAt: nowISO() };
}

app.put('/api/store', requireAdmin, async (req, res) => {
  const d = req.body;
  if (!d || !Array.isArray(d.products) || !Array.isArray(d.addons) || !d.settings)
    return res.status(400).json({ ok: false, message: 'ข้อมูลร้านไม่ถูกต้อง' });
  const next = cleanStore(d);
  try { await google('saveStore', { store: next }); STORE = next; res.json({ ok: true, data: STORE }); }
  catch (e) { res.status(500).json({ ok: false, message: 'บันทึกไม่สำเร็จ: ' + e.message }); }
});

/* ---------- รูปเมนู (ทุกคนเห็น) ---------- */
const imgCache = new Map();

app.post('/api/admin/image', requireAdmin, upload.single('image'), async (req, res) => {
  if (!req.file || !/^image\//.test(req.file.mimetype)) return res.status(400).json({ ok: false, message: 'กรุณาเลือกไฟล์รูปภาพ' });
  if (req.file.size > 3 * 1024 * 1024) return res.status(400).json({ ok: false, message: 'รูปใหญ่เกิน 3MB' });
  try {
    const r = await google('saveImage', { name: `menu_${Date.now()}.jpg`, base64: req.file.buffer.toString('base64'), mime: req.file.mimetype });
    imgCache.set(r.id, { buf: req.file.buffer, mime: req.file.mimetype });
    res.json({ ok: true, url: `/api/img/${r.id}` });
  } catch (e) { res.status(500).json({ ok: false, message: 'อัปโหลดรูปไม่สำเร็จ: ' + e.message }); }
});

app.get('/api/img/:id', async (req, res) => {
  const id = req.params.id;
  if (!/^[\w-]{15,}$/.test(id)) return res.status(400).end();
  try {
    let img = imgCache.get(id);
    if (!img) {
      const r = await google('getImage', { id });
      img = { buf: Buffer.from(r.base64, 'base64'), mime: r.mime || 'image/jpeg' };
      imgCache.set(id, img);
      if (imgCache.size > 300) imgCache.delete(imgCache.keys().next().value);
    }
    res.set({ 'Content-Type': img.mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin' });
    res.send(img.buf);
  } catch { res.status(404).end(); }
});

/* ---------- สร้างออเดอร์ (เซิร์ฟเวอร์คำนวณราคาเอง กันแก้ราคา) ---------- */
function priceItems(items, maxQty) {
  return items.map((it) => {
    const p = STORE.products.find((x) => x.id === it.productId);
    if (!p || p.available === false) throw new Error('มีเมนูที่หมดหรือถูกลบแล้ว กรุณารีเฟรชหน้าเว็บ');
    const qty = Math.max(1, Math.min(Number(it.qty) || 1, maxQty));
    const allowed = new Set(p.addonIds || []);
    const addons = (it.addonIds || [])
      .filter((id) => allowed.has(id))
      .map((id) => STORE.addons.find((a) => a.id === id))
      .filter((a) => a && a.available !== false);
    const unit = Number(p.price) + addons.reduce((s, a) => s + Number(a.price), 0);
    return {
      id: p.id, name: p.name, basePrice: Number(p.price),
      addons: addons.map((a) => ({ id: a.id, name: a.name, price: Number(a.price) })),
      note: String(it.note || '').slice(0, 200), unitPrice: unit, qty, lineTotal: unit * qty
    };
  });
}

// เศษสตางค์ที่ไม่ซ้ำกับออเดอร์ค้างจ่ายยอดเดียวกัน
function pickSatang(total) {
  const since = Date.now() - 48 * 3600e3;
  const used = new Set(ORDERS
    .filter((o) => ['unpaid', 'pending_check'].includes(o.payment_status) && o.total === total && Date.parse(o.created_at) > since)
    .map((o) => Math.round((o.discount || 0) * 100)));
  for (let s = 1; s <= 99; s++) if (!used.has(s)) return s;
  return 0;
}

function nextOrderNo(prefix) {
  const head = `${prefix}-${ymdTH()}-`;
  const nums = ORDERS.filter((o) => o.order_no.startsWith(head)).map((o) => parseInt(o.order_no.split('-').pop(), 10) || 0);
  return head + String((nums.length ? Math.max(...nums) : 0) + 1).padStart(3, '0');
}

app.post('/api/orders', async (req, res) => {
  try {
    if (!STORE) return res.status(503).json({ ok: false, message: 'ร้านยังไม่ได้ตั้งค่าเมนู กรุณาติดต่อร้าน' });
    const s = STORE.settings || {};
    if (s.acceptingOrders === false) return res.status(400).json({ ok: false, message: 'ร้านปิดรับออเดอร์ชั่วคราว' });
    const pp = String(s.promptpayId || '').replace(/\D/g, '');
    if (!/^(\d{10}|\d{13})$/.test(pp) || /^0+$/.test(pp)) return res.status(503).json({ ok: false, message: 'ร้านยังไม่ได้ตั้งค่าเลขพร้อมเพย์' });

    const { customer = {}, fulfillment = {}, items = [] } = req.body || {};
    const name = String(customer.name || '').trim().slice(0, 60);
    const phone = String(customer.phone || '').replace(/\D/g, '');
    if (!name) return res.status(400).json({ ok: false, message: 'กรุณากรอกชื่อผู้สั่ง' });
    if (!/^0\d{8,9}$/.test(phone)) return res.status(400).json({ ok: false, message: 'เบอร์โทรไม่ถูกต้อง' });
    if (!Array.isArray(items) || !items.length || items.length > 50) return res.status(400).json({ ok: false, message: 'ไม่มีรายการสินค้า' });

    const lines = priceItems(items, Number(s.maxQtyPerItem) || 20);
    const method = fulfillment.method === 'delivery' ? 'delivery' : 'pickup';
    const address = method === 'delivery' ? String(fulfillment.address || '').trim().slice(0, 300) : null;
    if (method === 'delivery' && (!address || address.length < 10)) return res.status(400).json({ ok: false, message: 'กรุณากรอกที่อยู่จัดส่ง' });

    const subtotal = lines.reduce((t, l) => t + l.lineTotal, 0);
    const deliveryFee = method === 'delivery' ? Number(s.deliveryFee) || 0 : 0;
    const total = subtotal + deliveryFee;
    if (total <= 0) return res.status(400).json({ ok: false, message: 'ยอดรวมไม่ถูกต้อง' });
    const satang = total >= 1 ? pickSatang(total) : 0;

    const order = {
      order_no: nextOrderNo((s.orderPrefix || 'SD').toUpperCase()),
      created_at: nowISO(), updated_at: nowISO(),
      customer_name: name, customer_phone: phone,
      fulfillment_method: method, delivery_address: address,
      note: String(fulfillment.note || '').trim().slice(0, 200) || null,
      items: lines,
      total_qty: lines.reduce((t, l) => t + l.qty, 0),
      subtotal, delivery_fee: deliveryFee, total,
      discount: satang / 100,
      pay_amount: Number((total - satang / 100).toFixed(2)),
      promptpay_id: pp,
      payment_status: 'unpaid',
      status: 'awaiting_payment'
    };
    ORDERS.unshift(order);
    await saveOrders(order);
    res.json({ ok: true, order });
  } catch (e) {
    res.status(400).json({ ok: false, message: e.message });
  }
});

/* ---------- ตรวจสลิป SlipOK ---------- */
const SLIP_ERRORS = {
  1006: 'รูปภาพไม่ถูกต้อง',
  1007: 'ไม่พบ QR Code ในรูป กรุณาแนบสลิปที่เห็น QR ชัดเจน',
  1008: 'QR ในรูปไม่ใช่ QR ของสลิปโอนเงิน',
  1010: 'ธนาคารยังไม่อัปเดตข้อมูลการโอน กรุณารอ 1-2 นาทีแล้วลองใหม่',
  1012: 'สลิปนี้เคยถูกใช้ไปแล้ว (สลิปซ้ำ)',
  1013: 'ยอดเงินในสลิปไม่ตรงกับยอดที่ต้องชำระ',
  1014: 'บัญชีผู้รับในสลิปไม่ใช่บัญชีของร้าน'
};

async function verifySlip(file, amount) {
  if (!env.SLIPOK_BRANCH_ID || !env.SLIPOK_API_KEY) throw new Error('ยังไม่ได้ตั้งค่า SlipOK');
  const fd = new FormData();
  fd.append('files', new Blob([file.buffer], { type: file.mimetype || 'image/jpeg' }), 'slip.jpg');
  fd.append('amount', String(amount));
  fd.append('log', 'true');
  const r = await fetch(`https://api.slipok.com/api/line/apikey/${env.SLIPOK_BRANCH_ID}`, {
    method: 'POST', headers: { 'x-authorization': env.SLIPOK_API_KEY }, body: fd
  });
  if (r.status === 401 || r.status === 403 || r.status >= 500) throw new Error('SlipOK HTTP ' + r.status);
  const j = await r.json().catch(() => ({}));
  if (!j.success) return { ok: false, message: SLIP_ERRORS[j.code] || j.message || 'ตรวจสอบสลิปไม่ผ่าน' };
  const d = j.data || {};
  if (Math.abs(Number(d.amount) - Number(amount)) > 0.001)
    return { ok: false, message: `ยอดในสลิป ${money(d.amount)} บาท ไม่ตรงกับยอดที่ต้องชำระ ${money(amount)} บาท` };
  return { ok: true, transRef: d.transRef, amount: Number(d.amount), sender: d.sender?.displayName || d.sender?.name || '', bank: d.sendingBank || '' };
}

const processing = new Set();
app.post('/api/orders/:no/slip', upload.single('slip'), async (req, res) => {
  const o = ORDERS.find((x) => x.order_no === req.params.no);
  if (!o) return res.status(404).json({ ok: false, message: 'ไม่พบออเดอร์นี้' });
  if (o.status === 'cancelled') return res.status(400).json({ ok: false, message: 'ออเดอร์นี้ถูกยกเลิกแล้ว' });
  if (['paid', 'paid_manual'].includes(o.payment_status)) return res.json({ ok: true, order: o, verified: true });
  if (!req.file) return res.status(400).json({ ok: false, message: 'กรุณาแนบรูปสลิป' });
  if (processing.has(o.order_no)) return res.status(409).json({ ok: false, message: 'กำลังตรวจสอบสลิปอยู่ กรุณารอสักครู่' });

  processing.add(o.order_no);
  try {
    let check;
    try { check = await verifySlip(req.file, o.pay_amount); }
    catch (e) { console.error('SlipOK ใช้งานไม่ได้:', e.message); check = { ok: false, unavailable: true }; }

    if (!check.ok && !check.unavailable) return res.status(400).json({ ok: false, message: check.message });
    if (check.ok && ORDERS.some((x) => x.slip_ref && x.slip_ref === check.transRef && x.order_no !== o.order_no))
      return res.status(400).json({ ok: false, message: 'สลิปนี้เคยใช้ชำระออเดอร์อื่นไปแล้ว (สลิปซ้ำ)' });

    let slipUrl = null;
    try {
      slipUrl = (await google('saveSlip', { name: `${o.order_no}_${Date.now()}.jpg`, base64: req.file.buffer.toString('base64'), mime: req.file.mimetype })).url;
    } catch (e) { console.error('บันทึกรูปสลิปไม่สำเร็จ:', e.message); }

    o.slip_url = slipUrl || o.slip_url || null;
    o.updated_at = nowISO();
    if (check.ok) {
      Object.assign(o, { payment_status: 'paid', status: 'confirmed', paid_at: nowISO(), slip_ref: check.transRef, slip_sender: check.sender, slip_bank: check.bank, slip_amount: check.amount });
    } else {
      Object.assign(o, { payment_status: 'pending_check', status: 'pending_verification' });
    }
    await saveOrders(o);
    notifyLine(o).catch((e) => console.error('LINE error:', e.message));
    res.json({ ok: true, order: o, verified: !!check.ok });
  } catch (e) {
    res.status(500).json({ ok: false, message: 'บันทึกการชำระเงินไม่สำเร็จ: ' + e.message });
  } finally {
    processing.delete(o.order_no);
  }
});

/* ---------- หลังร้าน: ออเดอร์ ---------- */
const STATUSES = ['awaiting_payment', 'pending_verification', 'confirmed', 'preparing', 'ready', 'completed', 'cancelled'];

app.get('/api/admin/orders', requireAdmin, (req, res) => res.json({ ok: true, data: ORDERS.slice(0, 300) }));

app.patch('/api/admin/orders/:no', requireAdmin, async (req, res) => {
  const o = ORDERS.find((x) => x.order_no === req.params.no);
  if (!o) return res.status(404).json({ ok: false, message: 'ไม่พบออเดอร์' });
  const status = req.body?.status;
  if (!STATUSES.includes(status)) return res.status(400).json({ ok: false, message: 'สถานะไม่ถูกต้อง' });
  o.status = status;
  o.updated_at = nowISO();
  if (['confirmed', 'preparing', 'ready', 'completed'].includes(status) && o.payment_status !== 'paid') o.payment_status = 'paid_manual';
  try { await saveOrders(o); res.json({ ok: true, order: o }); }
  catch (e) { res.status(500).json({ ok: false, message: e.message }); }
});

/* ---------- LINE ---------- */
async function linePost(kind, body) {
  const r = await fetch(`https://api.line.me/v2/bot/message/${kind}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
    body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error(`LINE ${r.status}: ${await r.text()}`);
}

async function pushLine(text) {
  for (const to of String(env.LINE_TARGET_ID || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    await linePost('push', { to, messages: [{ type: 'text', text: text.slice(0, 4900) }] });
  }
}

function lineText(o) {
  const paid = o.payment_status === 'paid';
  const time = new Date(o.created_at).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'short', timeStyle: 'short' });
  const items = o.items.map((i, n) => {
    let s = `${n + 1}) ${i.name} ×${i.qty}  ฿${money(i.lineTotal)}`;
    if (i.addons?.length) s += `\n    ➕ ${i.addons.map((a) => a.name).join(', ')}`;
    if (i.note) s += `\n    📝 ${i.note}`;
    return s;
  }).join('\n');
  return [
    paid ? '🟢 ออเดอร์ใหม่ · จ่ายแล้ว ✅' : '🟡 ออเดอร์ใหม่ · ส่งสลิปแล้ว รอร้านตรวจ ⚠️',
    `🧾 #${o.order_no}  (${time})`,
    `👤 ${o.customer_name}  📞 ${o.customer_phone}`,
    o.fulfillment_method === 'delivery' ? `🛵 จัดส่ง: ${o.delivery_address}` : '🏠 รับหน้าร้าน',
    o.note ? `💬 ${o.note}` : null,
    '━━━━━━━━━━',
    items,
    '━━━━━━━━━━',
    `รวม ${o.total_qty} ชิ้น · ยอดโอน ฿${money(o.pay_amount)}`,
    paid ? `💳 ผู้โอน: ${o.slip_sender || '-'} (${o.slip_bank || '-'})\n🔖 Ref: ${o.slip_ref}`
         : '❗ ระบบตรวจสลิปอัตโนมัติขัดข้อง กรุณาเช็คยอดในแอปธนาคาร',
    o.slip_url ? `📎 สลิป: ${o.slip_url}` : null
  ].filter(Boolean).join('\n');
}

async function notifyLine(o) {
  if (!env.LINE_CHANNEL_ACCESS_TOKEN || !env.LINE_TARGET_ID) return;
  await pushLine(lineText(o));
}

app.post('/api/admin/test-line', requireAdmin, async (req, res) => {
  if (!env.LINE_CHANNEL_ACCESS_TOKEN || !env.LINE_TARGET_ID)
    return res.status(400).json({ ok: false, message: 'ยังไม่ได้ตั้งค่า LINE_CHANNEL_ACCESS_TOKEN / LINE_TARGET_ID บน Render' });
  try { await pushLine(`✅ ทดสอบแจ้งเตือนจากร้าน ${STORE?.settings?.shopName || ''} สำเร็จ!`); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ ok: false, message: e.message }); }
});

// พิมพ์ "id" ในแชท/กลุ่มที่มีบอท แล้วบอทจะตอบ ID กลับมา
app.post('/api/line/webhook', async (req, res) => {
  res.sendStatus(200);
  for (const ev of req.body?.events || []) {
    if (ev.type !== 'message' || ev.message?.type !== 'text' || ev.message.text.trim().toLowerCase() !== 'id') continue;
    const id = ev.source?.groupId || ev.source?.roomId || ev.source?.userId;
    await linePost('reply', { replyToken: ev.replyToken, messages: [{ type: 'text', text: `ID สำหรับ LINE_TARGET_ID:\n${id}` }] }).catch(() => {});
  }
});

app.listen(PORT, () => {
  console.log('Server running on port ' + PORT);
  ensureLoaded().catch((e) => console.error('โหลดข้อมูลครั้งแรกไม่สำเร็จ:', e.message));
});