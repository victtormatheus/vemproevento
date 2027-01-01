// VemProEvento — app standalone (Node >= 22, sem framework)
// Env vars: PORT, MP_ACCESS_TOKEN, APP_URL, DATABASE_URL (Postgres externo; sem ela usa SQLite local),
// SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM, DB_PATH
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const MP_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const APP_URL = (process.env.APP_URL || '').replace(/\/$/, '');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'vemproevento.db');
const FEE = 0.10; // taxa VemProEvento: 10%, só quando vende
// Piso de compra paga: abaixo de R$ 1,00 o Checkout Pro pode esconder o Pix
// (mínimo do meio de pagamento). Ingresso pago tem que ser >= R$ 1,00; 0 = grátis.
const MP_MIN_PAID = 1.00;

// Banco de dados:
// - Com DATABASE_URL: Postgres externo (Neon/Supabase free) — os dados NÃO
//   zeram em deploy/reinício do Render. É o modo de produção.
// - Sem DATABASE_URL: SQLite em arquivo local (dev/teste; no Render free o
//   disco é efêmero e zera). A API await db.prepare(sql).get/all/run é a mesma.
// channel_binding (que o Neon acrescenta) não funciona no pooler — remove.
const DATABASE_URL = (process.env.DATABASE_URL || '').replace(/([?&])channel_binding=[^&]*&?/, '$1').replace(/[?&]$/, '');
let pool = null, sqlite = null;
if (DATABASE_URL) {
  const { Pool } = require('pg');
  pool = new Pool({
    connectionString: DATABASE_URL,
    // Neon/Supabase exigem SSL; banco local de teste, não.
    ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false },
    max: 5,
    connectionTimeoutMillis: 15000, // Neon free "acorda" na 1ª conexão
  });
  pool.on('error', e => console.error('Postgres:', e.message));
} else {
  sqlite = new DatabaseSync(DB_PATH);
}
const cleanArgs = args => args.map(v => (v === undefined ? null : v));
function pgSql(sql) { // ? -> $1,$2... e INSERT devolve o id criado
  let i = 0;
  let out = sql.replace(/\?/g, () => '$' + (++i));
  const m = out.match(/^\s*INSERT INTO (\w+)/i);
  if (m && m[1] !== 'sessions' && !/RETURNING/i.test(out)) out += ' RETURNING id';
  return out;
}
const pgQuery = client => async (sql, args) => (await client.query(pgSql(sql), cleanArgs(args))).rows;
async function sqliteQuery(sql, args) {
  const st = sqlite.prepare(sql);
  if (/^\s*SELECT/i.test(sql)) return st.all(...cleanArgs(args));
  const r = st.run(...cleanArgs(args));
  return [{ id: Number(r.lastInsertRowid) }];
}
const prepareWith = query => sql => ({
  get: async (...args) => (await query(sql, args))[0],
  all: async (...args) => query(sql, args),
  run: async (...args) => { const rows = await query(sql, args); return { lastInsertRowid: rows[0]?.id ?? null }; },
});
const db = {
  prepare: prepareWith(pool ? pgQuery(pool) : sqliteQuery),
  exec: async sql => { if (pool) await pool.query(sql); else sqlite.exec(sql); },
  transaction: async fn => {
    if (!pool) {
      sqlite.exec('BEGIN');
      try { const r = await fn(db); sqlite.exec('COMMIT'); return r; }
      catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await fn({ prepare: prepareWith(pgQuery(client)) });
      await client.query('COMMIT');
      return r;
    } catch (e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
  },
};

const DDL = pool ? `
CREATE TABLE IF NOT EXISTS accounts (id SERIAL PRIMARY KEY, name TEXT, email TEXT UNIQUE, pass_hash TEXT, pix_key TEXT DEFAULT '', created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')));
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, account_id INTEGER);
CREATE TABLE IF NOT EXISTS events (id SERIAL PRIMARY KEY, owner_id INTEGER, title TEXT, description TEXT DEFAULT '', date TEXT, time TEXT DEFAULT '', city TEXT DEFAULT '', venue TEXT DEFAULT '', category TEXT DEFAULT 'Festas e Shows', cover TEXT DEFAULT '', created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')));
CREATE TABLE IF NOT EXISTS ticket_types (id SERIAL PRIMARY KEY, event_id INTEGER, name TEXT, price REAL, qty INTEGER);
CREATE TABLE IF NOT EXISTS orders (id SERIAL PRIMARY KEY, code TEXT UNIQUE, event_id INTEGER, buyer_name TEXT, buyer_email TEXT, total REAL, fee REAL, status TEXT DEFAULT 'pendente', mp_preference_id TEXT DEFAULT '', mp_payment_id TEXT DEFAULT '', payment_method TEXT DEFAULT '', pix_qr_code TEXT DEFAULT '', pix_qr_base64 TEXT DEFAULT '', pix_expires_at TEXT DEFAULT '', mp_init_point TEXT DEFAULT '', created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')));
CREATE TABLE IF NOT EXISTS tickets (id SERIAL PRIMARY KEY, order_id INTEGER, code TEXT UNIQUE, ticket_type_name TEXT, used INTEGER DEFAULT 0, used_at TEXT);
` : `
CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, pass_hash TEXT, pix_key TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, account_id INTEGER);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, owner_id INTEGER, title TEXT, description TEXT DEFAULT '', date TEXT, time TEXT DEFAULT '', city TEXT DEFAULT '', venue TEXT DEFAULT '', category TEXT DEFAULT 'Festas e Shows', cover TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS ticket_types (id INTEGER PRIMARY KEY, event_id INTEGER, name TEXT, price REAL, qty INTEGER);
CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY, code TEXT UNIQUE, event_id INTEGER, buyer_name TEXT, buyer_email TEXT, total REAL, fee REAL, status TEXT DEFAULT 'pendente', mp_preference_id TEXT DEFAULT '', mp_payment_id TEXT DEFAULT '', payment_method TEXT DEFAULT '', pix_qr_code TEXT DEFAULT '', pix_qr_base64 TEXT DEFAULT '', pix_expires_at TEXT DEFAULT '', mp_init_point TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS tickets (id INTEGER PRIMARY KEY, order_id INTEGER, code TEXT UNIQUE, ticket_type_name TEXT, used INTEGER DEFAULT 0, used_at TEXT);
`;

async function initDb() {
  await db.exec(DDL); // cria as tabelas na 1ª conexão (idempotente)
  if (!pool) { try { await db.exec("ALTER TABLE events ADD COLUMN cover TEXT DEFAULT ''"); } catch {} } // banco SQLite antigo
  // Colunas do Pix direto na página (bancos já existentes, Neon ou SQLite).
  for (const col of ['payment_method','pix_qr_code','pix_qr_base64','pix_expires_at','mp_init_point']) {
    try { await db.exec(pool
      ? `ALTER TABLE orders ADD COLUMN IF NOT EXISTS ${col} TEXT DEFAULT ''`
      : `ALTER TABLE orders ADD COLUMN ${col} TEXT DEFAULT ''`); } catch {}
  }
  // Evento de teste R$ 1,00 (só cria uma vez).
  // Era R$ 0,50, mas nesse valor o Checkout Pro abriu SEM a opção Pix
  // (só saldo/cartões/Google Pay) — R$ 1,00 é o menor valor seguro pro Pix aparecer.
  const existing = await await db.prepare("SELECT id FROM events WHERE LOWER(title) LIKE 'evento de teste%'").get();
  if (existing) {
    // Banco que já tinha o teste de R$ 0,50: sobe o preço e o título pra R$ 1,00.
    await await db.prepare("UPDATE ticket_types SET price=? WHERE event_id=? AND price>0 AND price<?").run(MP_MIN_PAID, existing.id, MP_MIN_PAID);
    await await db.prepare("UPDATE events SET title='Evento de teste — compra de R$ 1,00' WHERE id=?").run(existing.id);
  } else {
    const d = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
    const ev = await await db.prepare("INSERT INTO events (owner_id,title,description,date,time,city,venue) VALUES (NULL,?,?,?,?,?,?)")
      .run('Evento de teste — compra de R$ 1,00', 'Evento só pra testar a compra no Pix/cartão. Não é um evento de verdade.', d, '19:00', 'Planaltina-DF', 'Local de teste');
    await await db.prepare('INSERT INTO ticket_types (event_id,name,price,qty) VALUES (?,?,?,?)').run(ev.lastInsertRowid, 'Ingresso de teste', MP_MIN_PAID, 100);
  }
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = v => 'R$ ' + Number(v).toFixed(2).replace('.', ',');
const code = p => p + '-' + crypto.randomBytes(3).toString('hex').toUpperCase().slice(0,4) + '-' + crypto.randomBytes(3).toString('hex').toUpperCase().slice(0,4);
const hashPass = p => { const s = crypto.randomBytes(16).toString('hex'); return s + ':' + crypto.scryptSync(p, s, 32).toString('hex'); };
const checkPass = (p, h) => { const [s, x] = h.split(':'); return crypto.timingSafeEqual(Buffer.from(x,'hex'), crypto.scryptSync(p, s, 32)); };

const COVER_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
function validCover(v) {
  v = String(v || '').trim();
  if (!v) return '';
  if (v.length > 2800000) return null; // ~2MB de imagem
  if (COVER_RE.test(v)) return v;
  if (/^https:\/\/[^\s"'<>]+$/.test(v) && v.length < 500) return v;
  return null;
}
const coverEmoji = e => /parque|divers/i.test(e.title||'') ? '🎡' : /igreja|culto|confer/i.test((e.title||'')+(e.category||'')) ? '🙏' : /corrida|esporte|futebol/i.test((e.title||'')+(e.category||'')) ? '🏃' : /teatro|stand|comedy|comédia/i.test((e.title||'')+(e.category||'')) ? '🎭' : '🎟️';
const coverHtml = (e, big) => e.cover
  ? `<img class="cover${big ? ' cover-big' : ''}" src="${esc(e.cover)}" alt="Capa de ${esc(e.title)}">`
  : `<div class="cover-default${big ? ' big' : ''}">${coverEmoji(e)}</div>`;
const coverFields = (e = {}) => `
        <label>Foto de capa do evento (do celular)<input type="file" id="cover_file" accept="image/jpeg,image/png,image/webp"></label>
        <img id="cover_preview" class="cover" style="display:${e.cover ? 'block' : 'none'}" src="${esc(e.cover || '')}">
        <input type="hidden" name="cover_data" id="cover_data" value="">
        <label>…ou cola o link de uma imagem<input name="cover_url" placeholder="https://..." value="${e.cover && !e.cover.startsWith('data:') ? esc(e.cover) : ''}"></label>
        <p class="muted">Sem foto, o site coloca uma capa colorida sozinho. A foto é reduzida automaticamente.</p>
        <script>
        document.getElementById('cover_file').addEventListener('change', function(ev){
          var f = ev.target.files[0]; if(!f) return;
          if(!/^image\/(jpeg|png|webp)$/.test(f.type)){ alert('Só imagem JPG, PNG ou WebP.'); ev.target.value=''; return; }
          if(f.size > 12*1024*1024){ alert('Foto muito grande (máx. 12 MB).'); ev.target.value=''; return; }
          var img = new Image();
          img.onload = function(){
            var max = 1200, sc = Math.min(1, max / Math.max(img.width, img.height));
            var c = document.createElement('canvas');
            c.width = Math.round(img.width*sc); c.height = Math.round(img.height*sc);
            c.getContext('2d').drawImage(img,0,0,c.width,c.height);
            var d = c.toDataURL('image/jpeg',0.82);
            document.getElementById('cover_data').value = d;
            var pv = document.getElementById('cover_preview'); pv.src = d; pv.style.display='block';
          };
          img.src = URL.createObjectURL(f);
        });
        </script>`;

function layout(title, body, user) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} — VemProEvento</title><style>
body{font-family:system-ui,sans-serif;margin:0;background:#faf8ff;color:#1c1530}header{background:#6d28d9;color:#fff;padding:14px 20px;display:flex;gap:18px;align-items:center;flex-wrap:wrap}
header a{color:#fff;text-decoration:none;font-weight:600}main{max-width:900px;margin:0 auto;padding:20px}
.card{background:#fff;border:1px solid #e6def7;border-radius:16px;padding:18px;margin:14px 0}
input,textarea,select{width:100%;padding:11px;border:1px solid #ccc;border-radius:10px;margin:5px 0 13px;box-sizing:border-box;font-size:16px}
button,.btn{background:#6d28d9;color:#fff;border:0;padding:13px 22px;border-radius:999px;font-size:16px;font-weight:700;cursor:pointer;text-decoration:none;display:inline-block}
.err{color:#b91c1c;font-weight:600}.ok{color:#15803d;font-weight:600}.muted{color:#666}table{width:100%;border-collapse:collapse}td,th{padding:8px;border-bottom:1px solid #eee;text-align:left}
.cover{width:100%;height:200px;object-fit:cover;border-radius:12px;display:block;margin-bottom:12px}
.cover-big{height:300px}
.cover-default{width:100%;height:200px;border-radius:12px;margin-bottom:12px;background:linear-gradient(135deg,#6d28d9,#db2777 60%,#f59e0b);display:flex;align-items:center;justify-content:center;font-size:72px}
.cover-default.big{height:300px;font-size:110px}
.btn-danger{background:#b91c1c}.btn-light{background:#ede9fe;color:#6d28d9}
.payopt{display:block;border:2px solid #e6def7;border-radius:12px;padding:13px;margin:10px 0;cursor:pointer}
.payopt input{width:auto;margin:0 8px 0 0}.pixqr{width:260px;max-width:80vw;display:block;margin:14px auto}
textarea.copy{font-size:13px;word-break:break-all}
</style></head><body><header><a href="/" style="font-size:20px">🎟️ VemProEvento</a><a href="/">Explorar</a><a href="/meus-ingressos">Ingressos</a>
${user ? `<a href="/organizar">Organizar</a><a href="/sair">Sair (${esc(user.name)})</a>` : '<a href="/entrar">Entrar</a><a href="/criar-conta">Criar conta</a>'}
</header><main>${body}</main></body></html>`;
}

async function sendTicketEmail(order, tickets) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return 'sem-smtp';
  try {
    const nodemailer = require('nodemailer');
    const t = nodemailer.createTransport({ host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587), secure: Number(process.env.SMTP_PORT) === 465, auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });
    const ev = await db.prepare('SELECT * FROM events WHERE id=?').get(order.event_id);
    const parts = [];
    for (const tk of tickets) {
      const qr = await QRCode.toDataURL(tk.code);
      parts.push(`<p><b>${esc(tk.ticket_type_name)}</b> — código <b>${esc(tk.code)}</b><br><img src="${qr}" width="220"></p>`);
    }
    await t.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to: order.buyer_email, subject: `Teu ingresso — ${ev.title}`, html: `<h2>${esc(ev.title)}</h2><p>${esc(ev.date)} ${esc(ev.time)} · ${esc(ev.venue)} · ${esc(ev.city)}</p>${parts.join('')}<p>Mostra o QR Code na entrada. Pedido ${esc(order.code)}.</p>` });
    return 'enviado';
  } catch (e) { console.error('email falhou', e.message); return 'falhou'; }
}

async function confirmOrder(order) {
  if (order.status === 'confirmado') return;
  await db.prepare("UPDATE orders SET status='confirmado' WHERE id=?").run(order.id);
  const tickets = await db.prepare('SELECT * FROM tickets WHERE order_id=?').all(order.id);
  await sendTicketEmail(order, tickets);
}

// Monta a preferência do Checkout Pro: Pix + cartão, boleto fora.
// - Pix é o tipo 'bank_transfer' e cartão é 'credit_card'/'debit_card':
//   NENHUM dos dois entra em excluded_payment_types (só 'ticket'=boleto e 'atm').
// - binary_mode:false é obrigatório: com true o Mercado Pago só aceita
//   aprovação instantânea e esconde Pix/boleto (que nascem pendentes).
// - SEM default_payment_method_id: forçar 'pix' quebrou a compra real
//   ('invalid default_payment_method_id. The default payment method is
//   excluded') quando o Pix está excluído pra conta/preferência. O comprador
//   escolhe Pix ou cartão na tela do Mercado Pago.
// Atenção (conta, não código): o Pix só aparece se a conta vendedora do
// Mercado Pago tiver uma CHAVE PIX cadastrada; e compra de teste deve ser
// feita como outro comprador (não logado na conta que recebe).
function buildPreferencePayload(order, ev, items, baseUrl, opts = {}) {
  return {
    items: items.map(i => ({ title: `${ev.title} — ${i.name}`, quantity: i.qty, unit_price: Number(i.price), currency_id: 'BRL' })),
    payer: { name: order.buyer_name, email: order.buyer_email },
    external_reference: order.code,
    binary_mode: false,
    payment_methods: {
      // Cartão escolhido no site: Pix fora daqui (Pix é direto na página).
      excluded_payment_types: [{ id: 'ticket' }, { id: 'atm' }, ...(opts.cardOnly ? [{ id: 'bank_transfer' }] : [])],
      excluded_payment_methods: [],
      installments: 12,
      default_installments: 1,
    },
    back_urls: { success: `${baseUrl}/pedido/${order.code}`, failure: `${baseUrl}/pedido/${order.code}`, pending: `${baseUrl}/pedido/${order.code}` },
    auto_return: 'approved',
    notification_url: `${baseUrl}/webhook/mercadopago`,
  };
}

async function mpPostPreference(payload) {
  const res = await fetch('https://api.mercadopago.com/checkout/preferences', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + MP_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

async function mpCreatePreference(order, ev, items, baseUrl, opts = {}) {
  const payload = buildPreferencePayload(order, ev, items, baseUrl, opts);
  let r = await mpPostPreference(payload);
  if (!r.ok) {
    // Fallback automático: segunda tentativa com payment_methods mínimo
    // (só boleto/caixa fora, sem nenhum padrão forçado), pra compra não
    // quebrar por configuração de método de pagamento da conta.
    const retry = { ...payload, payment_methods: { excluded_payment_types: payload.payment_methods.excluded_payment_types, installments: 12 } };
    r = await mpPostPreference(retry);
  }
  if (!r.ok) throw new Error('Mercado Pago: ' + (r.data.message || r.status));
  await db.prepare('UPDATE orders SET mp_preference_id=?, mp_init_point=? WHERE id=?').run(r.data.id, r.data.init_point || '', order.id);
  return r.data.init_point;
}

// ---- Pix direto na página (sem sair do VemProEvento) ----
// POST /v1/payments com payment_method_id 'pix': o Mercado Pago devolve o
// QR Code (qr_code_base64) e o copia-e-cola (qr_code) pra exibir aqui mesmo.
// O comprador paga de QUALQUER banco. Cartão continua no Checkout Pro
// (exige a tela do Mercado Pago). Pedido pendente NÃO libera ingresso:
// só confirma com status 'approved' vindo da API/webhook.
const PIX_EXPIRES_MIN = 30;
const pixExpiration = (from = Date.now()) => new Date(from + PIX_EXPIRES_MIN * 60000);
// MP espera ISO com fuso, ex.: 2027-01-01T12:30:00.000-03:00
const mpDate = d => new Date(d.getTime() - 3 * 3600000).toISOString().replace('Z', '-03:00');

function buildPixPaymentPayload(order, ev, baseUrl, cpf) {
  const parts = String(order.buyer_name || '').trim().split(/\s+/);
  const payer = { email: order.buyer_email, first_name: parts[0] || 'Comprador' };
  if (parts.length > 1) payer.last_name = parts.slice(1).join(' ');
  const doc = String(cpf || '').replace(/\D/g, '');
  if (doc.length === 11) payer.identification = { type: 'CPF', number: doc };
  return {
    transaction_amount: Math.round(Number(order.total) * 100) / 100,
    description: `Ingresso — ${ev.title}`.slice(0, 255),
    payment_method_id: 'pix',
    payer,
    external_reference: order.code,
    notification_url: `${baseUrl}/webhook/mercadopago`,
    date_of_expiration: mpDate(pixExpiration()),
  };
}

function mpFriendlyError(data, status) {
  const raw = String(data?.message || '');
  const causes = (data?.cause || []).map(c => String(c.code || '') + ' ' + String(c.description || '')).join(' ');
  console.error('Mercado Pago erro', status, raw, causes);
  if (/identification|document|cpf/i.test(raw + causes))
    return 'O Mercado Pago pediu o CPF do comprador pra gerar o Pix. Volta no evento, preenche o CPF e tenta de novo.';
  if (/email|payer/i.test(raw + causes))
    return 'Confere teu nome e e-mail e tenta de novo — o Mercado Pago não aceitou os dados do comprador.';
  if (/pix|payment_method|not.*enabled|disabled/i.test(raw + causes))
    return 'O Pix não está liberado na conta que recebe. Avisa o organizador (precisa de chave Pix cadastrada no Mercado Pago).';
  return 'Não consegui gerar o Pix agora. Espera alguns segundos e toca em "Gerar o Pix de novo".';
}

async function mpCreatePixPayment(order, ev, baseUrl, cpf, idempotencyKey) {
  if (order.mp_payment_id && order.pix_qr_code) return order; // já gerado: não duplica
  const res = await fetch('https://api.mercadopago.com/v1/payments', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + MP_TOKEN,
      'Content-Type': 'application/json',
      'X-Idempotency-Key': idempotencyKey || (order.code + '-pix'),
    },
    body: JSON.stringify(buildPixPaymentPayload(order, ev, baseUrl, cpf)),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) throw new Error(mpFriendlyError(data, res.status));
  const td = data.point_of_interaction?.transaction_data || {};
  if (!td.qr_code) throw new Error('O Mercado Pago não devolveu o QR Code do Pix. Tenta de novo em alguns segundos.');
  await db.prepare("UPDATE orders SET payment_method='pix', mp_payment_id=?, pix_qr_code=?, pix_qr_base64=?, pix_expires_at=? WHERE id=?")
    .run(String(data.id), td.qr_code, td.qr_code_base64 || '', data.date_of_expiration || pixExpiration().toISOString(), order.id);
  const fresh = await db.prepare('SELECT * FROM orders WHERE id=?').get(order.id);
  if (data.status === 'approved') await confirmOrder(fresh);
  return await db.prepare('SELECT * FROM orders WHERE id=?').get(order.id);
}

const pixExpired = order => Boolean(order.payment_method === 'pix' && order.status === 'pendente'
  && order.pix_expires_at && new Date(order.pix_expires_at).getTime() < Date.now());

// Confere na API se pagou (polling da página, webhook e volta do cartão
// usam o mesmo caminho). Só confirma 'approved' do pedido certo e no valor.
async function mpCheckPayment(order) {
  if (!MP_TOKEN || order.status === 'confirmado') return { status: order.status, mpStatus: '' };
  try {
    let payments = [];
    if (order.mp_payment_id) {
      const r = await fetch(`https://api.mercadopago.com/v1/payments/${order.mp_payment_id}`, { headers: { Authorization: 'Bearer ' + MP_TOKEN } });
      if (r.ok) payments = [await r.json()];
    } else {
      const r = await fetch(`https://api.mercadopago.com/v1/payments/search?external_reference=${encodeURIComponent(order.code)}`, { headers: { Authorization: 'Bearer ' + MP_TOKEN } });
      if (r.ok) payments = (await r.json()).results || [];
    }
    const mine = payments.filter(p => p.external_reference === order.code
      && Math.abs(Number(p.transaction_amount) - Number(order.total)) < 0.01);
    const approved = mine.find(p => p.status === 'approved');
    if (approved) {
      await db.prepare('UPDATE orders SET mp_payment_id=? WHERE id=?').run(String(approved.id), order.id);
      await confirmOrder(order);
      return { status: 'confirmado', mpStatus: 'approved' };
    }
    return { status: order.status, mpStatus: mine[0]?.status || '' };
  } catch (e) { console.error('mpCheckPayment', e.message); return { status: order.status, mpStatus: '' }; }
}

function parseBody(req) {
  return new Promise(resolve => {
    let b = ''; req.on('data', c => { b += c; if (b.length > 4000000) req.destroy(); }); req.on('end', () => {
      if ((req.headers['content-type'] || '').includes('application/json')) { try { return resolve(JSON.parse(b)); } catch { return resolve({}); } }
      resolve(Object.fromEntries(new URLSearchParams(b)));
    });
  });
}
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(s => s.trim().split('=').map(decodeURIComponent)).filter(a => a[0]));
async function currentUser(req) {
  const t = cookies(req).sess; if (!t) return null;
  return await db.prepare('SELECT a.* FROM sessions s JOIN accounts a ON a.id=s.account_id WHERE s.token=?').get(t) || null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const baseUrl = APP_URL || `https://${req.headers.host}`;
  const user = await currentUser(req);
  const send = (html, status = 200, headers = {}) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers }); res.end(html); };
  const redirect = to => { res.writeHead(302, { Location: to }); res.end(); };
  try {
    // Ping pra não dormir (serviço externo chama a cada ~10 min)
    if (url.pathname === '/ping') { res.writeHead(200, {'Content-Type':'text/plain'}); return res.end('ok'); }

    if (url.pathname === '/webhook/mercadopago' && req.method === 'POST') {
      const body = await parseBody(req);
      const paymentId = body?.data?.id || url.searchParams.get('data.id');
      if (paymentId && MP_TOKEN) {
        const r = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, { headers: { Authorization: 'Bearer ' + MP_TOKEN } });
        if (r.ok) {
          const p = await r.json();
          const order = await db.prepare('SELECT * FROM orders WHERE code=?').get(p.external_reference || '');
          if (order) await mpCheckPayment({ ...order, mp_payment_id: order.mp_payment_id || String(p.id) });
        }
      }
      res.writeHead(200); return res.end('ok');
    }

    if (url.pathname === '/') {
      const q = url.searchParams.get('q') || '';
      const events = await db.prepare('SELECT e.id, e.title, e.date, e.time, e.city, e.venue, e.category, e.cover, t.min_price FROM events e LEFT JOIN (SELECT event_id, MIN(price) AS min_price FROM ticket_types GROUP BY event_id) t ON t.event_id=e.id WHERE LOWER(e.title) LIKE LOWER(?) OR LOWER(e.city) LIKE LOWER(?) ORDER BY e.date').all('%'+q+'%', '%'+q+'%');
      return send(layout('Explorar', `<h1>Qual vai ser o próximo rolê?</h1>
        <form><input name="q" placeholder="Buscar evento, cidade ou local..." value="${esc(q)}"></form>
        ${events.map(e => `<div class="card">${coverHtml(e)}<h2><a href="/evento/${e.id}">${esc(e.title)}</a></h2>
        <p class="muted">${esc(e.date)} ${esc(e.time)} · ${esc(e.venue)} · ${esc(e.city)}</p>
        <p>${e.min_price === 0 ? '<b>Grátis</b>' : 'a partir de <b>' + money(e.min_price) + '</b>'}</p></div>`).join('') || '<p>Nenhum evento ainda.</p>'}`, user));
    }

    const evMatch = url.pathname.match(/^\/evento\/(\d+)$/);
    if (evMatch && req.method === 'GET') {
      const ev = await db.prepare('SELECT * FROM events WHERE id=?').get(evMatch[1]);
      if (!ev) return send(layout('Não achei', '<p>Evento não encontrado.</p>', user), 404);
      const types = await db.prepare('SELECT * FROM ticket_types WHERE event_id=?').all(ev.id);
      return send(layout(ev.title, `${coverHtml(ev, true)}<h1>${esc(ev.title)}</h1><p class="muted">${esc(ev.date)} ${esc(ev.time)} · ${esc(ev.venue)} · ${esc(ev.city)}</p>
        <p>${esc(ev.description)}</p>
        <form method="post" action="/comprar/${ev.id}" class="card"><h3>Comprar ingresso</h3>
        ${types.map(t => `<label>${esc(t.name)} — ${t.price === 0 ? 'Grátis' : money(t.price)}<input type="number" name="qty_${t.id}" min="0" max="10" value="0"></label>`).join('')}
        <label>Teu nome<input name="buyer_name" required></label>
        <label>Teu e-mail (o ingresso vai pra ele)<input name="buyer_email" type="email" required></label>
        <label>CPF (só se for pagar no Pix e o banco pedir)<input name="buyer_cpf" inputmode="numeric" placeholder="000.000.000-00"></label>
        <label class="payopt"><input type="radio" name="payment_method" value="pix" checked><b>Pix</b> — QR Code aqui na página, paga de qualquer banco</label>
        <label class="payopt"><input type="radio" name="payment_method" value="cartao"><b>Cartão</b> — continua na tela segura do Mercado Pago (dá pra parcelar)</label>
        <button>Ir pro pagamento</button>
        <p class="muted">Evento grátis confirma na hora.</p></form>`, user));
    }

    const buyMatch = url.pathname.match(/^\/comprar\/(\d+)$/);
    if (buyMatch && req.method === 'POST') {
      const ev = await db.prepare('SELECT * FROM events WHERE id=?').get(buyMatch[1]);
      const form = await parseBody(req);
      const types = await db.prepare('SELECT * FROM ticket_types WHERE event_id=?').all(ev.id);
      const items = types.map(t => ({ ...t, qty: Math.min(10, Math.max(0, Number(form['qty_' + t.id]) || 0)) })).filter(i => i.qty > 0);
      if (!items.length) return send(layout('Ops', '<p class="err">Escolhe pelo menos 1 ingresso.</p>', user));
      const total = items.reduce((s, i) => s + i.price * i.qty, 0);
      if (total > 0 && total < MP_MIN_PAID) return send(layout('Ops', '<p class="err">Compra paga abaixo de R$ 1,00 não libera o Pix no Mercado Pago. O organizador precisa ajustar o preço do ingresso pra R$ 1,00 ou mais (ou deixar grátis).</p>', user));
      if (!String(form.buyer_name || '').trim() || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(form.buyer_email || ''))
        return send(layout('Ops', '<p class="err">Preenche teu nome e um e-mail válido — o ingresso vai pra ele.</p><p><a href="/evento/' + ev.id + '">Voltar</a></p>', user));
      const method = form.payment_method === 'cartao' ? 'cartao' : 'pix';
      const orderCode = code('PED');
      const ord = await db.prepare('INSERT INTO orders (code,event_id,buyer_name,buyer_email,total,fee,payment_method) VALUES (?,?,?,?,?,?,?)')
        .run(orderCode, ev.id, form.buyer_name.trim(), form.buyer_email.trim(), total, +(total * FEE).toFixed(2), total === 0 ? '' : method);
      for (const i of items) for (let n = 0; n < i.qty; n++)
        await db.prepare('INSERT INTO tickets (order_id,code,ticket_type_name) VALUES (?,?,?)').run(ord.lastInsertRowid, code('ING'), i.name);
      const order = await db.prepare('SELECT * FROM orders WHERE id=?').get(ord.lastInsertRowid);
      if (total === 0) { await confirmOrder(order); return redirect('/pedido/' + orderCode); }
      if (!MP_TOKEN) return send(layout('Pagamento', '<p class="err">Pagamento ainda não conectado (falta MP_ACCESS_TOKEN no servidor). Pedido ' + orderCode + ' ficou pendente.</p>', user));
      if (method === 'pix') {
        // Pix direto: gera o QR e mostra na página do pedido (sem sair do site).
        // Se falhar, a página do pedido mostra o erro em português e o botão de tentar de novo.
        try { await mpCreatePixPayment(order, ev, baseUrl, form.buyer_cpf); }
        catch (e) { console.error('pix', orderCode, e.message); }
        return redirect('/pedido/' + orderCode);
      }
      const initPoint = await mpCreatePreference(order, ev, items, baseUrl, { cardOnly: true });
      return redirect(initPoint);
    }

    const statusMatch = url.pathname.match(/^\/pedido\/([\w-]+)\/status$/);
    if (statusMatch) {
      let order = await db.prepare('SELECT * FROM orders WHERE code=?').get(statusMatch[1]);
      if (!order) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"status":"nao-achei"}'); }
      if (order.status === 'pendente') { await mpCheckPayment(order); order = await db.prepare('SELECT * FROM orders WHERE id=?').get(order.id); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: order.status, expirado: pixExpired(order) }));
    }

    const novoPixMatch = url.pathname.match(/^\/pedido\/([\w-]+)\/novo-pix$/);
    if (novoPixMatch && req.method === 'POST') {
      let order = await db.prepare('SELECT * FROM orders WHERE code=?').get(novoPixMatch[1]);
      if (!order) return send(layout('Não achei', '<p>Pedido não encontrado.</p>', user), 404);
      if (order.status === 'confirmado') return redirect('/pedido/' + order.code);
      const check = await mpCheckPayment(order);
      order = await db.prepare('SELECT * FROM orders WHERE id=?').get(order.id);
      if (order.status === 'confirmado') return redirect('/pedido/' + order.code);
      const canRenew = !order.pix_qr_code || pixExpired(order) || ['rejected', 'cancelled'].includes(check.mpStatus);
      if (canRenew && MP_TOKEN) {
        const ev = await db.prepare('SELECT * FROM events WHERE id=?').get(order.event_id);
        await db.prepare("UPDATE orders SET mp_payment_id='', pix_qr_code='', pix_qr_base64='', pix_expires_at='' WHERE id=?").run(order.id);
        order = await db.prepare('SELECT * FROM orders WHERE id=?').get(order.id);
        try { await mpCreatePixPayment(order, ev, baseUrl, '', order.code + '-pix-' + Date.now()); }
        catch (e) { console.error('novo pix', order.code, e.message); }
      }
      return redirect('/pedido/' + order.code);
    }

    const orderMatch = url.pathname.match(/^\/pedido\/([\w-]+)$/);
    if (orderMatch) {
      let order = await db.prepare('SELECT * FROM orders WHERE code=?').get(orderMatch[1]);
      if (!order) return send(layout('Não achei', '<p>Pedido não encontrado.</p>', user), 404);
      if (order.status === 'pendente') { await mpCheckPayment(order); order = await db.prepare('SELECT * FROM orders WHERE id=?').get(order.id); }
      const ev = await db.prepare('SELECT * FROM events WHERE id=?').get(order.event_id);
      // Pedido Pix pendente sem QR (ex.: falhou na criação): tenta gerar agora.
      let pixError = '';
      if (order.status === 'pendente' && order.payment_method === 'pix' && !order.pix_qr_code && MP_TOKEN) {
        try { order = await mpCreatePixPayment(order, ev, baseUrl, ''); }
        catch (e) { pixError = e.message; }
      }
      const tickets = await db.prepare('SELECT * FROM tickets WHERE order_id=?').all(order.id);
      let body = `<h1>${order.status === 'confirmado' ? 'Ingresso garantido! 🎉' : 'Pedido aguardando pagamento'}</h1>
        <p>${esc(ev.title)} · ${esc(ev.date)} ${esc(ev.time)} · ${esc(ev.city)}</p>
        <p class="muted">Pedido ${esc(order.code)} · ${money(order.total)}</p>`;
      if (order.status === 'confirmado') {
        for (const t of tickets) body += `<div class="card"><b>${esc(t.ticket_type_name)}</b><br><img src="${await QRCode.toDataURL(t.code)}" width="220"><br>Código: <b>${esc(t.code)}</b>${t.used ? '<br><span class="err">Já usado</span>' : ''}</div>`;
        body += '<p>Mostra o QR Code na entrada. Também enviamos pro teu e-mail.</p>';
      } else if (order.payment_method === 'pix' && order.pix_qr_code && !pixExpired(order)) {
        const qrImg = order.pix_qr_base64
          ? `<img class="pixqr" alt="QR Code do Pix" src="data:image/png;base64,${esc(order.pix_qr_base64)}">`
          : `<img class="pixqr" alt="QR Code do Pix" src="${await QRCode.toDataURL(order.pix_qr_code)}">`;
        body += `<div class="card" style="text-align:center"><h2>Paga no Pix de qualquer banco</h2>
          <p>Escaneia o QR Code com o app do teu banco:</p>${qrImg}
          <p>…ou copia o código Pix:</p>
          <textarea class="copy" id="pixcode" readonly rows="3">${esc(order.pix_qr_code)}</textarea>
          <p><button type="button" id="copybtn">Copiar código Pix</button></p>
          <p class="muted">Valor: <b>${money(order.total)}</b> · esse QR vale por <b id="countdown">--:--</b></p>
          <p class="muted">Assim que o pagamento cair, esta página libera teu ingresso sozinha. Não fecha ela.</p></div>
          <script>
          document.getElementById('copybtn').addEventListener('click', async function(){
            var t = document.getElementById('pixcode'); t.select();
            try { await navigator.clipboard.writeText(t.value); this.textContent = 'Copiado! ✅'; }
            catch(e) { document.execCommand('copy'); this.textContent = 'Copiado! ✅'; }
          });
          var exp = new Date(${JSON.stringify(order.pix_expires_at || '')}).getTime();
          function tick(){
            var left = Math.max(0, exp - Date.now());
            var m = Math.floor(left/60000), sec = Math.floor(left%60000/1000);
            document.getElementById('countdown').textContent = m + ':' + String(sec).padStart(2,'0');
            if (left <= 0) location.reload();
          }
          tick(); setInterval(tick, 1000);
          setInterval(async function(){
            try { var r = await fetch('/pedido/${esc(order.code)}/status'); var d = await r.json();
              if (d.status === 'confirmado' || d.expirado) location.reload(); } catch(e) {}
          }, 5000);
          </script>`;
      } else if (order.payment_method === 'pix') {
        body += `<div class="card"><p class="err">${pixExpired(order) ? 'Esse QR Code do Pix venceu.' : esc(pixError || 'O QR Code do Pix ainda não foi gerado.')}</p>
          <form method="post" action="/pedido/${esc(order.code)}/novo-pix"><button>Gerar o Pix de novo</button></form>
          <p class="muted">Teu ingresso só libera depois que o pagamento confirmar.</p></div>`;
      } else {
        body += `<p>Teu ingresso libera assim que o pagamento no cartão confirmar.</p>
        ${order.mp_init_point ? `<p><a class="btn" href="${esc(order.mp_init_point)}">Continuar pagamento no cartão</a></p>` : ''}
        <p><a class="btn btn-light" href="/pedido/${esc(order.code)}">Conferir pagamento</a></p>
        <script>setInterval(async function(){
          try { var r = await fetch('/pedido/${esc(order.code)}/status'); var d = await r.json();
            if (d.status === 'confirmado') location.reload(); } catch(e) {}
        }, 5000);</script>`;
      }
      return send(layout('Pedido', body, user));
    }

    if (url.pathname === '/meus-ingressos') {
      const email = url.searchParams.get('email') || user?.email || '';
      let body = `<h1>Meus ingressos</h1><form><label>Teu e-mail<input name="email" type="email" value="${esc(email)}"></label><button>Buscar</button></form>`;
      if (email) {
        const orders = await db.prepare('SELECT o.*, e.title FROM orders o JOIN events e ON e.id=o.event_id WHERE o.buyer_email=? ORDER BY o.id DESC').all(email);
        body += orders.map(o => `<div class="card"><b>${esc(o.title)}</b><br>Pedido <a href="/pedido/${esc(o.code)}">${esc(o.code)}</a> · ${money(o.total)} · ${esc(o.status)}</div>`).join('') || '<p>Nenhum ingresso nesse e-mail.</p>';
      }
      return send(layout('Meus ingressos', body, user));
    }

    if (url.pathname === '/criar-conta') {
      if (req.method === 'POST') {
        const f = await parseBody(req);
        if (!f.name || !f.email || (f.password || '').length < 6) return send(layout('Criar conta', '<p class="err">Nome, e-mail e senha de pelo menos 6 caracteres.</p>', user));
        if (await db.prepare('SELECT id FROM accounts WHERE email=?').get(f.email)) return send(layout('Criar conta', '<p class="err">Já tem conta com esse e-mail. Tenta entrar.</p>', user));
        const a = await db.prepare('INSERT INTO accounts (name,email,pass_hash) VALUES (?,?,?)').run(f.name, f.email, hashPass(f.password));
        const token = crypto.randomBytes(24).toString('hex');
        await db.prepare('INSERT INTO sessions VALUES (?,?)').run(token, a.lastInsertRowid);
        res.writeHead(302, { Location: '/organizar', 'Set-Cookie': `sess=${token}; HttpOnly; Path=/; Max-Age=2592000` }); return res.end();
      }
      return send(layout('Criar conta', `<h1>Criar conta de organizador</h1><form method="post" class="card">
        <label>Nome<input name="name" required></label><label>E-mail<input name="email" type="email" required></label>
        <label>Senha<input name="password" type="password" required></label><button>Criar conta</button></form>`, user));
    }

    if (url.pathname === '/entrar') {
      if (req.method === 'POST') {
        const f = await parseBody(req);
        const a = await db.prepare('SELECT * FROM accounts WHERE email=?').get(f.email || '');
        if (!a || !checkPass(f.password || '', a.pass_hash)) return send(layout('Entrar', '<p class="err">E-mail ou senha errados. Confere e tenta de novo.</p>', user));
        const token = crypto.randomBytes(24).toString('hex');
        await db.prepare('INSERT INTO sessions VALUES (?,?)').run(token, a.id);
        res.writeHead(302, { Location: '/organizar', 'Set-Cookie': `sess=${token}; HttpOnly; Path=/; Max-Age=2592000` }); return res.end();
      }
      return send(layout('Entrar', `<h1>Entrar</h1><form method="post" class="card">
        <label>E-mail<input name="email" type="email" required></label><label>Senha<input name="password" type="password" required></label>
        <button>Entrar</button></form>`, user));
    }

    if (url.pathname === '/sair') {
      await db.prepare('DELETE FROM sessions WHERE token=?').run(cookies(req).sess || '');
      res.writeHead(302, { Location: '/', 'Set-Cookie': 'sess=; Path=/; Max-Age=0' }); return res.end();
    }

    if (url.pathname === '/organizar') {
      if (!user) return redirect('/entrar');
      const events = await db.prepare(`SELECT e.id, e.title, e.date, e.time, e.city, e.cover,
        COALESCE(tk.sold, 0) AS sold, COALESCE(o.gross, 0) AS gross, COALESCE(o.fees, 0) AS fees
        FROM events e
        LEFT JOIN (SELECT o2.event_id, COUNT(*) AS sold FROM tickets t JOIN orders o2 ON o2.id=t.order_id WHERE o2.status='confirmado' GROUP BY o2.event_id) tk ON tk.event_id=e.id
        LEFT JOIN (SELECT event_id, SUM(total) AS gross, SUM(fee) AS fees FROM orders WHERE status='confirmado' GROUP BY event_id) o ON o.event_id=e.id
        WHERE e.owner_id=? ORDER BY e.id DESC`).all(user.id);
      return send(layout('Organizar', `<h1>Oi, ${esc(user.name)}! 👋</h1>
        <p><a class="btn" href="/organizar/novo">+ Criar meu evento</a> <a class="btn" href="/organizar/checkin">Check-in na portaria</a></p>
        <p class="muted">Taxa VemProEvento: 10% só quando vende. Repasse em até 2 dias úteis após o evento.</p>
        ${events.map(e => `<div class="card">${coverHtml(e)}<h3>${esc(e.title)}</h3>
          <p>${esc(e.date)} ${esc(e.time)} · ${esc(e.city)}</p>
          <p>Ingressos vendidos: <b>${e.sold}</b> · Bruto: <b>${money(e.gross)}</b> · Taxa: ${money(e.fees)} · Teu repasse: <b>${money(e.gross - e.fees)}</b></p>
          <p><a href="/evento/${e.id}">Ver página pública</a> · <a href="/organizar/editar/${e.id}">Editar</a></p>
          <form method="post" action="/organizar/excluir/${e.id}" onsubmit="return confirm('Excluir o evento ${esc(e.title)}? Não tem volta.')"><button class="btn-danger">Excluir evento</button></form></div>`).join('') || '<p>Nenhum evento ainda.</p>'}`, user));
    }

    if (url.pathname === '/organizar/novo') {
      if (!user) return redirect('/entrar');
      if (req.method === 'POST') {
        const f = await parseBody(req);
        const cover = validCover(f.cover_data || f.cover_url);
        if (cover === null) return send(layout('Novo evento', '<p class="err">Capa inválida: usa foto JPG/PNG/WebP ou link https de imagem.</p><p><a href="/organizar/novo">Voltar</a></p>', user));
        const price = Number(String(f.price).replace(',', '.')) || 0;
        if (price > 0 && price < MP_MIN_PAID) return send(layout('Novo evento', '<p class="err">Ingresso pago tem que ser R$ 1,00 ou mais — abaixo disso o Mercado Pago esconde o Pix. Ou coloca 0 (grátis).</p><p><a href="/organizar/novo">Voltar</a></p>', user));
        const ev = await db.prepare('INSERT INTO events (owner_id,title,description,date,time,city,venue,cover) VALUES (?,?,?,?,?,?,?,?)')
          .run(user.id, f.title, f.description || '', f.date, f.time || '', f.city || '', f.venue || '', cover);
        await db.prepare('INSERT INTO ticket_types (event_id,name,price,qty) VALUES (?,?,?,?)')
          .run(ev.lastInsertRowid, f.ticket_name || 'Ingresso', price, Number(f.qty) || 100);
        return redirect('/organizar');
      }
      return send(layout('Novo evento', `<h1>Criar evento</h1><form method="post" class="card">
        <label>Nome do evento<input name="title" required></label>
        <label>Descrição<textarea name="description"></textarea></label>
        <label>Data<input name="date" type="date" required></label>
        <label>Hora<input name="time" type="time"></label>
        <label>Cidade<input name="city" value="Planaltina-DF"></label>
        <label>Local<input name="venue"></label>
        ${coverFields()}
        <label>Nome do ingresso<input name="ticket_name" value="Ingresso"></label>
        <label>Preço (0 = grátis; pago a partir de R$ 1,00 pro Pix aparecer)<input name="price" value="30,00"></label>
        <label>Quantidade<input name="qty" type="number" value="100"></label>
        <button>Publicar evento</button></form>`, user));
    }

    const editMatch = url.pathname.match(/^\/organizar\/editar\/(\d+)$/);
    if (editMatch) {
      if (!user) return redirect('/entrar');
      const ev = await db.prepare('SELECT * FROM events WHERE id=? AND owner_id=?').get(editMatch[1], user.id);
      if (!ev) return send(layout('Não achei', '<p>Evento não encontrado ou não é teu.</p>', user), 404);
      const tt = await db.prepare('SELECT * FROM ticket_types WHERE event_id=? ORDER BY id LIMIT 1').get(ev.id) || { name: 'Ingresso', price: 0, qty: 100 };
      if (req.method === 'POST') {
        const f = await parseBody(req);
        let cover = ev.cover || '';
        if (f.cover_data || f.cover_url) {
          cover = validCover(f.cover_data || f.cover_url);
          if (cover === null) return send(layout('Editar evento', '<p class="err">Capa inválida: usa foto JPG/PNG/WebP ou link https de imagem.</p><p><a href="/organizar/editar/' + ev.id + '">Voltar</a></p>', user));
        } else if (f.remove_cover) cover = '';
        const price = Number(String(f.price).replace(',', '.')) || 0;
        if (price > 0 && price < MP_MIN_PAID) return send(layout('Editar evento', '<p class="err">Ingresso pago tem que ser R$ 1,00 ou mais — abaixo disso o Mercado Pago esconde o Pix. Ou coloca 0 (grátis).</p><p><a href="/organizar/editar/' + ev.id + '">Voltar</a></p>', user));
        await db.prepare('UPDATE events SET title=?,description=?,date=?,time=?,city=?,venue=?,cover=? WHERE id=? AND owner_id=?')
          .run(f.title, f.description || '', f.date, f.time || '', f.city || '', f.venue || '', cover, ev.id, user.id);
        if (tt.id) await db.prepare('UPDATE ticket_types SET name=?,price=?,qty=? WHERE id=?')
          .run(f.ticket_name || 'Ingresso', price, Number(f.qty) || 100, tt.id);
        return redirect('/organizar');
      }
      return send(layout('Editar evento', `<h1>Editar evento</h1><form method="post" class="card">
        <label>Nome do evento<input name="title" required value="${esc(ev.title)}"></label>
        <label>Descrição<textarea name="description">${esc(ev.description)}</textarea></label>
        <label>Data<input name="date" type="date" required value="${esc(ev.date)}"></label>
        <label>Hora<input name="time" type="time" value="${esc(ev.time)}"></label>
        <label>Cidade<input name="city" value="${esc(ev.city)}"></label>
        <label>Local<input name="venue" value="${esc(ev.venue)}"></label>
        ${coverFields(ev)}
        ${ev.cover ? '<label><input type="checkbox" name="remove_cover" value="1" style="width:auto"> Remover a capa atual</label>' : ''}
        <label>Nome do ingresso<input name="ticket_name" value="${esc(tt.name)}"></label>
        <label>Preço (0 = grátis; pago a partir de R$ 1,00 pro Pix aparecer)<input name="price" value="${String(tt.price).replace('.', ',')}"></label>
        <label>Quantidade<input name="qty" type="number" value="${tt.qty}"></label>
        <button>Salvar alterações</button></form>
        <form method="post" action="/organizar/excluir/${ev.id}" onsubmit="return confirm('Excluir este evento? Não tem volta.')"><button class="btn-danger">Excluir evento</button></form>`, user));
    }

    const delMatch = url.pathname.match(/^\/organizar\/excluir\/(\d+)$/);
    if (delMatch && req.method === 'POST') {
      if (!user) return redirect('/entrar');
      const ev = await db.prepare('SELECT * FROM events WHERE id=? AND owner_id=?').get(delMatch[1], user.id);
      if (!ev) return send(layout('Não achei', '<p>Evento não encontrado ou não é teu.</p>', user), 404);
      const sold = Number((await db.prepare("SELECT COUNT(*) c FROM orders WHERE event_id=? AND status='confirmado'").get(ev.id)).c);
      if (sold > 0) return send(layout('Não excluiu', `<p class="err">Esse evento já tem ${sold} pedido(s) confirmado(s) — não dá pra excluir pra não sumir com ingresso de comprador.</p><p><a href="/organizar">Voltar</a></p>`, user));
      await db.transaction(async tx => {
        await tx.prepare('DELETE FROM tickets WHERE order_id IN (SELECT id FROM orders WHERE event_id=?)').run(ev.id);
        await tx.prepare('DELETE FROM orders WHERE event_id=?').run(ev.id);
        await tx.prepare('DELETE FROM ticket_types WHERE event_id=?').run(ev.id);
        await tx.prepare('DELETE FROM events WHERE id=? AND owner_id=?').run(ev.id, user.id);
      });
      return redirect('/organizar');
    }

    if (url.pathname === '/organizar/checkin') {
      if (!user) return redirect('/entrar');
      let msg = '';
      if (req.method === 'POST') {
        const f = await parseBody(req);
        const t = await db.prepare(`SELECT t.*, o.status, e.owner_id, e.title, o.buyer_name FROM tickets t
          JOIN orders o ON o.id=t.order_id JOIN events e ON e.id=o.event_id WHERE t.code=?`).get((f.code || '').trim().toUpperCase());
        if (!t) msg = '<p class="err">Código não encontrado.</p>';
        else if (t.owner_id !== user.id) msg = '<p class="err">Esse ingresso não é de um evento teu.</p>';
        else if (t.status !== 'confirmado') msg = '<p class="err">Pagamento não confirmado — ingresso não liberado.</p>';
        else if (t.used) msg = `<p class="err">Já usado! (${esc(t.used_at || '')})</p>`;
        else { await db.prepare("UPDATE tickets SET used=1, used_at=? WHERE id=?").run(new Date().toISOString().slice(0, 19).replace('T', ' '), t.id);
               msg = `<p class="ok">✅ Pode entrar, ${esc(t.buyer_name)}! ${esc(t.ticket_type_name)} — ${esc(t.title)}</p>`; }
      }
      return send(layout('Check-in', `<h1>Check-in na portaria</h1>${msg}
        <form method="post" class="card"><label>Código do ingresso (escaneia o QR com a câmera ou digita)
        <input name="code" placeholder="ING-XXXX-XXXX" required autofocus></label><button>Validar entrada</button></form>`, user));
    }

    return send(layout('Não achei', '<p>Página não encontrada.</p>', user), 404);
  } catch (e) {
    console.error(e);
    return send(layout('Erro', `<p class="err">Deu um erro: ${esc(e.message)}</p>`, user), 500);
  }
});

if (require.main === module) {
  (async () => {
  for (let attempt = 1; ; attempt++) {
    try { await initDb(); break; }
    catch (e) {
      console.error(`Banco não conectou (tentativa ${attempt}):`, e.message);
      if (attempt >= 5) process.exit(1);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
  server.listen(PORT, () => console.log('VemProEvento no ar na porta ' + PORT
    + (pool ? ' (Postgres externo)' : ' (SQLite local)')
    + (MP_TOKEN ? ' (Mercado Pago conectado)' : ' (SEM MP_ACCESS_TOKEN)')));
})();
}
module.exports = { buildPreferencePayload, buildPixPaymentPayload, MP_MIN_PAID, server, db, initDb };
