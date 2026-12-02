// Colis Relais — enlèvement de colis à domicile et dépôt en point relais
// Aucune dépendance externe : Node >= 22.5 (http + SQLite intégrés)
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

// ---------- Configuration (variables d'environnement) ----------
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const DRIVER_PIN = process.env.DRIVER_PIN || '1234';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const TZ = 'Europe/Paris';
const MAX_BODY = 12 * 1024 * 1024; // 12 Mo (fichiers en base64)
const MAX_FILE = 6 * 1024 * 1024;  // 6 Mo par fichier

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------- Base de données ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'colis.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT UNIQUE NOT NULL,
    created_at TEXT NOT NULL,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT,
    address TEXT NOT NULL,
    postal_code TEXT NOT NULL,
    city TEXT NOT NULL,
    date TEXT NOT NULL,
    slot TEXT NOT NULL,
    carrier TEXT NOT NULL,
    parcels INTEGER NOT NULL,
    label_file TEXT,
    notes TEXT,
    price_cents INTEGER NOT NULL,
    payment_method TEXT NOT NULL,
    payment_status TEXT NOT NULL,
    stripe_session_id TEXT,
    status TEXT NOT NULL,
    picked_at TEXT,
    dropped_at TEXT,
    proof_file TEXT,
    driver_note TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_orders_date ON orders(date);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

const DEFAULT_SETTINGS = {
  brand_name: 'Colis Relais',
  tagline: 'On récupère vos colis chez vous et on les dépose en point relais.',
  city_label: 'Marseille',
  base_price_cents: 400,
  extra_parcel_cents: 150,
  max_parcels: 10,
  postal_codes: ['13001', '13002', '13003', '13004', '13005', '13006', '13007', '13008', '13009', '13010', '13011', '13012', '13013', '13014', '13015', '13016'],
  slots: ['09:00-12:00', '12:00-15:00', '15:00-18:00', '18:00-20:00'],
  max_per_slot: 8,
  days_ahead: 14,
  closed_weekdays: [0], // 0 = dimanche
  carriers: ['Vinted Go', 'Mondial Relay', 'Relais Colis', 'Colissimo', 'Chronopost', 'UPS', 'Autre'],
  allow_cash: true,
  waitlist_mode: true, // liste d'attente : inscriptions sans enlèvement réel
  contact_phone: '',
  contact_email: '',
};

function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const s = { ...DEFAULT_SETTINGS };
  for (const r of rows) { try { s[r.key] = JSON.parse(r.value); } catch { /* ignore */ } }
  return s;
}
function saveSettings(patch) {
  const stmt = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [k, v] of Object.entries(patch)) {
    if (k in DEFAULT_SETTINGS) stmt.run(k, JSON.stringify(v));
  }
}

// ---------- Utilitaires ----------
const STATUSES = ['attente', 'nouvelle', 'confirmee', 'recuperee', 'deposee', 'annulee'];
const PAYMENT_STATUSES = ['en_attente', 'payee', 'a_encaisser', 'remboursee'];

function nowIso() { return new Date().toISOString(); }
function parisParts(d = new Date()) {
  const f = new Intl.DateTimeFormat('fr-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function weekday(dateStr) { return new Date(dateStr + 'T12:00:00Z').getUTCDay(); }
function slotStartMinutes(slot) { const [h, m] = slot.split('-')[0].split(':').map(Number); return h * 60 + (m || 0); }
function genCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c = '';
  const bytes = crypto.randomBytes(8);
  for (const b of bytes) c += alphabet[b % alphabet.length];
  return c;
}
function priceFor(parcels, s) { return s.base_price_cents + Math.max(0, parcels - 1) * s.extra_parcel_cents; }
function clean(v, max = 200) { return String(v ?? '').trim().slice(0, max); }

function json(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
function redirect(res, to) { res.writeHead(302, { Location: to }); res.end(); }

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Fichier trop volumineux'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('JSON invalide'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

// Fichiers envoyés en data URL base64 (étiquette, photo de preuve)
const ALLOWED_MIME = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic' };
function saveDataUrl(dataUrl, prefix) {
  if (!dataUrl) return null;
  const m = /^data:([\w/+.-]+);base64,(.+)$/s.exec(String(dataUrl));
  if (!m || !ALLOWED_MIME[m[1]]) throw Object.assign(new Error('Format de fichier non accepté (PDF, JPG, PNG, WEBP)'), { status: 400 });
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > MAX_FILE) throw Object.assign(new Error('Fichier trop volumineux (6 Mo max)'), { status: 413 });
  const name = `${prefix}-${crypto.randomBytes(10).toString('hex')}.${ALLOWED_MIME[m[1]]}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return name;
}

// ---------- Sessions (cookie signé) ----------
function sign(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  return `${data}.${mac}`;
}
function verify(token) {
  if (!token || !token.includes('.')) return null;
  const [data, mac] = token.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  try {
    const p = JSON.parse(Buffer.from(data, 'base64url').toString());
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
}
function getCookie(req, name) {
  const c = req.headers.cookie || '';
  for (const part of c.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}
function getRole(req) { const s = verify(getCookie(req, 'cr_session')); return s ? s.role : null; }
function requireRole(req, res, roles) {
  const role = getRole(req);
  if (!role || !roles.includes(role)) { json(res, 401, { error: 'Non autorisé' }); return null; }
  return role;
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---------- Anti-abus simple (par IP) ----------
const hits = new Map();
function rateLimit(req, key, max, windowMs) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const k = `${key}:${ip}`; const now = Date.now();
  const arr = (hits.get(k) || []).filter(t => now - t < windowMs);
  arr.push(now); hits.set(k, arr);
  return arr.length <= max;
}

// ---------- Créneaux disponibles ----------
function availability(date, s) {
  const today = parisParts();
  const counts = Object.fromEntries(
    db.prepare("SELECT slot, COUNT(*) AS n FROM orders WHERE date = ? AND status != 'annulee' GROUP BY slot").all(date).map(r => [r.slot, r.n])
  );
  return s.slots.map(slot => {
    const taken = counts[slot] || 0;
    let available = taken < s.max_per_slot;
    if (date === today.date && slotStartMinutes(slot) <= today.minutes + 30) available = false;
    return { slot, remaining: Math.max(0, s.max_per_slot - taken), available };
  });
}
function dateAllowed(date, s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const today = parisParts().date;
  if (date < today || date > addDays(today, s.days_ahead)) return false;
  return !s.closed_weekdays.includes(weekday(date));
}

// ---------- Stripe (optionnel, sans SDK) ----------
async function stripe(method, endpoint, params) {
  const filtered = params ? Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== '')) : null;
  const body = filtered ? new URLSearchParams(filtered).toString() : undefined;
  const r = await fetch(`https://api.stripe.com/v1/${endpoint}`, {
    method,
    headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || 'Erreur Stripe');
  return data;
}
async function createCheckout(order, s) {
  return stripe('POST', 'checkout/sessions', {
    mode: 'payment',
    'line_items[0][price_data][currency]': 'eur',
    'line_items[0][price_data][unit_amount]': String(order.price_cents),
    'line_items[0][price_data][product_data][name]': `${s.brand_name} — enlèvement de ${order.parcels} colis`,
    'line_items[0][price_data][product_data][description]': `${order.date} · ${order.slot} · ${order.carrier}`,
    'line_items[0][quantity]': '1',
    customer_email: order.email || undefined,
    client_reference_id: order.code,
    'metadata[code]': order.code,
    success_url: `${PUBLIC_URL}/api/stripe/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${PUBLIC_URL}/suivi.html?code=${order.code}&annule=1`,
  });
}

// ---------- Représentations ----------
function publicOrder(o) {
  return {
    code: o.code, created_at: o.created_at, name: o.name.split(' ')[0], date: o.date, slot: o.slot,
    carrier: o.carrier, parcels: o.parcels, price_cents: o.price_cents, payment_method: o.payment_method,
    payment_status: o.payment_status, status: o.status, picked_at: o.picked_at, dropped_at: o.dropped_at,
    has_proof: !!o.proof_file,
  };
}

// ---------- Fichiers statiques ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  if (pathname === '/admin') pathname = '/admin.html';
  if (pathname === '/livreur') pathname = '/livreur.html';
  if (pathname === '/suivi') pathname = '/suivi.html';
  const file = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Page introuvable'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

// ---------- Routes API ----------
async function handleApi(req, res, url) {
  const p = url.pathname; const m = req.method;
  const s = getSettings();

  // Configuration publique
  if (p === '/api/config' && m === 'GET') {
    const today = parisParts().date;
    const dates = [];
    for (let i = 0; i <= s.days_ahead; i++) { const d = addDays(today, i); if (dateAllowed(d, s)) dates.push(d); }
    return json(res, 200, {
      brand_name: s.brand_name, tagline: s.tagline, city_label: s.city_label,
      base_price_cents: s.base_price_cents, extra_parcel_cents: s.extra_parcel_cents, max_parcels: s.max_parcels,
      postal_codes: s.postal_codes, carriers: s.carriers, slots: s.slots, dates,
      online_payment: !!STRIPE_SECRET_KEY, allow_cash: s.allow_cash, waitlist_mode: !!s.waitlist_mode,
      contact_phone: s.contact_phone, contact_email: s.contact_email,
    });
  }

  if (p === '/api/availability' && m === 'GET') {
    const date = url.searchParams.get('date') || '';
    if (!dateAllowed(date, s)) return json(res, 400, { error: 'Date non disponible' });
    return json(res, 200, { date, slots: availability(date, s) });
  }

  // Création d'une commande
  if (p === '/api/orders' && m === 'POST') {
    if (!rateLimit(req, 'order', 10, 60 * 60 * 1000)) return json(res, 429, { error: 'Trop de demandes, réessayez plus tard.' });
    const b = await readBody(req);
    const o = {
      name: clean(b.name, 80), phone: clean(b.phone, 30), email: clean(b.email, 120),
      address: clean(b.address, 200), postal_code: clean(b.postal_code, 10), city: clean(b.city, 80),
      date: clean(b.date, 10), slot: clean(b.slot, 20), carrier: clean(b.carrier, 40),
      parcels: Number.parseInt(b.parcels, 10), notes: clean(b.notes, 500),
      payment_method: b.payment_method === 'online' ? 'online' : 'cash',
    };
    const waitlist = !!s.waitlist_mode;
    if (waitlist) { o.date = ''; o.slot = ''; o.payment_method = 'cash'; }
    const errors = [];
    if (o.name.length < 2) errors.push('Nom requis');
    if (!/^[+\d][\d .-]{8,}$/.test(o.phone)) errors.push('Téléphone invalide');
    if (o.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(o.email)) errors.push('Email invalide');
    if (o.address.length < 5) errors.push('Adresse requise');
    if (!s.postal_codes.includes(o.postal_code)) errors.push(`Nous ne couvrons pas encore le code postal ${o.postal_code || '?'}`);
    if (o.city.length < 2) errors.push('Ville requise');
    if (!waitlist && !dateAllowed(o.date, s)) errors.push('Date non disponible');
    if (!waitlist && !s.slots.includes(o.slot)) errors.push('Créneau invalide');
    if (!s.carriers.includes(o.carrier)) errors.push('Transporteur invalide');
    if (!Number.isInteger(o.parcels) || o.parcels < 1 || o.parcels > s.max_parcels) errors.push(`Nombre de colis entre 1 et ${s.max_parcels}`);
    if (!waitlist && o.payment_method === 'online' && !STRIPE_SECRET_KEY) errors.push('Paiement en ligne indisponible');
    if (!waitlist && o.payment_method === 'cash' && !s.allow_cash) errors.push('Paiement à la remise indisponible');
    if (!b.accept_terms) errors.push('Vous devez accepter les conditions');
    if (!errors.length && !waitlist) {
      const slot = availability(o.date, s).find(x => x.slot === o.slot);
      if (!slot || !slot.available) errors.push('Ce créneau est complet, choisissez-en un autre');
    }
    if (errors.length) return json(res, 400, { error: errors.join(' · ') });

    o.label_file = saveDataUrl(b.label, 'etiquette');
    o.price_cents = priceFor(o.parcels, s);
    o.code = genCode();
    o.created_at = nowIso();
    o.payment_status = waitlist ? 'en_attente' : (o.payment_method === 'online' ? 'en_attente' : 'a_encaisser');
    o.status = waitlist ? 'attente' : (o.payment_method === 'online' ? 'nouvelle' : 'confirmee');

    db.prepare(`INSERT INTO orders (code, created_at, name, phone, email, address, postal_code, city, date, slot, carrier, parcels, label_file, notes, price_cents, payment_method, payment_status, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      o.code, o.created_at, o.name, o.phone, o.email, o.address, o.postal_code, o.city, o.date, o.slot, o.carrier,
      o.parcels, o.label_file, o.notes, o.price_cents, o.payment_method, o.payment_status, o.status);

    if (!waitlist && o.payment_method === 'online') {
      try {
        const session = await createCheckout(o, s);
        db.prepare('UPDATE orders SET stripe_session_id = ? WHERE code = ?').run(session.id, o.code);
        return json(res, 201, { code: o.code, checkout_url: session.url });
      } catch (e) {
        db.prepare("UPDATE orders SET status = 'annulee' WHERE code = ?").run(o.code);
        return json(res, 502, { error: `Paiement impossible : ${e.message}` });
      }
    }
    return json(res, 201, { code: o.code });
  }

  // Retour de paiement Stripe
  if (p === '/api/stripe/success' && m === 'GET') {
    const sid = url.searchParams.get('session_id') || '';
    const o = db.prepare('SELECT * FROM orders WHERE stripe_session_id = ?').get(sid);
    if (!o) return redirect(res, '/');
    try {
      const session = await stripe('GET', `checkout/sessions/${encodeURIComponent(sid)}`);
      if (session.payment_status === 'paid' && o.payment_status !== 'payee') {
        db.prepare("UPDATE orders SET payment_status = 'payee', status = CASE WHEN status = 'nouvelle' THEN 'confirmee' ELSE status END WHERE id = ?").run(o.id);
      }
    } catch { /* la page de suivi affichera l'état */ }
    return redirect(res, `/suivi.html?code=${o.code}&merci=1`);
  }

  // Suivi client
  let mt = /^\/api\/orders\/([A-Z0-9]{8})$/.exec(p);
  if (mt && m === 'GET') {
    const o = db.prepare('SELECT * FROM orders WHERE code = ?').get(mt[1]);
    if (!o) return json(res, 404, { error: 'Commande introuvable' });
    return json(res, 200, publicOrder(o));
  }
  mt = /^\/api\/orders\/([A-Z0-9]{8})\/cancel$/.exec(p);
  if (mt && m === 'POST') {
    const b = await readBody(req);
    const o = db.prepare('SELECT * FROM orders WHERE code = ?').get(mt[1]);
    if (!o) return json(res, 404, { error: 'Commande introuvable' });
    const digits = x => String(x).replace(/\D/g, '').slice(-4);
    if (digits(b.phone || '') !== digits(o.phone)) return json(res, 403, { error: 'Le numéro de téléphone ne correspond pas' });
    if (!['attente', 'nouvelle', 'confirmee'].includes(o.status)) return json(res, 400, { error: 'Cette commande ne peut plus être annulée' });
    db.prepare("UPDATE orders SET status = 'annulee' WHERE id = ?").run(o.id);
    return json(res, 200, { ok: true, refund_needed: o.payment_status === 'payee' });
  }

  // Connexion / déconnexion
  if (p === '/api/login' && m === 'POST') {
    if (!rateLimit(req, 'login', 10, 15 * 60 * 1000)) return json(res, 429, { error: 'Trop de tentatives, attendez 15 minutes.' });
    const b = await readBody(req);
    let role = null;
    if (b.role === 'admin' && safeEqual(b.password || '', ADMIN_PASSWORD)) role = 'admin';
    if (b.role === 'livreur' && (safeEqual(b.password || '', DRIVER_PIN) || safeEqual(b.password || '', ADMIN_PASSWORD))) role = 'livreur';
    if (!role) return json(res, 401, { error: 'Mot de passe incorrect' });
    const token = sign({ role, exp: Date.now() + 7 * 24 * 3600 * 1000 });
    const secure = PUBLIC_URL.startsWith('https') ? '; Secure' : '';
    return json(res, 200, { role }, { 'Set-Cookie': `cr_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 3600}${secure}` });
  }
  if (p === '/api/logout' && m === 'POST') {
    return json(res, 200, { ok: true }, { 'Set-Cookie': 'cr_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
  }
  if (p === '/api/me' && m === 'GET') return json(res, 200, { role: getRole(req) });

  // ---- Livreur ----
  if (p === '/api/driver/orders' && m === 'GET') {
    if (!requireRole(req, res, ['livreur', 'admin'])) return;
    const date = url.searchParams.get('date') || parisParts().date;
    const rows = db.prepare(`SELECT * FROM orders WHERE date = ? AND status IN ('confirmee','recuperee','deposee') ORDER BY slot, postal_code, id`).all(date);
    return json(res, 200, { date, orders: rows });
  }
  mt = /^\/api\/driver\/orders\/(\d+)$/.exec(p);
  if (mt && m === 'POST') {
    if (!requireRole(req, res, ['livreur', 'admin'])) return;
    const b = await readBody(req);
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(mt[1]));
    if (!o) return json(res, 404, { error: 'Commande introuvable' });
    if (b.action === 'recuperee') {
      if (o.status !== 'confirmee') return json(res, 400, { error: 'Statut incompatible' });
      db.prepare("UPDATE orders SET status = 'recuperee', picked_at = ?, driver_note = COALESCE(?, driver_note) WHERE id = ?").run(nowIso(), b.note ? clean(b.note, 300) : null, o.id);
    } else if (b.action === 'deposee') {
      if (!['confirmee', 'recuperee'].includes(o.status)) return json(res, 400, { error: 'Statut incompatible' });
      const proof = saveDataUrl(b.proof, 'preuve');
      if (!proof && !o.proof_file) return json(res, 400, { error: 'Photo du reçu de dépôt obligatoire' });
      db.prepare("UPDATE orders SET status = 'deposee', dropped_at = ?, picked_at = COALESCE(picked_at, ?), proof_file = COALESCE(?, proof_file), driver_note = COALESCE(?, driver_note) WHERE id = ?")
        .run(nowIso(), nowIso(), proof, b.note ? clean(b.note, 300) : null, o.id);
    } else if (b.action === 'encaissee') {
      db.prepare("UPDATE orders SET payment_status = 'payee' WHERE id = ? AND payment_status = 'a_encaisser'").run(o.id);
    } else return json(res, 400, { error: 'Action inconnue' });
    return json(res, 200, db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id));
  }

  // ---- Admin ----
  if (p === '/api/admin/orders' && m === 'GET') {
    if (!requireRole(req, res, ['admin'])) return;
    const where = []; const args = [];
    const st = url.searchParams.get('status'); if (st && STATUSES.includes(st)) { where.push('status = ?'); args.push(st); }
    const from = url.searchParams.get('from'); if (from) { where.push('date >= ?'); args.push(from); }
    const to = url.searchParams.get('to'); if (to) { where.push('date <= ?'); args.push(to); }
    const q = url.searchParams.get('q'); if (q) { where.push('(name LIKE ? OR phone LIKE ? OR code LIKE ? OR address LIKE ?)'); const like = `%${q}%`; args.push(like, like, like, like); }
    const rows = db.prepare(`SELECT * FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY date DESC, slot, id DESC LIMIT 500`).all(...args);
    return json(res, 200, { orders: rows });
  }
  mt = /^\/api\/admin\/orders\/(\d+)$/.exec(p);
  if (mt && m === 'PATCH') {
    if (!requireRole(req, res, ['admin'])) return;
    const b = await readBody(req);
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(mt[1]));
    if (!o) return json(res, 404, { error: 'Commande introuvable' });
    if (b.status && STATUSES.includes(b.status)) db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(b.status, o.id);
    if (b.payment_status && PAYMENT_STATUSES.includes(b.payment_status)) db.prepare('UPDATE orders SET payment_status = ? WHERE id = ?').run(b.payment_status, o.id);
    return json(res, 200, db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id));
  }
  if (p === '/api/admin/stats' && m === 'GET') {
    if (!requireRole(req, res, ['admin'])) return;
    const today = parisParts().date;
    const monthStart = today.slice(0, 8) + '01';
    const one = (sql, ...a) => db.prepare(sql).get(...a);
    return json(res, 200, {
      today: one("SELECT COUNT(*) n, COALESCE(SUM(parcels),0) parcels FROM orders WHERE date = ? AND status != 'annulee'", today),
      upcoming: one("SELECT COUNT(*) n FROM orders WHERE date > ? AND status IN ('nouvelle','confirmee')", today),
      waitlist: one("SELECT COUNT(*) n, COALESCE(SUM(parcels),0) parcels, COUNT(DISTINCT phone) people FROM orders WHERE status = 'attente'"),
      waitlist_by_cp: db.prepare("SELECT postal_code, COUNT(*) n FROM orders WHERE status = 'attente' GROUP BY postal_code ORDER BY n DESC LIMIT 8").all(),
      month: one("SELECT COUNT(*) n, COALESCE(SUM(parcels),0) parcels, COALESCE(SUM(CASE WHEN payment_status='payee' THEN price_cents END),0) revenue, COALESCE(SUM(CASE WHEN payment_status='a_encaisser' THEN price_cents END),0) to_collect FROM orders WHERE date >= ? AND status != 'annulee'", monthStart),
      all: one("SELECT COUNT(*) n, COALESCE(SUM(CASE WHEN payment_status='payee' THEN price_cents END),0) revenue FROM orders WHERE status != 'annulee'"),
      by_carrier: db.prepare("SELECT carrier, COUNT(*) n FROM orders WHERE status != 'annulee' AND date >= ? GROUP BY carrier ORDER BY n DESC").all(monthStart),
      by_day: db.prepare("SELECT date, COUNT(*) n, COALESCE(SUM(price_cents),0) amount FROM orders WHERE status != 'annulee' AND date >= ? AND date <= ? GROUP BY date ORDER BY date").all(addDays(today, -13), today),
    });
  }
  if (p === '/api/admin/settings') {
    if (!requireRole(req, res, ['admin'])) return;
    if (m === 'GET') return json(res, 200, { settings: s, stripe_enabled: !!STRIPE_SECRET_KEY });
    if (m === 'PUT') {
      const b = await readBody(req);
      const patch = {};
      const str = (k, max) => { if (typeof b[k] === 'string') patch[k] = clean(b[k], max); };
      const int = (k, min, max) => { const n = Number.parseInt(b[k], 10); if (Number.isInteger(n) && n >= min && n <= max) patch[k] = n; };
      const list = (k, re) => { if (Array.isArray(b[k])) patch[k] = [...new Set(b[k].map(x => clean(x, 40)).filter(x => x && (!re || re.test(x))))]; };
      str('brand_name', 60); str('tagline', 200); str('city_label', 100); str('contact_phone', 30); str('contact_email', 120);
      int('base_price_cents', 0, 100000); int('extra_parcel_cents', 0, 100000); int('max_parcels', 1, 100);
      int('max_per_slot', 1, 500); int('days_ahead', 1, 90);
      list('postal_codes', /^\d{5}$/); 
      const hm = t => { const r = /^(\d{1,2})(?:[:h](\d{2})?)?$/i.exec(t); return r ? `${r[1].padStart(2, '0')}:${r[2] || '00'}` : t; };
      if (Array.isArray(b.slots)) b.slots = b.slots.map(x => String(x).replace(/\s+/g, '').split('-').map(hm).join('-'));
      list('slots', /^\d{2}:\d{2}-\d{2}:\d{2}$/); list('carriers');
      if (Array.isArray(b.closed_weekdays)) patch.closed_weekdays = b.closed_weekdays.map(Number).filter(n => n >= 0 && n <= 6);
      if (typeof b.allow_cash === 'boolean') patch.allow_cash = b.allow_cash;
      if (typeof b.waitlist_mode === 'boolean') patch.waitlist_mode = b.waitlist_mode;
      if (patch.slots && !patch.slots.length) delete patch.slots;
      if (patch.carriers && !patch.carriers.length) delete patch.carriers;
      saveSettings(patch);
      return json(res, 200, { settings: getSettings() });
    }
  }
  if (p === '/api/admin/export.csv' && m === 'GET') {
    if (!requireRole(req, res, ['admin'])) return;
    const rows = db.prepare('SELECT * FROM orders ORDER BY date, slot, id').all();
    const cols = ['code', 'created_at', 'date', 'slot', 'status', 'name', 'phone', 'email', 'address', 'postal_code', 'city', 'carrier', 'parcels', 'price_cents', 'payment_method', 'payment_status', 'picked_at', 'dropped_at', 'notes', 'driver_note'];
    const esc = v => { const t = v == null ? '' : String(v); return /[";\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    const csv = '﻿' + [cols.join(';'), ...rows.map(r => cols.map(c => c === 'price_cents' ? (r[c] / 100).toFixed(2).replace('.', ',') : esc(r[c])).join(';'))].join('\n');
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="commandes-${parisParts().date}.csv"` });
    return res.end(csv);
  }

  return json(res, 404, { error: 'Route inconnue' });
}

// Fichiers privés (étiquettes, preuves)
function serveUpload(req, res, name) {
  const role = getRole(req);
  if (!role) { res.writeHead(401); return res.end('Non autorisé'); }
  if (!/^[a-z]+-[a-f0-9]{20}\.(pdf|jpg|png|webp|heic)$/.test(name)) { res.writeHead(404); return res.end(); }
  const file = path.join(UPLOAD_DIR, name);
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end(); }
    const ext = path.extname(name).slice(1);
    const types = { pdf: 'application/pdf', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic' };
    res.writeHead(200, { 'Content-Type': types[ext], 'Cache-Control': 'private, max-age=3600' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/fichiers/')) return serveUpload(req, res, url.pathname.slice('/fichiers/'.length));
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return serveStatic(req, res, decodeURIComponent(url.pathname));
  } catch (e) {
    if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : 'Erreur serveur' });
    if (!e.status) console.error(e);
  }
});

server.listen(PORT, () => {
  console.log(`Colis Relais en ligne sur ${PUBLIC_URL} (port ${PORT})`);
  if (!process.env.ADMIN_PASSWORD) console.warn('⚠️  ADMIN_PASSWORD non défini : mot de passe admin par défaut "admin123" — à changer avant la mise en ligne.');
  if (!STRIPE_SECRET_KEY) console.log('ℹ️  STRIPE_SECRET_KEY absent : seul le paiement à la remise est proposé.');
});
