// VemProEvento — app standalone (Node >= 22, sem framework)
// Env vars: PORT, MP_ACCESS_TOKEN, APP_URL, DATABASE_URL (Postgres externo; sem ela usa SQLite local),
// SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM, DB_PATH,
// MP_PAYOUT_PRIVATE_KEY (chave privada ed25519 do Payouts, só no Render),
// OWNER_EMAIL (e-mail da conta do dono: área /admin + avisos de repasse;
// sem ela usa o SMTP_FROM)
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
CREATE TABLE IF NOT EXISTS accounts (id SERIAL PRIMARY KEY, name TEXT, email TEXT UNIQUE, pass_hash TEXT, pix_key TEXT DEFAULT '', pix_key_type TEXT DEFAULT '', is_owner INTEGER DEFAULT 0, created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')));
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, account_id INTEGER);
CREATE TABLE IF NOT EXISTS password_resets (id SERIAL PRIMARY KEY, account_id INTEGER, code_hash TEXT, expires_ms BIGINT, created_ms BIGINT, attempts INTEGER DEFAULT 0, used INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS events (id SERIAL PRIMARY KEY, owner_id INTEGER, title TEXT, description TEXT DEFAULT '', date TEXT, time TEXT DEFAULT '', city TEXT DEFAULT '', venue TEXT DEFAULT '', category TEXT DEFAULT 'Festas e Shows', cover TEXT DEFAULT '', created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')));
CREATE TABLE IF NOT EXISTS ticket_types (id SERIAL PRIMARY KEY, event_id INTEGER, name TEXT, price REAL, qty INTEGER);
CREATE TABLE IF NOT EXISTS orders (id SERIAL PRIMARY KEY, code TEXT UNIQUE, event_id INTEGER, buyer_name TEXT, buyer_email TEXT, total REAL, fee REAL, status TEXT DEFAULT 'pendente', mp_preference_id TEXT DEFAULT '', mp_payment_id TEXT DEFAULT '', payment_method TEXT DEFAULT '', pix_qr_code TEXT DEFAULT '', pix_qr_base64 TEXT DEFAULT '', pix_expires_at TEXT DEFAULT '', mp_init_point TEXT DEFAULT '', email_sent INTEGER DEFAULT 0, refunded_at TEXT DEFAULT '', mp_refund_id TEXT DEFAULT '', refund_email_sent INTEGER DEFAULT 0, refund_requested_at TEXT DEFAULT '', refund_request_reason TEXT DEFAULT '', refund_request_status TEXT DEFAULT '', refund_decided_at TEXT DEFAULT '', refund_request_email_sent INTEGER DEFAULT 0, refund_refused_email_sent INTEGER DEFAULT 0, created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')));
CREATE TABLE IF NOT EXISTS tickets (id SERIAL PRIMARY KEY, order_id INTEGER, code TEXT UNIQUE, ticket_type_name TEXT, used INTEGER DEFAULT 0, used_at TEXT);
` : `
CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, pass_hash TEXT, pix_key TEXT DEFAULT '', pix_key_type TEXT DEFAULT '', is_owner INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, account_id INTEGER);
CREATE TABLE IF NOT EXISTS password_resets (id INTEGER PRIMARY KEY, account_id INTEGER, code_hash TEXT, expires_ms INTEGER, created_ms INTEGER, attempts INTEGER DEFAULT 0, used INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, owner_id INTEGER, title TEXT, description TEXT DEFAULT '', date TEXT, time TEXT DEFAULT '', city TEXT DEFAULT '', venue TEXT DEFAULT '', category TEXT DEFAULT 'Festas e Shows', cover TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS ticket_types (id INTEGER PRIMARY KEY, event_id INTEGER, name TEXT, price REAL, qty INTEGER);
CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY, code TEXT UNIQUE, event_id INTEGER, buyer_name TEXT, buyer_email TEXT, total REAL, fee REAL, status TEXT DEFAULT 'pendente', mp_preference_id TEXT DEFAULT '', mp_payment_id TEXT DEFAULT '', payment_method TEXT DEFAULT '', pix_qr_code TEXT DEFAULT '', pix_qr_base64 TEXT DEFAULT '', pix_expires_at TEXT DEFAULT '', mp_init_point TEXT DEFAULT '', email_sent INTEGER DEFAULT 0, refunded_at TEXT DEFAULT '', mp_refund_id TEXT DEFAULT '', refund_email_sent INTEGER DEFAULT 0, refund_requested_at TEXT DEFAULT '', refund_request_reason TEXT DEFAULT '', refund_request_status TEXT DEFAULT '', refund_decided_at TEXT DEFAULT '', refund_request_email_sent INTEGER DEFAULT 0, refund_refused_email_sent INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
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
  // Coluna do reenvio de e-mail: pedido confirmado com email_sent=0 é
  // (re)enviado na subida do servidor e a cada 10 min. Bancos antigos
  // ganham a coluna aqui; pedidos já confirmados ficam 0 e recebem o
  // e-mail no primeiro reenvio (cobre quem pagou e não recebeu).
  try { await db.exec(pool
    ? 'ALTER TABLE orders ADD COLUMN IF NOT EXISTS email_sent INTEGER DEFAULT 0'
    : 'ALTER TABLE orders ADD COLUMN email_sent INTEGER DEFAULT 0'); } catch {}
  // Colunas do reembolso (bancos já existentes): data, id do reembolso no
  // Mercado Pago e marca do e-mail de aviso ao comprador. O mp_payment_id
  // (necessário pra reembolsar) já existia: Pix grava na geração do QR e
  // cartão grava na confirmação via polling/webhook.
  for (const [col, type] of [['mp_payment_id', "TEXT DEFAULT ''"], ['refunded_at', "TEXT DEFAULT ''"],
                             ['mp_refund_id', "TEXT DEFAULT ''"], ['refund_email_sent', 'INTEGER DEFAULT 0'],
                             // Pedido de reembolso pelo comprador: quando pediu, motivo,
                             // situação (''/pendente/aprovado/recusado), quando o organizador
                             // decidiu e marcas dos e-mails de aviso (organizador/recusa).
                             ['refund_requested_at', "TEXT DEFAULT ''"], ['refund_request_reason', "TEXT DEFAULT ''"],
                             ['refund_request_status', "TEXT DEFAULT ''"], ['refund_decided_at', "TEXT DEFAULT ''"],
                             ['refund_request_email_sent', 'INTEGER DEFAULT 0'], ['refund_refused_email_sent', 'INTEGER DEFAULT 0']]) {
    try { await db.exec(pool
      ? `ALTER TABLE orders ADD COLUMN IF NOT EXISTS ${col} ${type}`
      : `ALTER TABLE orders ADD COLUMN ${col} ${type}`); } catch {}
  }
  // Chave Pix do organizador (repasse automático): tipo + valor.
  try { await db.exec(pool
    ? "ALTER TABLE accounts ADD COLUMN IF NOT EXISTS pix_key_type TEXT DEFAULT ''"
    : "ALTER TABLE accounts ADD COLUMN pix_key_type TEXT DEFAULT ''"); } catch {}
  try { await db.exec(pool
    ? "ALTER TABLE accounts ADD COLUMN IF NOT EXISTS pix_key TEXT DEFAULT ''"
    : "ALTER TABLE accounts ADD COLUMN pix_key TEXT DEFAULT ''"); } catch {}
  // Marca de dono do site gravada na conta (is_owner): o dono é
  // reconhecido pelo e-mail (OWNER_EMAIL/SMTP_FROM), mas se ele trocar
  // o e-mail da conta dele no Admin, continua dono pela marca — senão
  // perdia o /admin na hora. Só MARCA quem bate com o e-mail do dono;
  // nunca desmarca (depois da troca o e-mail não bate mais).
  try { await db.exec(pool
    ? 'ALTER TABLE accounts ADD COLUMN IF NOT EXISTS is_owner INTEGER DEFAULT 0'
    : 'ALTER TABLE accounts ADD COLUMN is_owner INTEGER DEFAULT 0'); } catch {}
  if (ownerEmail()) {
    try { await db.prepare('UPDATE accounts SET is_owner=1 WHERE LOWER(email)=LOWER(?)').run(ownerEmail()); } catch {}
  }
  // Repasses: 1 linha por evento (event_id UNIQUE = nunca repassa 2x).
  await db.exec(pool ? `
CREATE TABLE IF NOT EXISTS payouts (id SERIAL PRIMARY KEY, event_id INTEGER UNIQUE, organizer_id INTEGER, amount REAL DEFAULT 0, gross REAL DEFAULT 0, fee REAL DEFAULT 0, pix_key TEXT DEFAULT '', pix_key_type TEXT DEFAULT '', status TEXT DEFAULT 'pendente', mp_payout_id TEXT DEFAULT '', mp_external_reference TEXT DEFAULT '', error TEXT DEFAULT '', attempts INTEGER DEFAULT 0, email_sent INTEGER DEFAULT 0, warn_email_sent INTEGER DEFAULT 0, owner_alert_email_sent INTEGER DEFAULT 0, created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')), paid_at TEXT DEFAULT '');`
  : `
CREATE TABLE IF NOT EXISTS payouts (id INTEGER PRIMARY KEY, event_id INTEGER UNIQUE, organizer_id INTEGER, amount REAL DEFAULT 0, gross REAL DEFAULT 0, fee REAL DEFAULT 0, pix_key TEXT DEFAULT '', pix_key_type TEXT DEFAULT '', status TEXT DEFAULT 'pendente', mp_payout_id TEXT DEFAULT '', mp_external_reference TEXT DEFAULT '', error TEXT DEFAULT '', attempts INTEGER DEFAULT 0, email_sent INTEGER DEFAULT 0, warn_email_sent INTEGER DEFAULT 0, owner_alert_email_sent INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, paid_at TEXT DEFAULT '');`);
  // Sem seed de evento de teste: o "Evento de teste — compra de R$ 1,00"
  // que subia sozinho ficava órfão (sem organizador), aparecia na
  // vitrine e não dava pra excluir pela interface. Não cria mais — e
  // apaga os órfãos de teste que já existam no banco (produção inclusa).
  await cleanupOrphanTestEvents();
}

// Apaga um evento e tudo que depende dele (ingressos, pedidos, tipos de
// ingresso e repasse), numa transação só. Quem chama confere antes se
// pode (pedido confirmado bloqueia, pra não sumir com ingresso de
// comprador).
async function deleteEventCascade(tx, eventId) {
  await tx.prepare('DELETE FROM tickets WHERE order_id IN (SELECT id FROM orders WHERE event_id=?)').run(eventId);
  await tx.prepare('DELETE FROM orders WHERE event_id=?').run(eventId);
  await tx.prepare('DELETE FROM ticket_types WHERE event_id=?').run(eventId);
  await tx.prepare('DELETE FROM payouts WHERE event_id=?').run(eventId);
  await tx.prepare('DELETE FROM events WHERE id=?').run(eventId);
}

// Limpeza na subida: eventos órfãos de teste (sem organizador e título
// de teste, criados pelo seed antigo) são apagados sozinhos. Se algum
// tiver pedido confirmado, fica (mesma trava da exclusão manual) e o
// log avisa — ingresso de comprador não some sem o dono decidir.
async function cleanupOrphanTestEvents() {
  const orphans = await db.prepare(
    "SELECT id, title FROM events WHERE owner_id IS NULL AND LOWER(title) LIKE 'evento de teste%'").all();
  let removed = 0;
  for (const ev of orphans) {
    const sold = Number((await db.prepare(
      "SELECT COUNT(*) c FROM orders WHERE event_id=? AND status='confirmado'").get(ev.id)).c);
    if (sold > 0) {
      console.log(`limpeza: evento de teste órfão "${ev.title}" (id ${ev.id}) mantido — tem ${sold} pedido(s) confirmado(s)`);
      continue;
    }
    await db.transaction(tx => deleteEventCascade(tx, ev.id));
    removed++;
  }
  if (removed) console.log(`limpeza: ${removed} evento(s) de teste órfão(s) apagado(s)`);
  return removed;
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

// ---- Área do dono do site (admin) ----
// O dono é a conta cujo e-mail é o OWNER_EMAIL (env var); sem ela, o
// SMTP_FROM (o e-mail que o site usa pra enviar é o do dono). A marca
// is_owner gravada na conta também vale: se o dono trocar o e-mail da
// conta dele (ferramenta no Admin), continua dono mesmo o e-mail novo
// não batendo mais com OWNER_EMAIL/SMTP_FROM. Só essa conta vê o link
// Admin no menu e abre /admin — organizador/comprador comum recebe
// 404, como se a página não existisse.
const ownerEmail = (env = process.env) =>
  String(env.OWNER_EMAIL || env.SMTP_FROM || '').trim().toLowerCase();
const isSiteOwner = (user, env = process.env) =>
  Boolean(user) && (Number(user.is_owner) === 1 ||
    (Boolean(user.email) && ownerEmail(env) !== '' &&
     String(user.email).trim().toLowerCase() === ownerEmail(env)));

const validEmail = v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim());

// Troca o e-mail de uma conta (ferramenta do Admin, só o dono chama).
// Pra quem esqueceu a senha e o e-mail antigo não presta mais: troca
// pro e-mail bom e recupera a senha por ele ("Esqueci minha senha").
// Valida formato, conta existente e e-mail novo livre (sem diferenciar
// maiúsculas). Sessões antigas da conta caem (menos a de quem está
// fazendo a troca, se for a própria conta) e códigos de recuperação
// pendentes são apagados. Se a conta for a do dono, a marca is_owner
// é gravada junto — ele não perde o Admin com o e-mail novo.
async function changeAccountEmail(currentEmail, newEmail, opts = {}) {
  const from = String(currentEmail || '').trim().toLowerCase();
  const to = String(newEmail || '').trim().toLowerCase();
  if (!validEmail(from)) return { ok: false, error: 'Digita o e-mail atual da conta certinho.' };
  if (!validEmail(to)) return { ok: false, error: 'O e-mail novo não parece válido — confere e tenta de novo.' };
  if (from === to) return { ok: false, error: 'O e-mail novo é igual ao atual — não mudou nada.' };
  const account = await db.prepare('SELECT * FROM accounts WHERE LOWER(email)=LOWER(?)').get(from);
  if (!account) return { ok: false, error: `Não achei conta com o e-mail ${from}.` };
  const taken = await db.prepare('SELECT id FROM accounts WHERE LOWER(email)=LOWER(?) AND id<>?').get(to, account.id);
  if (taken) return { ok: false, error: `Já tem outra conta com o e-mail ${to} — usa outro e-mail.` };
  const keepOwner = isSiteOwner(account) ? 1 : Number(account.is_owner || 0);
  await db.prepare('UPDATE accounts SET email=?, is_owner=? WHERE id=?').run(to, keepOwner, account.id);
  if (opts.keepSessionToken)
    await db.prepare('DELETE FROM sessions WHERE account_id=? AND token<>?').run(account.id, opts.keepSessionToken);
  else
    await db.prepare('DELETE FROM sessions WHERE account_id=?').run(account.id);
  await db.prepare('DELETE FROM password_resets WHERE account_id=?').run(account.id);
  console.log(`admin: e-mail da conta ${account.id} trocado de ${account.email} pra ${to}`);
  return { ok: true, account: { ...account, email: to, is_owner: keepOwner }, oldEmail: account.email, newEmail: to };
}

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
${user ? `${isSiteOwner(user) ? '<a href="/admin">👑 Admin</a>' : ''}<a href="/organizar">Organizar</a><a href="/sair">Sair (${esc(user.name)})</a>` : '<a href="/entrar">Entrar</a><a href="/criar-conta">Criar conta</a>'}
</header><main>${body}</main></body></html>`;
}

// ---- E-mail do ingresso (SMTP, ex.: Brevo) ----
// Render free bloqueia saída SMTP nas portas 25/465/587 ("Connection
// timeout" no smtp-relay.brevo.com:587). O Brevo oferece a porta 2525
// justamente pra redes que bloqueiam a 587, com a MESMA chave SMTP
// (a API HTTP do Brevo exigiria outra chave, xkeysib — não é o caso).
// Estratégia: tenta a porta configurada (SMTP_PORT, padrão 587); se der
// timeout/erro de conexão e o host for o Brevo, tenta 2525 na hora.
// Se SMTP_PORT já vier 2525, usa direto. A porta que funcionou fica
// memorizada: os próximos e-mails já vão direto nela, sem esperar o
// timeout de novo (só o 1º e-mail após cada deploy pode demorar ~10s).
const SMTP_TIMEOUT_MS = Number(process.env.SMTP_TIMEOUT_MS) || 10000;
let workingSmtpPort = null; // porta que já enviou com sucesso neste processo

function smtpPortsToTry(env = process.env) {
  const configured = Number(env.SMTP_PORT) || 587;
  const isBrevo = /brevo\.com$/i.test(String(env.SMTP_HOST || '').trim());
  const ports = (isBrevo && configured !== 2525) ? [configured, 2525] : [configured];
  // Porta que já funcionou vai primeiro (evita repetir o timeout da 587).
  if (workingSmtpPort && ports.includes(workingSmtpPort))
    return [workingSmtpPort, ...ports.filter(p => p !== workingSmtpPort)];
  return ports;
}

// Só vale tentar outra porta se o problema foi conexão/timeout.
// Erro de senha/remetente (EAUTH, 535...) falharia igual em qualquer porta.
function isSmtpConnectionError(e) {
  const codes = ['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'];
  return codes.includes(e?.code) || /timeout|timed out|connection/i.test(String(e?.message || ''));
}

async function sendMailWithFallback(mail, opts = {}) {
  const env = opts.env || process.env;
  const createTransport = opts.createTransport || (cfg => require('nodemailer').createTransport(cfg));
  const ports = opts.ports || smtpPortsToTry(env);
  let lastError = null;
  for (let i = 0; i < ports.length; i++) {
    const port = ports[i];
    const transport = createTransport({
      host: env.SMTP_HOST, port, secure: port === 465,
      auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
      connectionTimeout: SMTP_TIMEOUT_MS, greetingTimeout: SMTP_TIMEOUT_MS, socketTimeout: SMTP_TIMEOUT_MS,
    });
    try {
      const info = await transport.sendMail(mail);
      workingSmtpPort = port;
      console.log(`email enviado via ${env.SMTP_HOST}:${port} pra ${mail.to}`);
      return { info, port };
    } catch (e) {
      lastError = e;
      const next = ports[i + 1];
      console.error(`email falhou via ${env.SMTP_HOST}:${port}: [${e.code || 'sem-código'}] ${e.message}`
        + (next && isSmtpConnectionError(e) ? ` — tentando porta ${next}...` : ''));
      if (!next || !isSmtpConnectionError(e)) break;
    } finally { try { transport.close?.(); } catch {} }
  }
  throw lastError;
}

// Logo do VemProEvento (logo-final.jpg reduzida pra 320px) embutida no
// código: vai anexada inline (cid) no e-mail, sem depender de arquivo
// externo no servidor. Gmail NÃO mostra imagem data: — por isso logo e
// QR Code vão como anexo inline cid, que abre no Gmail e no celular.
const LOGO_JPEG_BASE64 =
  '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' +
  '4OQcHcI1HNHJGaVpBJU7MRdgrT9TWcU67UZid6Jabe+MyY276YhrW58+UPPwXru0bdYNQ9rLRNhjcJGWSKOaoH5ry505B/ZbH9V3' +
  'eqO0Pwp4faWfZOF1spa+p9YwRUlI6Cjjefy5HOAc89NgCTjGQtbOHOr4hxPrNYauuzjVVDJpZKh7HOMk0mAdmg42Jx4ADC0Nf3s8' +
  'GXLGLvldLxujJp4qeaLlsrM09rPVtZTaLtNJQXKopaipuJe50Mzo3FjIzkZBBxl4WtTdVanByNTXgf8AuMv/ABLYaTifw6qy3065' +
  '0lRynLe/oXycvnjLDhMcQ+FPQ1Vp32/7KP8AdryfCddm0OmWGejlJ770/H4HZ1Gnx5cjksqXx/2YR4P3uS1cWtO3meV0j/tJgmke' +
  '4kuEhLHEk9T65WzvGTTEWuNXaI9JZzUdDV1D67/UhrH8p/WcwN/aWpurrrBW61uV3twYyB9a6amDGBgDQ71MAYxsAtja7jLouO0v' +
  'q4bz6RVth7wUzYJA58nLnkyW4G+2crd7Q4tX3+DVabG+Zxa2V1a8fmzDo1icZwnJVZ1vaf1y296nsXDymlApG1kE9y5ehc5wEcZ9' +
  'zWkuI83DyWYeK+t9P6Z0i6s1DZ3Xa2PqGU7qVkEcoyclpLX+rgcv1wtErnc6643iou9XO59bPOZ3yZ35yc5Hw8PgtidO8XtHan01' +
  '9naydDT1EkYZVw1ULnwTkfltIBxkjODgg9PNa3FODZNLh03JBzjC+bl626ba8fxBp80Mkp20m+l9D6qftD8PrJzzaZ4cywVj28mW' +
  'QU9Nze4uYC7Huwuq4LaxvGv+PVXrO8sia6itckdPBFnu6djnBjWNzudnPJJ3JJKbNY8GdISGusVBSVNaB6oo6Zz3/ASSbNHvBXkO' +
  'A2rdL6YmvtZda8W99XJGynidG95EYLnYy1p6EgfJN4Iy0efJg081JpJOVuTt70vRAku+gpzTXp0Pt7YV+N34k0NKx33dBbI2cvk9' +
  '7nPP4Fqy52UaqLT/AAdhqHgNNVWVFa8nxa0hg/CMrWDirfKfUXEG73ekl76lmlAgfgjmY1oaDg7joss27iLpOzcImWSjvLJLlFaH' +
  'QMhbDICZnsORktx7TjvnwWfiek1H/CdNpccW23G6T223v4snBLG9ROcmq3orskzuruJeqNVzf5w07/WP5883MfwaV5XtZXh134v1' +
  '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';

const fmtEventDate = (date, time) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(date || ''));
  if (!m) return [date, time].filter(Boolean).join(' às ');
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  const txt = d.toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  return txt.charAt(0).toUpperCase() + txt.slice(1) + (time ? ` às ${time}` : '');
};

// E-mail do ingresso com identidade VemProEvento: logo inline (cid),
// cabeçalho nas cores da marca (roxo/rosa/laranja), evento, data, local,
// QR Code grande (cid) e código de entrada. Layout em tabela + estilo
// inline pra abrir bonito no Gmail e no celular.
async function buildTicketEmail(order, ev, tickets, env = process.env) {
  const attachments = [{
    filename: 'vemproevento.jpg', cid: 'logo@vemproevento',
    content: Buffer.from(LOGO_JPEG_BASE64, 'base64'), contentType: 'image/jpeg',
  }];
  const ticketBoxes = [];
  for (const tk of tickets) {
    const cid = `qr-${tk.code.toLowerCase()}@vemproevento`;
    attachments.push({
      filename: `ingresso-${tk.code}.png`, cid,
      content: await QRCode.toBuffer(tk.code, { width: 560, margin: 2 }),
      contentType: 'image/png',
    });
    ticketBoxes.push(`
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:18px 0;border:2px dashed #db2777;border-radius:16px;background:#fdf7ff">
            <tr><td align="center" style="padding:22px 16px">
              <div style="font-size:13px;letter-spacing:2px;color:#db2777;font-weight:700;text-transform:uppercase">${esc(tk.ticket_type_name)}</div>
              <img src="cid:${cid}" width="260" height="260" alt="QR Code de entrada ${esc(tk.code)}" style="display:block;margin:14px auto;border-radius:12px">
              <div style="font-family:'Courier New',monospace;font-size:24px;font-weight:700;letter-spacing:3px;color:#1c1530">${esc(tk.code)}</div>
              <div style="font-size:13px;color:#666;margin-top:4px">Mostra esse QR Code na entrada</div>
            </td></tr>
          </table>`);
  }
  const when = fmtEventDate(ev.date, ev.time);
  const where = [ev.venue, ev.city].filter(Boolean).join(' · ');
  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Teu ingresso — ${esc(ev.title)}</title></head>
<body style="margin:0;padding:0;background:#f3efff;font-family:Arial,Helvetica,sans-serif">
<div style="display:none;max-height:0;overflow:hidden">Teu ingresso pro ${esc(ev.title)} chegou! Mostra o QR Code na entrada. 🎟️</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3efff;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:20px;overflow:hidden">
  <tr><td align="center" style="background:#6d28d9;background:linear-gradient(135deg,#6d28d9 0%,#db2777 60%,#f59e0b 100%);padding:28px 20px 22px">
    <img src="cid:logo@vemproevento" width="150" height="150" alt="VemProEvento — Ingressos Online" style="display:block;margin:0 auto;border-radius:18px">
    <div style="color:#ffffff;font-size:30px;font-weight:800;margin-top:14px">VemProEvento</div>
    <div style="color:#ffe9f4;font-size:15px;margin-top:2px">Ingressos online 🎟️ Teu ingresso chegou!</div>
  </td></tr>
  <tr><td style="padding:26px 28px 8px;color:#1c1530">
    <p style="margin:0 0 6px;font-size:16px">Oi, <b>${esc(order.buyer_name)}</b>! 👋</p>
    <p style="margin:0;font-size:16px;line-height:1.5">Compra confirmada. Guarda esse e-mail: é ele que te coloca pra dentro do evento.</p>
    <h1 style="margin:20px 0 10px;font-size:26px;line-height:1.25;color:#6d28d9">${esc(ev.title)}</h1>
    <p style="margin:0 0 4px;font-size:16px">📅 <b>${esc(when)}</b></p>
    ${where ? `<p style="margin:0;font-size:16px">📍 ${esc(where)}</p>` : ''}
    ${ticketBoxes.join('')}
    <p style="margin:6px 0;font-size:14px;line-height:1.55;color:#444">⚠️ Não compartilha o QR Code com ninguém: quem mostrar ele primeiro entra no teu lugar. Se o QR não abrir, fala o código de entrada na portaria.</p>
    <p style="margin:14px 0 0;font-size:13px;color:#888">${esc(footerText || `Pedido ${order.code} · Total ${money(order.total)}`)}</p>
  </td></tr>
  <tr><td align="center" style="background:#1c1530;padding:18px 20px">
    <div style="color:#ffffff;font-size:15px;font-weight:700">🎟️ VemProEvento</div>
    <div style="color:#c9b8f5;font-size:12px;margin-top:3px">Ingressos online · Planaltina-DF e região<br>E-mail automático da tua compra — não precisa responder.</div>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;
  const text = [
    `VemProEvento — Teu ingresso chegou!`, ``,
    `Oi, ${order.buyer_name}! Compra confirmada.`, ``,
    ev.title, when, where, ``,
    ...tickets.map(tk => `${tk.ticket_type_name} — código de entrada: ${tk.code}`),
    ``, `Mostra o QR Code (na versão bonita desse e-mail) ou fala o código na entrada.`,
    `Não compartilha o código: quem usar primeiro entra no teu lugar.`,
    ``, footerText || `Pedido ${order.code} · Total ${money(order.total)}`,
    `VemProEvento · Ingressos online · Planaltina-DF e região`,
  ].join('\n');
  return {
    from: { name: 'VemProEvento', address: env.SMTP_FROM || env.SMTP_USER },
    to: order.buyer_email,
    subject: `🎟️ Teu ingresso — ${ev.title}`,
    text, html, attachments,
  };
}

const emailSending = new Set(); // pedidos com envio em andamento (anti-duplicado)
async function sendTicketEmail(order, tickets, opts = {}) {
  const env = opts.env || process.env;
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) return 'sem-smtp';
  if (Number(order.email_sent) === 1) return 'ja-enviado';
  if (emailSending.has(order.id)) return 'enviando';
  emailSending.add(order.id);
  try {
    const ev = await db.prepare('SELECT * FROM events WHERE id=?').get(order.event_id);
    await sendMailWithFallback(await buildTicketEmail(order, ev, tickets, env), opts);
    await db.prepare('UPDATE orders SET email_sent=1 WHERE id=?').run(order.id);
    order.email_sent = 1;
    return 'enviado';
  } catch (e) { console.error(`email do pedido ${order.code} NÃO enviado: [${e.code || 'sem-código'}] ${e.message}`); return 'falhou'; }
  finally { emailSending.delete(order.id); }
}

// E-mail de reembolso: mesmo padrão visual do e-mail de ingresso (logo
// inline, cabeçalho nas cores da marca), avisando que o pedido foi
// cancelado, o valor volta pela mesma forma de pagamento e o QR Code
// não vale mais. Pedido grátis: avisa o cancelamento, sem valor.
function buildRefundEmail(order, ev, env = process.env) {
  const free = !(Number(order.total) > 0);
  const when = fmtEventDate(ev.date, ev.time);
  const where = [ev.venue, ev.city].filter(Boolean).join(' · ');
  const back = order.payment_method === 'cartao'
    ? 'O valor volta pra fatura do cartão usado na compra. O prazo de aparecer na fatura depende do banco emissor (pode levar alguns dias ou vir na próxima fatura).'
    : 'O valor volta pra conta de onde o Pix saiu, geralmente em poucos minutos (no máximo alguns dias úteis, dependendo do banco).';
  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Reembolso — ${esc(ev.title)}</title></head>
<body style="margin:0;padding:0;background:#f3efff;font-family:Arial,Helvetica,sans-serif">
<div style="display:none;max-height:0;overflow:hidden">${free ? 'Teu pedido foi cancelado.' : 'Teu reembolso foi feito: ' + money(order.total) + ' voltando pra ti.'} 🎟️</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3efff;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:20px;overflow:hidden">
  <tr><td align="center" style="background:#6d28d9;background:linear-gradient(135deg,#6d28d9 0%,#db2777 60%,#f59e0b 100%);padding:28px 20px 22px">
    <img src="cid:logo@vemproevento" width="150" height="150" alt="VemProEvento — Ingressos Online" style="display:block;margin:0 auto;border-radius:18px">
    <div style="color:#ffffff;font-size:30px;font-weight:800;margin-top:14px">VemProEvento</div>
    <div style="color:#ffe9f4;font-size:15px;margin-top:2px">Ingressos online 🎟️ ${free ? 'Pedido cancelado' : 'Reembolso feito'}</div>
  </td></tr>
  <tr><td style="padding:26px 28px 8px;color:#1c1530">
    <p style="margin:0 0 6px;font-size:16px">Oi, <b>${esc(order.buyer_name)}</b>! 👋</p>
    <p style="margin:0;font-size:16px;line-height:1.5">${free
      ? 'Teu pedido foi <b>cancelado</b>.'
      : `Teu pedido foi <b>cancelado e reembolsado</b>. Valor do reembolso: <b>${money(order.total)}</b>.`}</p>
    <h1 style="margin:20px 0 10px;font-size:26px;line-height:1.25;color:#6d28d9">${esc(ev.title)}</h1>
    <p style="margin:0 0 4px;font-size:16px">📅 <b>${esc(when)}</b></p>
    ${where ? `<p style="margin:0;font-size:16px">📍 ${esc(where)}</p>` : ''}
    ${free ? '' : `<p style="margin:16px 0 0;font-size:15px;line-height:1.55">💸 ${back}</p>`}
    <p style="margin:14px 0 0;font-size:15px;line-height:1.55">⚠️ O QR Code e o código de entrada desse pedido <b>não valem mais</b> — a entrada foi cancelada junto com o reembolso.</p>
    <p style="margin:14px 0 0;font-size:13px;color:#888">Pedido ${esc(order.code)}${free ? '' : ' · Total reembolsado ' + money(order.total)}</p>
  </td></tr>
  <tr><td align="center" style="background:#1c1530;padding:18px 20px">
    <div style="color:#ffffff;font-size:15px;font-weight:700">🎟️ VemProEvento</div>
    <div style="color:#c9b8f5;font-size:12px;margin-top:3px">Ingressos online · Planaltina-DF e região<br>E-mail automático do teu pedido — não precisa responder.</div>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;
  const text = [
    `VemProEvento — ${free ? 'Pedido cancelado' : 'Reembolso feito'}`, ``,
    `Oi, ${order.buyer_name}! Teu pedido foi cancelado${free ? '' : ' e reembolsado'}.`, ``,
    ev.title, when, where, ``,
    ...(free ? [] : [`Valor do reembolso: ${money(order.total)}`, back, ``]),
    `O QR Code e o código de entrada desse pedido não valem mais.`,
    ``, `Pedido ${order.code}`,
    `VemProEvento · Ingressos online · Planaltina-DF e região`,
  ].join('\n');
  return {
    from: { name: 'VemProEvento', address: env.SMTP_FROM || env.SMTP_USER },
    to: order.buyer_email,
    subject: free ? `🎟️ Pedido cancelado — ${ev.title}` : `💸 Reembolso feito — ${ev.title}`,
    text, html,
    attachments: [{
      filename: 'vemproevento.jpg', cid: 'logo@vemproevento',
      content: Buffer.from(LOGO_JPEG_BASE64, 'base64'), contentType: 'image/jpeg',
    }],
  };
}

const refundEmailSending = new Set();
async function sendRefundEmail(order, opts = {}) {
  const env = opts.env || process.env;
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) return 'sem-smtp';
  if (Number(order.refund_email_sent) === 1) return 'ja-enviado';
  if (refundEmailSending.has(order.id)) return 'enviando';
  refundEmailSending.add(order.id);
  try {
    const ev = await db.prepare('SELECT * FROM events WHERE id=?').get(order.event_id);
    await sendMailWithFallback(buildRefundEmail(order, ev, env), opts);
    await db.prepare('UPDATE orders SET refund_email_sent=1 WHERE id=?').run(order.id);
    order.refund_email_sent = 1;
    return 'enviado';
  } catch (e) { console.error(`email de reembolso do pedido ${order.code} NÃO enviado: [${e.code || 'sem-código'}] ${e.message}`); return 'falhou'; }
  finally { refundEmailSending.delete(order.id); }
}

// Aviso ao organizador do reembolso automático: mesmo padrão visual dos
// outros e-mails (logo inline cid, gradiente da marca). O comprador já
// recebe o e-mail de reembolso acima; aqui o organizador só é avisado
// de que o reembolso aconteceu — ele não aprova nem recusa nada.
function buildBrandNoticeEmail({ to, subject, tagline, greetingName, introHtml, introText, order, ev, extraHtml = '', extraText = [], cta = null, footerText = null, env = process.env }) {
  const when = fmtEventDate(ev.date, ev.time);
  const where = [ev.venue, ev.city].filter(Boolean).join(' · ');
  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f3efff;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3efff;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:20px;overflow:hidden">
  <tr><td align="center" style="background:#6d28d9;background:linear-gradient(135deg,#6d28d9 0%,#db2777 60%,#f59e0b 100%);padding:28px 20px 22px">
    <img src="cid:logo@vemproevento" width="150" height="150" alt="VemProEvento — Ingressos Online" style="display:block;margin:0 auto;border-radius:18px">
    <div style="color:#ffffff;font-size:30px;font-weight:800;margin-top:14px">VemProEvento</div>
    <div style="color:#ffe9f4;font-size:15px;margin-top:2px">Ingressos online 🎟️ ${esc(tagline)}</div>
  </td></tr>
  <tr><td style="padding:26px 28px 8px;color:#1c1530">
    <p style="margin:0 0 6px;font-size:16px">Oi, <b>${esc(greetingName)}</b>! 👋</p>
    <p style="margin:0;font-size:16px;line-height:1.5">${introHtml}</p>
    <h1 style="margin:20px 0 10px;font-size:26px;line-height:1.25;color:#6d28d9">${esc(ev.title)}</h1>
    <p style="margin:0 0 4px;font-size:16px">📅 <b>${esc(when)}</b></p>
    ${where ? `<p style="margin:0;font-size:16px">📍 ${esc(where)}</p>` : ''}
    ${extraHtml}
    ${cta ? `<p style="margin:22px 0 4px"><a href="${esc(cta.url)}" style="display:inline-block;background:#6d28d9;color:#ffffff;text-decoration:none;font-weight:700;font-size:16px;padding:13px 26px;border-radius:999px">${esc(cta.label)}</a></p>` : ''}
    <p style="margin:14px 0 0;font-size:13px;color:#888">Pedido ${esc(order.code)} · Total ${money(order.total)}</p>
  </td></tr>
  <tr><td align="center" style="background:#1c1530;padding:18px 20px">
    <div style="color:#ffffff;font-size:15px;font-weight:700">🎟️ VemProEvento</div>
    <div style="color:#c9b8f5;font-size:12px;margin-top:3px">Ingressos online · Planaltina-DF e região<br>E-mail automático — não precisa responder.</div>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;
  const text = [
    `VemProEvento — ${tagline}`, ``,
    `Oi, ${greetingName}! ${introText}`, ``,
    ev.title, when, where, ``,
    ...extraText,
    ...(cta ? [``, `${cta.label}: ${cta.url}`] : []),
    ``, `Pedido ${order.code} · Total ${money(order.total)}`,
    `VemProEvento · Ingressos online · Planaltina-DF e região`,
  ].join('\n');
  return {
    from: { name: 'VemProEvento', address: env.SMTP_FROM || env.SMTP_USER },
    to, subject, text, html,
    attachments: [{
      filename: 'vemproevento.jpg', cid: 'logo@vemproevento',
      content: Buffer.from(LOGO_JPEG_BASE64, 'base64'), contentType: 'image/jpeg',
    }],
  };
}

function buildRefundNoticeEmail(order, ev, organizer, env = process.env, baseUrl = '') {
  const reason = String(order.refund_request_reason || '').trim();
  const panelUrl = (baseUrl || APP_URL || '') + '/organizar/pedidos/' + ev.id;
  return buildBrandNoticeEmail({
    to: organizer.email,
    subject: `💸 Reembolso feito pelo comprador — ${ev.title}`,
    tagline: 'Reembolso feito',
    greetingName: organizer.name,
    introHtml: `<b>${esc(order.buyer_name)}</b> (${esc(order.buyer_email)}) pediu o reembolso do pedido <b>${esc(order.code)}</b>, de <b>${money(order.total)}</b>, e ele foi <b>feito automaticamente na hora</b> — sem precisar da tua aprovação. Os ingressos foram cancelados (o QR Code não entra mais) e o pedido saiu das contas do painel.`,
    introText: `${order.buyer_name} (${order.buyer_email}) pediu o reembolso do pedido ${order.code}, de ${money(order.total)}, e ele foi feito automaticamente na hora — sem precisar da tua aprovação. Os ingressos foram cancelados e o pedido saiu das contas do painel.`,
    order, ev, env,
    extraHtml: reason ? `<p style="margin:16px 0 0;font-size:15px;line-height:1.55">💬 Motivo do comprador: <i>“${esc(reason)}”</i></p>` : '',
    extraText: reason ? [`Motivo do comprador: "${reason}"`] : [],
    cta: { label: 'Ver pedidos do evento', url: panelUrl },
  });
}

const refundNoticeSending = new Set();
async function sendRefundNoticeEmail(order, opts = {}) {
  const env = opts.env || process.env;
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) return 'sem-smtp';
  if (Number(order.refund_request_email_sent) === 1) return 'ja-enviado';
  const key = 'pedido-' + order.id;
  if (refundNoticeSending.has(key)) return 'enviando';
  refundNoticeSending.add(key);
  try {
    const ev = await db.prepare('SELECT * FROM events WHERE id=?').get(order.event_id);
    const organizer = ev?.owner_id
      ? await db.prepare('SELECT * FROM accounts WHERE id=?').get(ev.owner_id) : null;
    if (!organizer?.email) {
      // Evento sem organizador (ex.: evento de teste): ninguém pra avisar.
      // Marca como enviado pra não tentar pra sempre no reenvio.
      await db.prepare('UPDATE orders SET refund_request_email_sent=1 WHERE id=?').run(order.id);
      order.refund_request_email_sent = 1;
      return 'sem-organizador';
    }
    await sendMailWithFallback(buildRefundNoticeEmail(order, ev, organizer, env, opts.baseUrl || ''), opts);
    await db.prepare('UPDATE orders SET refund_request_email_sent=1 WHERE id=?').run(order.id);
    order.refund_request_email_sent = 1;
    return 'enviado';
  } catch (e) { console.error(`email de aviso de reembolso ${order.code} NÃO enviado: [${e.code || 'sem-código'}] ${e.message}`); return 'falhou'; }
  finally { refundNoticeSending.delete(key); }
}

// ---- Esqueci minha senha ----
// A pessoa digita o e-mail, recebe um código de 6 dígitos (e-mail com a
// marca/logo, via Brevo) e troca a senha com código + senha nova; entra
// logada. Regras: código vale 15 min, uso único, no máximo 5 tentativas
// erradas por código, pedir de novo invalida o código anterior, no
// máximo 5 códigos por hora por conta. A tela responde sempre a mesma
// coisa ("se esse e-mail tiver conta, o código chegou") — não vaza se a
// conta existe. No banco fica só o hash do código, nunca o código puro.
const RESET_CODE_TTL_MS = 15 * 60 * 1000;
const RESET_MAX_ATTEMPTS = 5;
const RESET_MAX_PER_HOUR = 5;
const hashResetCode = c => crypto.createHash('sha256').update(String(c)).digest('hex');

function buildPasswordResetEmail(account, code6, env = process.env) {
  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Código pra trocar tua senha — VemProEvento</title></head>
<body style="margin:0;padding:0;background:#f3efff;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3efff;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:20px;overflow:hidden">
  <tr><td align="center" style="background:#6d28d9;background:linear-gradient(135deg,#6d28d9 0%,#db2777 60%,#f59e0b 100%);padding:28px 20px 22px">
    <img src="cid:logo@vemproevento" width="150" height="150" alt="VemProEvento — Ingressos Online" style="display:block;margin:0 auto;border-radius:18px">
    <div style="color:#ffffff;font-size:30px;font-weight:800;margin-top:14px">VemProEvento</div>
    <div style="color:#ffe9f4;font-size:15px;margin-top:2px">Ingressos online 🎟️ Trocar a senha</div>
  </td></tr>
  <tr><td style="padding:26px 28px 8px;color:#1c1530">
    <p style="margin:0 0 6px;font-size:16px">Oi, <b>${esc(account.name)}</b>! 👋</p>
    <p style="margin:0;font-size:16px;line-height:1.5">Teu código pra criar uma senha nova é:</p>
    <div style="margin:20px auto;text-align:center;font-size:44px;font-weight:800;letter-spacing:10px;color:#6d28d9;background:#f3efff;border:2px dashed #db2777;border-radius:16px;padding:18px 10px">${esc(code6)}</div>
    <p style="margin:0;font-size:15px;line-height:1.55">⏰ O código vale por <b>15 minutos</b> e só pode ser usado <b>uma vez</b>. Digita ele na tela do site junto com a senha nova.</p>
    <p style="margin:14px 0 0;font-size:15px;line-height:1.55">⚠️ Não foi tu que pediu? Ignora este e-mail — tua senha continua a mesma e ninguém entra na tua conta sem o código.</p>
  </td></tr>
  <tr><td align="center" style="background:#1c1530;padding:18px 20px">
    <div style="color:#ffffff;font-size:15px;font-weight:700">🎟️ VemProEvento</div>
    <div style="color:#c9b8f5;font-size:12px;margin-top:3px">Ingressos online · Planaltina-DF e região<br>E-mail automático — não precisa responder.</div>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;
  const text = [
    `VemProEvento — Trocar a senha`, ``,
    `Oi, ${account.name}! Teu código pra criar uma senha nova é:`, ``,
    code6, ``,
    `O código vale por 15 minutos e só pode ser usado uma vez.`,
    `Digita ele na tela do site junto com a senha nova.`, ``,
    `Não foi tu que pediu? Ignora este e-mail — tua senha continua a mesma.`,
    `VemProEvento · Ingressos online · Planaltina-DF e região`,
  ].join('\n');
  return {
    from: { name: 'VemProEvento', address: env.SMTP_FROM || env.SMTP_USER },
    to: account.email,
    subject: '🔐 Teu código pra trocar a senha — VemProEvento',
    text, html,
    attachments: [{
      filename: 'vemproevento.jpg', cid: 'logo@vemproevento',
      content: Buffer.from(LOGO_JPEG_BASE64, 'base64'), contentType: 'image/jpeg',
    }],
  };
}

// Pede o código. Retorna sempre 'ok' pra tela (mensagem neutra); o valor
// interno ('enviado'/'sem-conta'/'limite'/'sem-smtp'/'falhou') é só pra
// log/teste e nunca aparece pra quem pediu.
async function requestPasswordReset(email, opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || Date.now();
  const clean = String(email || '').trim();
  if (!clean) return 'sem-conta';
  const account = await db.prepare('SELECT * FROM accounts WHERE LOWER(email)=LOWER(?)').get(clean);
  if (!account) return 'sem-conta';
  const recent = await db.prepare(
    'SELECT COUNT(*) AS n FROM password_resets WHERE account_id=? AND created_ms>?').get(account.id, now - 60 * 60 * 1000);
  if (Number(recent.n) >= RESET_MAX_PER_HOUR) {
    console.error(`recuperação de senha: limite de códigos atingido pra conta ${account.id}`);
    return 'limite';
  }
  const code6 = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  // Código novo invalida os anteriores ainda não usados.
  await db.prepare('UPDATE password_resets SET used=1 WHERE account_id=? AND used=0').run(account.id);
  await db.prepare('INSERT INTO password_resets (account_id,code_hash,expires_ms,created_ms) VALUES (?,?,?,?)')
    .run(account.id, hashResetCode(code6), now + RESET_CODE_TTL_MS, now);
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) {
    console.error('recuperação de senha: SMTP não configurado, código não enviado');
    return 'sem-smtp';
  }
  try {
    await sendMailWithFallback(buildPasswordResetEmail(account, code6, env), opts);
    return 'enviado';
  } catch (e) {
    console.error(`email de recuperação de senha NÃO enviado: [${e.code || 'sem-código'}] ${e.message}`);
    return 'falhou';
  }
}

// Troca a senha com o código. Sucesso: { ok:true, account, token } com
// sessão nova (sessões antigas da conta são apagadas). Erro: { ok:false,
// error } com mensagem clara em PT, sem vazar se a conta existe.
async function resetPassword(email, code6, newPassword, opts = {}) {
  const now = opts.now || Date.now();
  const generic = 'Código errado ou vencido. Confere o e-mail (e o spam) e tenta de novo — ou pede um código novo.';
  if (!newPassword || newPassword.length < 6) return { ok: false, error: 'A senha nova precisa de pelo menos 6 caracteres.' };
  const clean = String(email || '').trim();
  const account = clean
    ? await db.prepare('SELECT * FROM accounts WHERE LOWER(email)=LOWER(?)').get(clean)
    : null;
  if (!account) return { ok: false, error: generic };
  const reset = await db.prepare(
    'SELECT * FROM password_resets WHERE account_id=? AND used=0 ORDER BY id DESC LIMIT 1').get(account.id);
  if (!reset) return { ok: false, error: generic };
  if (Number(reset.attempts) >= RESET_MAX_ATTEMPTS || Number(reset.expires_ms) < now) {
    await db.prepare('UPDATE password_resets SET used=1 WHERE id=?').run(reset.id);
    return { ok: false, error: generic };
  }
  const given = Buffer.from(hashResetCode(String(code6 || '').trim()), 'hex');
  const stored = Buffer.from(String(reset.code_hash), 'hex');
  if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) {
    await db.prepare('UPDATE password_resets SET attempts=attempts+1 WHERE id=?').run(reset.id);
    return { ok: false, error: generic };
  }
  await db.prepare('UPDATE password_resets SET used=1 WHERE id=?').run(reset.id);
  await db.prepare('UPDATE accounts SET pass_hash=? WHERE id=?').run(hashPass(newPassword), account.id);
  await db.prepare('DELETE FROM sessions WHERE account_id=?').run(account.id);
  const token = crypto.randomBytes(24).toString('hex');
  await db.prepare('INSERT INTO sessions VALUES (?,?)').run(token, account.id);
  return { ok: true, account, token };
}

// Reenvio automático: pedidos confirmados sem e-mail enviado recebem o
// ingresso com QR. Roda ao subir o servidor e a cada 10 min — cobre quem
// pagou enquanto o SMTP estava fora (ex.: porta 587 bloqueada no Render)
// e qualquer falha passageira. Falhou de novo? Fica email_sent=0 e a
// próxima rodada tenta outra vez. Sem SMTP configurado, não faz nada.
let resendingEmails = false;
async function resendPendingEmails(opts = {}) {
  const env = opts.env || process.env;
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) return { checked: 0, sent: 0, failed: 0, skipped: 'sem-smtp' };
  if (resendingEmails) return { checked: 0, sent: 0, failed: 0, skipped: 'ja-rodando' };
  resendingEmails = true;
  const result = { checked: 0, sent: 0, failed: 0 };
  try {
    const pending = await db.prepare(
      "SELECT * FROM orders WHERE status='confirmado' AND (email_sent IS NULL OR email_sent=0) ORDER BY id ASC LIMIT 50").all();
    // Reembolso cujo aviso não saiu (SMTP fora na hora) também reenvia.
    const pendingRefunds = await db.prepare(
      "SELECT * FROM orders WHERE status='reembolsado' AND (refund_email_sent IS NULL OR refund_email_sent=0) ORDER BY id ASC LIMIT 50").all();
    // Reembolso pedido pelo comprador cujo aviso ao organizador não
    // saiu (SMTP fora na hora) também reenvia.
    const pendingNotices = await db.prepare(
      "SELECT * FROM orders WHERE status='reembolsado' AND refund_requested_at IS NOT NULL AND refund_requested_at<>'' AND (refund_request_email_sent IS NULL OR refund_request_email_sent=0) ORDER BY id ASC LIMIT 50").all();
    result.checked = pending.length + pendingRefunds.length + pendingNotices.length;
    if (pending.length) console.log(`reenvio de e-mail: ${pending.length} pedido(s) confirmado(s) sem e-mail`);
    for (const order of pending) {
      const tickets = await db.prepare('SELECT * FROM tickets WHERE order_id=?').all(order.id);
      if (!tickets.length) { console.error(`reenvio: pedido ${order.code} confirmado sem ingresso — pulando`); result.failed++; continue; }
      const r = await sendTicketEmail(order, tickets, opts);
      if (r === 'enviado') result.sent++;
      else if (r === 'falhou') result.failed++;
    }
    if (pendingRefunds.length) console.log(`reenvio de e-mail: ${pendingRefunds.length} reembolso(s) sem aviso ao comprador`);
    for (const order of pendingRefunds) {
      const r = await sendRefundEmail(order, opts);
      if (r === 'enviado') result.sent++;
      else if (r === 'falhou') result.failed++;
    }
    if (pendingNotices.length) console.log(`reenvio de e-mail: ${pendingNotices.length} reembolso(s) sem aviso ao organizador`);
    for (const order of pendingNotices) {
      const r = await sendRefundNoticeEmail(order, opts);
      if (r === 'enviado') result.sent++;
      else if (r === 'falhou') result.failed++;
    }
    if (result.checked) console.log(`reenvio de e-mail: ${result.sent} enviado(s), ${result.failed} falha(s)`);
  } catch (e) { console.error('reenvio de e-mail falhou:', e.message); }
  finally { resendingEmails = false; }
  return result;
}

// ---- Repasse automático pro organizador (90% via Pix, 3 dias após o evento) ----
// Pedido do dono: acabou o evento, deu 3 dias (igual Sympla), os 90% do organizador caem
// sozinhos na chave Pix dele; o VemProEvento fica com os 10% (a taxa já
// separada em orders.fee). Varredura ao subir o servidor e a cada 1h.
//
// API: Mercado Pago Payouts — POST /v1/payouts com transação type 'pix'
// (pix.type: CPF/CNPJ/EMAIL/PHONE/PIX_CODE, pix.chave, amount BRL).
// ATENÇÃO (sinceridade): em PRODUÇÃO o Payouts NÃO funciona só com o
// Access Token. A doc do MP exige assinatura do corpo (header X-signature,
// ed25519 em base64 + X-enforce-signature: true) com um par de chaves
// próprio: a chave PÚBLICA é enviada ao time de integrações do Mercado
// Pago pra eles cadastrarem, e a PRIVADA fica aqui na env var
// MP_PAYOUT_PRIVATE_KEY (só no Render, nunca no código/chat). Sem essa
// chave, o site NÃO tenta enviar: marca o repasse como
// 'aguardando-ativacao', avisa o dono por e-mail e tenta de novo na
// próxima varredura — quando a ativação for feita, sai sozinho.
// Também precisa: aplicação habilitada pra Payouts na conta do MP e
// SALDO disponível na conta de origem.
//
// Idempotência: 1 linha em payouts por evento (event_id UNIQUE) +
// external_reference e X-Idempotency-Key estáveis por tentativa. A
// transação do MP é assíncrona (created/approved/in_process = no caminho;
// success/processed = caiu; rejected/error = falhou): enquanto está
// 'processando' a varredura só CONSULTA o status (GET
// /v1/payouts/{id}/transactions), nunca cria outro payout. Só depois de
// rejeição definitiva é que uma nova tentativa (nova referência) é criada.
// Reembolso depois do repasse: o pedido sai das contas, mas o dinheiro já
// foi — por isso o repasse é 3 dias depois (janela pros reembolsos) e o
// valor é recalculado a cada tentativa ainda não paga.
const PAYOUT_DELAY_MS = 3 * 24 * 60 * 60 * 1000;
const MP_PAYOUT_MIN = 1.00; // mínimo da API de Payouts por transação

const PIX_KEY_TYPES = { CPF: 'CPF', CNPJ: 'CNPJ', EMAIL: 'E-mail', PHONE: 'Telefone', PIX_CODE: 'Chave aleatória' };
function cpfOk(d) {
  if (!/^\d{11}$/.test(d) || /^(\d)\1{10}$/.test(d)) return false;
  for (const [len, start] of [[9, 10], [10, 11]]) {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(d[i]) * (start - i);
    if ((sum * 10) % 11 % 10 !== Number(d[len])) return false;
  }
  return true;
}
function cnpjOk(d) {
  if (!/^\d{14}$/.test(d) || /^(\d)\1{13}$/.test(d)) return false;
  for (const len of [12, 13]) {
    let sum = 0, w = len - 7;
    for (let i = 0; i < len; i++) { sum += Number(d[i]) * w; w = w === 2 ? 9 : w - 1; }
    if ((sum % 11 < 2 ? 0 : 11 - (sum % 11)) !== Number(d[len])) return false;
  }
  return true;
}
// Valida e normaliza a chave Pix do organizador. Retorna {ok, type, key}
// (key já no formato que a API espera) ou {ok:false, error} em PT.
function normalizePixKey(type, raw) {
  const t = String(type || '').trim().toUpperCase();
  const v = String(raw || '').trim();
  if (!PIX_KEY_TYPES[t]) return { ok: false, error: 'Escolhe o tipo da chave Pix (CPF, CNPJ, e-mail, telefone ou aleatória).' };
  if (!v) return { ok: false, error: 'Digita a chave Pix pra onde o repasse vai cair.' };
  if (t === 'CPF') {
    const d = v.replace(/\D/g, '');
    if (!cpfOk(d)) return { ok: false, error: 'Esse CPF não confere. Digita os 11 números do CPF da chave Pix.' };
    return { ok: true, type: t, key: `${d.slice(0,3)}.${d.slice(3,6)}.${d.slice(6,9)}-${d.slice(9)}` };
  }
  if (t === 'CNPJ') {
    const d = v.replace(/\D/g, '');
    if (!cnpjOk(d)) return { ok: false, error: 'Esse CNPJ não confere. Digita os 14 números do CNPJ da chave Pix.' };
    return { ok: true, type: t, key: `${d.slice(0,2)}.${d.slice(2,5)}.${d.slice(5,8)}/${d.slice(8,12)}-${d.slice(12)}` };
  }
  if (t === 'EMAIL') {
    const e = v.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) return { ok: false, error: 'Esse e-mail não parece válido. Confere a chave Pix de e-mail.' };
    return { ok: true, type: t, key: e };
  }
  if (t === 'PHONE') {
    let d = v.replace(/\D/g, '');
    if (d.startsWith('55') && d.length > 11) d = d.slice(2);
    if (!/^[1-9]\d{9,10}$/.test(d)) return { ok: false, error: 'Telefone da chave Pix tem que ter DDD + número (ex.: 61 99999-9999).' };
    return { ok: true, type: t, key: '+55' + d };
  }
  // PIX_CODE (aleatória/EVP): UUID
  const u = v.toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(u))
    return { ok: false, error: 'Chave aleatória é aquele código comprido com traços (UUID) que o banco mostra. Copia e cola ele inteiro.' };
  return { ok: true, type: t, key: u };
}
const maskPixKey = (type, key) => {
  const k = String(key || '');
  if (!k) return '';
  if (type === 'EMAIL') { const [a, b] = k.split('@'); return (a || '').slice(0, 2) + '•••@' + (b || ''); }
  return k.length <= 6 ? '•••' : k.slice(0, 3) + '•••' + k.slice(-3);
};

// Quando o repasse vence: data/hora do evento (fuso de Brasília) + 3 dias.
function payoutDueAt(ev) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ev.date || ''));
  if (!m) return null;
  const time = /^\d{2}:\d{2}/.test(String(ev.time || '')) ? ev.time : '23:59';
  const start = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${time}:00-03:00`);
  return Number.isNaN(start) ? null : start + PAYOUT_DELAY_MS;
}
const fmtDayMonth = ms => {
  const d = new Date(ms - 3 * 3600000); // exibe no fuso de Brasília
  return String(d.getUTCDate()).padStart(2, '0') + '/' + String(d.getUTCMonth() + 1).padStart(2, '0');
};
const fmtDateBR = ms => fmtDayMonth(ms) + '/' + new Date(ms - 3 * 3600000).getUTCFullYear();
const nowStamp = (now = Date.now()) => new Date(now - 3 * 3600000).toISOString().slice(0, 19).replace('T', ' ');

function buildPayoutPayload(ev, payout) {
  const ref = payout.mp_external_reference;
  return {
    external_reference: ref,
    description: `Repasse VemProEvento evento ${ev.id}`,
    transactions: [{
      description: `Repasse de 90 por cento do evento ${ev.id}`,
      type: 'pix',
      pix: { type: payout.pix_key_type, chave: payout.pix_key },
      amount: { currency: 'BRL', value: Math.round(Number(payout.amount) * 100) / 100 },
      external_reference: ref,
    }],
  };
}
// Assinatura ed25519 do corpo (exigida pelo Payouts em produção).
function signPayoutBody(body, privateKeyPem) {
  const pem = String(privateKeyPem || '').replace(/\\n/g, '\n').trim();
  if (!pem) return null;
  return crypto.sign(null, Buffer.from(body), pem).toString('base64');
}

function buildPayoutPaidEmail(ev, organizer, payout, env = process.env, baseUrl = '') {
  return buildBrandNoticeEmail({
    to: organizer.email,
    subject: `💰 Teu repasse caiu — ${ev.title}`,
    tagline: 'Repasse feito',
    greetingName: organizer.name,
    introHtml: `O repasse do teu evento foi feito via <b>Pix</b>: <b>${money(payout.amount)}</b> (90% das vendas confirmadas; os outros 10% são a taxa do VemProEvento) pra tua chave Pix <b>${esc(maskPixKey(payout.pix_key_type, payout.pix_key))}</b>. Confere aí na tua conta! 🎉`,
    introText: `O repasse do teu evento foi feito via Pix: ${money(payout.amount)} (90% das vendas confirmadas; os outros 10% são a taxa do VemProEvento) pra tua chave Pix ${maskPixKey(payout.pix_key_type, payout.pix_key)}. Confere aí na tua conta!`,
    order: { code: '', total: payout.amount }, ev, env,
    extraHtml: `<p style="margin:16px 0 0;font-size:15px;line-height:1.55">🧾 Vendas confirmadas: <b>${money(payout.gross)}</b> · Taxa VemProEvento (10%): <b>${money(payout.fee)}</b> · <b>Teu repasse: ${money(payout.amount)}</b></p>`,
    extraText: [`Vendas confirmadas: ${money(payout.gross)} · Taxa VemProEvento (10%): ${money(payout.fee)} · Teu repasse: ${money(payout.amount)}`],
    cta: { label: 'Ver meu painel', url: (baseUrl || APP_URL || '') + '/organizar' },
    footerText: `Repasse do evento ${ev.id} · ${money(payout.amount)} via Pix`,
  });
}
function buildPayoutMissingKeyEmail(ev, organizer, payout, env = process.env, baseUrl = '') {
  return buildBrandNoticeEmail({
    to: organizer.email,
    subject: `⚠️ Falta tua chave Pix pra receber o repasse — ${ev.title}`,
    tagline: 'Falta a chave Pix',
    greetingName: organizer.name,
    introHtml: `Teu evento acabou e tem <b>${money(payout.amount)}</b> de repasse esperando — mas tu ainda não cadastrou a <b>chave Pix</b> pra onde o dinheiro cai. Cadastra no painel que o repasse sai sozinho na próxima varredura.`,
    introText: `Teu evento acabou e tem ${money(payout.amount)} de repasse esperando — mas tu ainda não cadastrou a chave Pix pra onde o dinheiro cai. Cadastra no painel que o repasse sai sozinho na próxima varredura.`,
    order: { code: '', total: payout.amount }, ev, env,
    cta: { label: 'Cadastrar minha chave Pix', url: (baseUrl || APP_URL || '') + '/organizar' },
    footerText: `Repasse aguardando chave Pix · ${money(payout.amount)}`,
  });
}
function buildPayoutFailureEmail(ev, organizer, payout, error, env = process.env, baseUrl = '') {
  const to = env.OWNER_EMAIL || env.SMTP_FROM || env.SMTP_USER;
  return buildBrandNoticeEmail({
    to,
    subject: `⚠️ Repasse não saiu — ${ev.title}`,
    tagline: 'Repasse com problema',
    greetingName: 'dono do VemProEvento',
    introHtml: `O repasse automático de <b>${money(payout.amount)}</b> pro organizador <b>${esc(organizer?.name || '')}</b> (${esc(organizer?.email || '')}) <b>não saiu</b>: ${esc(error)}<br><br>O site tenta de novo sozinho na próxima varredura (a cada 1h). Se for saldo, deixa saldo na conta do Mercado Pago; se for ativação do Payouts, falta cadastrar a chave pública no Mercado Pago e a privada no Render (MP_PAYOUT_PRIVATE_KEY).`,
    introText: `O repasse automático de ${money(payout.amount)} pro organizador ${organizer?.name || ''} (${organizer?.email || ''}) não saiu: ${error} O site tenta de novo sozinho na próxima varredura (a cada 1h).`,
    order: { code: '', total: payout.amount }, ev, env,
    cta: { label: 'Abrir o site', url: (baseUrl || APP_URL || '') + '/organizar' },
    footerText: `Repasse do evento ${ev.id} · ${money(payout.amount)} · status ${payout.status}`,
  });
}

const payoutEmailSending = new Set();
async function sendPayoutEmail(kind, ev, organizer, payout, opts = {}) {
  const env = opts.env || process.env;
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) return 'sem-smtp';
  const flag = kind === 'pago' ? 'email_sent' : kind === 'sem-chave' ? 'warn_email_sent' : 'owner_alert_email_sent';
  if (Number(payout[flag]) === 1) return 'ja-enviado';
  const key = kind + '-' + payout.id;
  if (payoutEmailSending.has(key)) return 'enviando';
  payoutEmailSending.add(key);
  try {
    const mail = kind === 'pago' ? buildPayoutPaidEmail(ev, organizer, payout, env, opts.baseUrl || '')
      : kind === 'sem-chave' ? buildPayoutMissingKeyEmail(ev, organizer, payout, env, opts.baseUrl || '')
      : buildPayoutFailureEmail(ev, organizer, payout, payout.error || 'erro desconhecido', env, opts.baseUrl || '');
    if (!mail.to) return 'sem-destinatario';
    await sendMailWithFallback(mail, opts);
    await db.prepare(`UPDATE payouts SET ${flag}=1 WHERE id=?`).run(payout.id);
    payout[flag] = 1;
    return 'enviado';
  } catch (e) { console.error(`email de repasse (${kind}) evento ${ev.id} NÃO enviado: [${e.code || 'sem-código'}] ${e.message}`); return 'falhou'; }
  finally { payoutEmailSending.delete(key); }
}

function mpPayoutFriendlyError(data, status, tx) {
  const raw = [data?.message, data?.error, tx?.status_detail, tx?.error?.message].filter(Boolean).join(' ');
  console.error('Mercado Pago payout erro', status, raw);
  if (/insufficient/i.test(raw)) return 'Saldo insuficiente na conta do Mercado Pago pra fazer o repasse agora.';
  if (/signature|assinatura/i.test(raw)) return 'O Mercado Pago recusou a assinatura do Payouts — confere se a chave pública foi cadastrada com o time de integrações e se a privada (MP_PAYOUT_PRIVATE_KEY) é do mesmo par.';
  if (status === 401 || status === 403) return 'O Mercado Pago recusou a credencial/ativação do Payouts (aplicação pode não estar habilitada pra Payouts, ou o Access Token não é o de produção).';
  if (/pix|chave|key/i.test(raw)) return 'O Mercado Pago recusou a chave Pix do organizador — confere se a chave está certa e ativa no banco dele.';
  if (/by_bank|by_provider|high_risk|review_manual|other_reason/i.test(raw)) return 'O banco de destino recusou o Pix do repasse (' + raw + '). O site tenta de novo na próxima varredura.';
  return 'O Mercado Pago não aceitou o repasse agora (' + (raw || status) + '). O site tenta de novo na próxima varredura.';
}

let processingPayouts = false;
async function processPayouts(opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || Date.now();
  const fetchImpl = opts.fetchImpl || fetch;
  const token = opts.token !== undefined ? opts.token : MP_TOKEN;
  const privateKey = opts.privateKey !== undefined ? opts.privateKey : env.MP_PAYOUT_PRIVATE_KEY;
  if (processingPayouts) return { checked: 0, paid: 0, failed: 0, skipped: 'ja-rodando' };
  processingPayouts = true;
  const result = { checked: 0, paid: 0, processing: 0, failed: 0, waiting: 0 };
  try {
    const events = await db.prepare(`SELECT e.*, a.name AS organizer_name, a.email AS organizer_email,
        a.pix_key AS organizer_pix_key, a.pix_key_type AS organizer_pix_key_type,
        COALESCE(o.gross, 0) AS gross, COALESCE(o.fees, 0) AS fees
      FROM events e JOIN accounts a ON a.id=e.owner_id
      LEFT JOIN (SELECT event_id, SUM(total) AS gross, SUM(fee) AS fees FROM orders WHERE status='confirmado' GROUP BY event_id) o ON o.event_id=e.id
      ORDER BY e.id ASC`).all();
    for (const ev of events) {
      const due = payoutDueAt(ev);
      if (!due || due > now) continue; // ainda não deu 3 dias do evento
      const gross = Math.round(Number(ev.gross || 0) * 100) / 100;
      const fee = Math.round(Number(ev.fees || 0) * 100) / 100;
      const amount = Math.round((gross - fee) * 100) / 100;
      let payout = await db.prepare('SELECT * FROM payouts WHERE event_id=?').get(ev.id);
      if (payout?.status === 'pago') {
        // Só falta (re)enviar o e-mail de aviso, se ele falhou na hora.
        if (Number(payout.email_sent) !== 1)
          await sendPayoutEmail('pago', ev, { name: ev.organizer_name, email: ev.organizer_email }, payout, opts);
        continue;
      }
      if (amount <= 0) continue; // sem venda confirmada (ou tudo reembolsado)
      result.checked++;
      const organizer = { id: ev.owner_id, name: ev.organizer_name, email: ev.organizer_email };
      if (!payout) {
        try {
          const ins = await db.prepare(`INSERT INTO payouts (event_id,organizer_id,amount,gross,fee,status)
            VALUES (?,?,?,?,?,'pendente')`).run(ev.id, ev.owner_id, amount, gross, fee);
          payout = await db.prepare('SELECT * FROM payouts WHERE id=?').get(ins.lastInsertRowid);
        } catch { payout = await db.prepare('SELECT * FROM payouts WHERE event_id=?').get(ev.id); }
        if (!payout || payout.status === 'pago') continue;
      }
      // Valor recalculado a cada tentativa não paga (reembolso que entrou
      // na janela dos 3 dias sai da conta).
      payout.amount = amount; payout.gross = gross; payout.fee = fee;

      const failWith = async (status, error, alertKind) => {
        const changed = payout.error !== error || payout.status !== status;
        await db.prepare(`UPDATE payouts SET amount=?,gross=?,fee=?,status=?,error=?,
          owner_alert_email_sent=? WHERE id=?`)
          .run(amount, gross, fee, status, error, changed ? 0 : Number(payout.owner_alert_email_sent || 0), payout.id);
        payout.status = status; payout.error = error;
        if (changed) payout.owner_alert_email_sent = 0;
        result.failed++;
        console.error(`repasse evento ${ev.id} (${money(amount)}): ${error}`);
        if (alertKind) await sendPayoutEmail(alertKind, ev, organizer, payout, opts);
      };

      // Sem chave Pix do organizador: não repassa, avisa ele (1x) e espera.
      const norm = normalizePixKey(ev.organizer_pix_key_type, ev.organizer_pix_key);
      if (!norm.ok) {
        await db.prepare(`UPDATE payouts SET amount=?,gross=?,fee=?,status='sem-chave',error=? WHERE id=?`)
          .run(amount, gross, fee, 'Organizador sem chave Pix cadastrada (ou chave inválida).', payout.id);
        payout.status = 'sem-chave'; result.waiting++;
        await sendPayoutEmail('sem-chave', ev, organizer, payout, opts);
        continue;
      }
      if (Number(payout.warn_email_sent) === 1)
        await db.prepare('UPDATE payouts SET warn_email_sent=0 WHERE id=?').run(payout.id);
      payout.pix_key = norm.key; payout.pix_key_type = norm.type;

      if (amount < MP_PAYOUT_MIN) {
        await failWith('falhou', `Repasse de ${money(amount)} é menor que o mínimo de ${money(MP_PAYOUT_MIN)} da API de Payouts do Mercado Pago — precisa repassar na mão.`, 'falha');
        continue;
      }
      // Sem token ou sem chave de assinatura: NÃO chama a API (produção
      // recusaria). Marca aguardando ativação e avisa o dono 1x por erro.
      if (!token || !privateKey) {
        await failWith('aguardando-ativacao',
          !token ? 'Falta MP_ACCESS_TOKEN no servidor pra repassar.'
                 : 'Falta ativar o Payouts: cadastrar a chave pública ed25519 com o time de integrações do Mercado Pago e pôr a privada em MP_PAYOUT_PRIVATE_KEY no Render. Sem isso o Mercado Pago recusa o envio em produção.',
          'falha');
        continue;
      }

      try {
        // Já criado no MP e aguardando: só consulta o status, sem duplicar.
        if (payout.mp_payout_id && payout.status === 'processando') {
          const r = await fetchImpl(`https://api.mercadopago.com/v1/payouts/${encodeURIComponent(payout.mp_payout_id)}/transactions`,
            { headers: { Authorization: 'Bearer ' + token } });
          const data = await r.json().catch(() => ({}));
          const tx = (data.transactions || [])[0] || data;
          await settlePayoutTx(ev, organizer, payout, tx, r.status, opts, result, failWith);
          continue;
        }
        // Nova tentativa (1ª vez ou depois de rejeição definitiva): nova
        // referência/idempotência só aqui — retry de rede da MESMA
        // tentativa reusa a referência gravada.
        if (!payout.mp_external_reference || payout.status === 'falhou') {
          const attempt = Number(payout.attempts || 0) + 1;
          payout.attempts = attempt;
          payout.mp_external_reference = `repasse-evento-${ev.id}-${attempt}`;
          payout.mp_payout_id = '';
          await db.prepare(`UPDATE payouts SET attempts=?,mp_external_reference=?,mp_payout_id='',
            amount=?,gross=?,fee=?,pix_key=?,pix_key_type=?,status='processando',error='' WHERE id=?`)
            .run(attempt, payout.mp_external_reference, amount, gross, fee, norm.key, norm.type, payout.id);
        } else {
          await db.prepare(`UPDATE payouts SET amount=?,gross=?,fee=?,pix_key=?,pix_key_type=?,status='processando' WHERE id=?`)
            .run(amount, gross, fee, norm.key, norm.type, payout.id);
        }
        payout.status = 'processando';
        const body = JSON.stringify(buildPayoutPayload(ev, payout));
        const signature = signPayoutBody(body, privateKey);
        const r = await fetchImpl('https://api.mercadopago.com/v1/payouts', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
            'X-Idempotency-Key': 'vemproevento-' + payout.mp_external_reference,
            'X-test-token': 'false',
            'X-enforce-signature': 'true',
            'X-signature': signature,
          },
          body,
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.id) {
          // Rejeição na criação: próxima varredura tenta de novo (nova
          // referência, pois esta pode ter sido registrada pelo MP).
          await failWith('falhou', mpPayoutFriendlyError(data, r.status, (data.transactions || [])[0]), 'falha');
          continue;
        }
        payout.mp_payout_id = String(data.id);
        await db.prepare("UPDATE payouts SET mp_payout_id=?,status='processando' WHERE id=?").run(payout.mp_payout_id, payout.id);
        const tx = (data.transactions || [])[0] || {};
        await settlePayoutTx(ev, organizer, payout, tx, r.status, opts, result, failWith);
      } catch (e) {
        // Rede/timeout: resultado desconhecido — mantém 'processando' com
        // a mesma referência/idempotência; a próxima varredura consulta
        // ou repete a MESMA tentativa sem duplicar o Pix.
        console.error(`repasse evento ${ev.id}: erro de rede (${e.message}) — tenta de novo na próxima varredura`);
        result.failed++;
      }
    }
    if (result.checked) console.log(`repasse automático: ${result.checked} evento(s) vencido(s), ${result.paid} pago(s), ${result.processing} processando, ${result.waiting} sem chave, ${result.failed} falha(s)`);
  } catch (e) { console.error('repasse automático falhou:', e.message); }
  finally { processingPayouts = false; }
  return result;
}

// Fecha o destino de uma transação do Payouts conforme o status do MP.
async function settlePayoutTx(ev, organizer, payout, tx, httpStatus, opts, result, failWith) {
  const st = String(tx?.status || '').toLowerCase();
  if (st === 'success' || st === 'processed') {
    await db.prepare(`UPDATE payouts SET status='pago',paid_at=?,error='',amount=?,gross=?,fee=?,
      pix_key=?,pix_key_type=? WHERE id=?`)
      .run(nowStamp(opts.now || Date.now()), payout.amount, payout.gross, payout.fee, payout.pix_key, payout.pix_key_type, payout.id);
    payout.status = 'pago'; payout.paid_at = nowStamp(opts.now || Date.now());
    result.paid++;
    console.log(`repasse evento ${ev.id}: ${money(payout.amount)} via Pix pra ${maskPixKey(payout.pix_key_type, payout.pix_key)} (payout ${payout.mp_payout_id})`);
    await sendPayoutEmail('pago', ev, organizer, payout, opts);
    return;
  }
  if (['rejected', 'error', 'failed', 'canceled', 'refunded'].includes(st)) {
    await failWith('falhou', mpPayoutFriendlyError({}, httpStatus, tx), 'falha');
    return;
  }
  // created/approved/in_process/pending/transaction_in_process (ou sem
  // status na resposta): aceito e a caminho — próxima varredura consulta.
  result.processing++;
  console.log(`repasse evento ${ev.id}: enviado ao Mercado Pago, aguardando confirmação (status ${st || 'sem status'})`);
}

// Repasse pago NA MÃO pelo dono (botão "Marcar como pago" no /admin),
// enquanto a ativação do Payouts no Mercado Pago não sai: ele faz o Pix
// por fora, marca aqui, fica registrado com data e o organizador recebe
// o mesmo e-mail de "repasse caiu". Nunca duplica: evento já 'pago'
// devolve ja-pago sem mexer em nada, e repasse 'processando' no MP não
// pode ser marcado (o Pix automático pode cair — pagaria 2x).
const markingPayoutPaid = new Set();
async function markPayoutPaidManually(eventId, opts = {}) {
  const id = Number(eventId);
  if (!id) return { ok: false, error: 'Evento não encontrado.' };
  if (markingPayoutPaid.has(id)) return { ok: false, error: 'Esse repasse já está sendo marcado como pago. Espera um instante e atualiza a página.' };
  markingPayoutPaid.add(id);
  try {
    const ev = await db.prepare(`SELECT e.*, a.name AS organizer_name, a.email AS organizer_email,
        a.pix_key AS organizer_pix_key, a.pix_key_type AS organizer_pix_key_type,
        COALESCE(o.gross, 0) AS gross, COALESCE(o.fees, 0) AS fees
      FROM events e LEFT JOIN accounts a ON a.id=e.owner_id
      LEFT JOIN (SELECT event_id, SUM(total) AS gross, SUM(fee) AS fees FROM orders WHERE status='confirmado' GROUP BY event_id) o ON o.event_id=e.id
      WHERE e.id=?`).get(id);
    if (!ev) return { ok: false, error: 'Evento não encontrado.' };
    if (!ev.owner_id) return { ok: false, error: 'Esse evento não tem organizador (evento de teste) — não tem quem pagar.' };
    let payout = await db.prepare('SELECT * FROM payouts WHERE event_id=?').get(id);
    if (payout?.status === 'pago')
      return { ok: true, alreadyPaid: true, payout, ev, email: 'ja-enviado' };
    if (payout?.status === 'processando')
      return { ok: false, error: 'Esse repasse já foi enviado pro Mercado Pago e está confirmando — marcar na mão agora poderia pagar 2x. Espera a confirmação (a varredura consulta a cada 1h).' };
    const gross = Math.round(Number(ev.gross || 0) * 100) / 100;
    const fee = Math.round(Number(ev.fees || 0) * 100) / 100;
    const amount = Math.round((gross - fee) * 100) / 100;
    if (amount <= 0) return { ok: false, error: 'Esse evento não tem venda confirmada pra repassar (ou foi tudo reembolsado).' };
    const norm = normalizePixKey(ev.organizer_pix_key_type, ev.organizer_pix_key);
    const paidAt = nowStamp(opts.now || Date.now());
    if (!payout) {
      const ins = await db.prepare(`INSERT INTO payouts (event_id,organizer_id,amount,gross,fee,pix_key,pix_key_type,status,paid_at)
        VALUES (?,?,?,?,?,?,?,'pago',?)`)
        .run(id, ev.owner_id, amount, gross, fee, norm.ok ? norm.key : (ev.organizer_pix_key || ''), norm.ok ? norm.type : (ev.organizer_pix_key_type || ''), paidAt);
      payout = await db.prepare('SELECT * FROM payouts WHERE id=?').get(ins.lastInsertRowid);
    } else {
      // UPDATE guardado por status<>'pago': clique duplo não registra 2x.
      await db.prepare(`UPDATE payouts SET organizer_id=?,amount=?,gross=?,fee=?,pix_key=?,pix_key_type=?,
        status='pago',paid_at=?,error='',email_sent=0 WHERE id=? AND status<>'pago'`)
        .run(ev.owner_id, amount, gross, fee, norm.ok ? norm.key : payout.pix_key, norm.ok ? norm.type : payout.pix_key_type, paidAt, payout.id);
      payout = await db.prepare('SELECT * FROM payouts WHERE id=?').get(payout.id);
    }
    console.log(`repasse evento ${id}: ${money(amount)} marcado como pago na mão pelo dono (${paidAt})`);
    const email = await sendPayoutEmail('pago', ev,
      { name: ev.organizer_name, email: ev.organizer_email }, payout, opts.mailOpts || opts);
    return { ok: true, alreadyPaid: false, payout, ev, email };
  } finally { markingPayoutPaid.delete(id); }
}

async function confirmOrder(order) {
  // Reembolsado NUNCA volta a confirmado (webhook/polling atrasado do
  // pagamento original não pode ressuscitar ingresso reembolsado).
  if (order.status === 'confirmado' || order.status === 'reembolsado') return;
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
  if (!MP_TOKEN || order.status === 'confirmado' || order.status === 'reembolsado') return { status: order.status, mpStatus: '' };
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

// ---- Reembolso (padrão Sympla: organizador cancela e devolve) ----
// POST /v1/payments/{payment_id}/refunds com o MP_ACCESS_TOKEN: reembolso
// TOTAL do pedido. Pix volta pra conta de quem pagou; cartão volta pra
// fatura. Só o dono do evento; pedido confirmado; nenhum ingresso já
// usado no check-in; não reembolsa duas vezes. Se a API falhar, NADA
// muda no pedido (status continua confirmado) e o erro volta em
// português pro painel. Pedido grátis (R$ 0): não há o que devolver —
// só cancela e invalida os ingressos, sem chamar a API.
// Ao reembolsar: status 'reembolsado' (sai das contas do painel, que só
// somam 'confirmado'), check-in bloqueia, e-mail automático ao comprador
// (se o e-mail falhar, o reenvio automático tenta de novo depois — o
// reembolso em si NÃO é desfeito por falha de e-mail).
function mpRefundFriendlyError(data, status) {
  const raw = String(data?.message || '');
  const causes = (data?.cause || []).map(c => String(c.code || '') + ' ' + String(c.description || '')).join(' ');
  console.error('Mercado Pago reembolso erro', status, raw, causes);
  if (/already.*refund|refund.*already|fully refunded/i.test(raw + causes))
    return 'Esse pagamento já foi reembolsado no Mercado Pago. Confere no painel do Mercado Pago antes de tentar de novo.';
  if (/insufficient|balance|saldo/i.test(raw + causes))
    return 'Saldo insuficiente na conta do Mercado Pago pra devolver esse valor agora. Deixa saldo na conta e tenta de novo.';
  if (/expired|too old|deadline|prazo|not allowed|invalid.*status/i.test(raw + causes))
    return 'O Mercado Pago não aceitou reembolsar esse pagamento (pode ter passado do prazo de reembolso dele). Nesse caso, devolve direto pro comprador e avisa ele.';
  if (status === 401 || status === 403)
    return 'O Mercado Pago recusou a credencial do site. Confere o MP_ACCESS_TOKEN no Render (tem que ser o de produção).';
  return 'Não consegui reembolsar agora no Mercado Pago. Nada foi alterado no pedido — espera alguns segundos e tenta de novo.';
}

async function refundOrder(order, user, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const token = opts.token !== undefined ? opts.token : MP_TOKEN;
  const fail = error => ({ ok: false, error });
  const ev = await db.prepare('SELECT * FROM events WHERE id=?').get(order.event_id);
  // byBuyer: quem pediu foi o comprador (requestRefund já conferiu que
  // o pedido é dele) — reembolso automático, sem aprovação do organizador.
  if (!opts.byBuyer && (!ev || !user || ev.owner_id !== user.id)) return fail('Esse pedido não é de um evento teu.');
  // Relê o pedido do banco: a cópia da tela pode estar velha (ex.: outro
  // clique já reembolsou, ou o check-in usou o ingresso nesse meio-tempo).
  const fresh = await db.prepare('SELECT * FROM orders WHERE id=?').get(order.id);
  if (!fresh) return fail('Pedido não encontrado.');
  if (fresh.status === 'reembolsado') return fail('Esse pedido já foi reembolsado.');
  if (fresh.status !== 'confirmado') return fail('Só dá pra reembolsar pedido confirmado (esse está "' + fresh.status + '").');
  const used = Number((await db.prepare('SELECT COUNT(*) c FROM tickets WHERE order_id=? AND used=1').get(fresh.id)).c);
  if (used > 0) return fail('Não dá pra reembolsar: ingresso desse pedido já foi usado no check-in (a pessoa já entrou).');

  let refundId = '';
  if (Number(fresh.total) > 0) {
    if (!token) return fail('Pagamento ainda não conectado (falta MP_ACCESS_TOKEN no servidor) — não dá pra reembolsar.');
    let paymentId = fresh.mp_payment_id || '';
    if (!paymentId) {
      // Pedido antigo confirmado sem o id gravado: procura pelo código.
      try {
        const r = await fetchImpl(`https://api.mercadopago.com/v1/payments/search?external_reference=${encodeURIComponent(fresh.code)}`,
          { headers: { Authorization: 'Bearer ' + token } });
        if (r.ok) {
          const results = (await r.json()).results || [];
          const approved = results.find(p => p.external_reference === fresh.code && p.status === 'approved'
            && Math.abs(Number(p.transaction_amount) - Number(fresh.total)) < 0.01);
          if (approved) {
            paymentId = String(approved.id);
            await db.prepare('UPDATE orders SET mp_payment_id=? WHERE id=?').run(paymentId, fresh.id);
          }
        }
      } catch (e) { console.error('reembolso: busca do pagamento', fresh.code, e.message); }
    }
    if (!paymentId) return fail('Não achei o pagamento desse pedido no Mercado Pago pra devolver. Reembolsa direto no painel do Mercado Pago e avisa o comprador — nada foi alterado aqui.');
    let res, data;
    try {
      res = await fetchImpl(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}/refunds`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          // Mesma chave em clique duplo/retry: o MP não reembolsa 2x.
          'X-Idempotency-Key': fresh.code + '-refund',
        },
        body: JSON.stringify({}), // sem amount = reembolso total
      });
      data = await res.json().catch(() => ({}));
    } catch (e) {
      console.error('reembolso: rede', fresh.code, e.message);
      return fail('Não consegui falar com o Mercado Pago agora. Nada foi alterado no pedido — tenta de novo em alguns segundos.');
    }
    if (!res.ok || !data.id) return fail(mpRefundFriendlyError(data, res.status));
    refundId = String(data.id);
  }

  const refundedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
  // Pedido de reembolso do comprador em andamento fica 'aprovado'
  // (automático: pediu, reembolsou — ninguém aprova nem recusa).
  await db.prepare(`UPDATE orders SET status='reembolsado', refunded_at=?, mp_refund_id=?,
    refund_request_status=CASE WHEN refund_request_status='pendente' THEN 'aprovado' ELSE refund_request_status END,
    refund_decided_at=CASE WHEN refund_request_status='pendente' THEN ? ELSE refund_decided_at END
    WHERE id=? AND status='confirmado'`)
    .run(refundedAt, refundId, refundedAt, fresh.id);
  const done = await db.prepare('SELECT * FROM orders WHERE id=?').get(fresh.id);
  console.log(`reembolso: pedido ${done.code} reembolsado (${money(done.total)})${refundId ? ' refund ' + refundId : ' (grátis, sem API)'}`);
  const email = await sendRefundEmail(done, opts.mailOpts || {});
  return { ok: true, order: done, email };
}


// ---- Reembolso pedido pelo comprador: AUTOMÁTICO ----
// Decisão do dono: NADA de organizador aprovar. Tocou em "Pedir
// reembolso", o reembolso acontece na hora via API do Mercado Pago
// (refundOrder), querendo o organizador ou não: QR invalidado, e-mail
// pro comprador e aviso pro organizador de que foi reembolsado. Se a
// API falhar, erro claro pro comprador, nada muda no pedido e ele pode
// tentar de novo. Travas: só o comprador dono do pedido (conta logada
// com o mesmo e-mail ou quem tem o código do pedido), só pedido
// confirmado, nenhum ingresso já usado no check-in. Pedidos antigos
// 'pendente'/'recusado' (do fluxo de aprovação que não existe mais)
// podem pedir de novo e reembolsam na hora igual.
const nowText = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const isBuyerOwner = (order, user, codeProvided) =>
  Boolean(user && order && (String(user.email || '').toLowerCase() === String(order.buyer_email || '').toLowerCase()
    || (codeProvided && codeProvided === order.code)));

// Erros do Mercado Pago escritos pro organizador viram recado pro
// comprador (ele não resolve saldo/credencial — só pode tentar depois).
function buyerRefundError(error) {
  if (/Saldo insuficiente/i.test(error))
    return 'Não deu pra devolver o valor agora. Nada foi alterado no teu pedido — tenta de novo mais tarde ou fala com o organizador.';
  if (/credencial|MP_ACCESS_TOKEN|Pagamento ainda não conectado/i.test(error))
    return 'O reembolso automático está indisponível agora. Nada foi alterado no teu pedido — tenta de novo mais tarde ou fala com o organizador.';
  if (/painel do Mercado Pago/i.test(error))
    return 'Não consegui devolver automaticamente esse pagamento. Fala com o organizador pra ele devolver direto pra ti — nada foi alterado no teu pedido.';
  return error;
}

async function requestRefund(order, user, reason, opts = {}) {
  const fail = error => ({ ok: false, error });
  const fresh = await db.prepare('SELECT * FROM orders WHERE id=?').get(order.id);
  if (!fresh) return fail('Pedido não encontrado.');
  if (!isBuyerOwner(fresh, user, opts.codeProvided)) return fail('Esse pedido não é teu.');
  if (fresh.status === 'reembolsado') return fail('Esse pedido já foi reembolsado.');
  if (fresh.status !== 'confirmado') return fail('Só dá pra pedir reembolso de pedido confirmado (esse está "' + fresh.status + '").');
  const used = Number((await db.prepare('SELECT COUNT(*) c FROM tickets WHERE order_id=? AND used=1').get(fresh.id)).c);
  if (used > 0) return fail('Não dá pra pedir reembolso: ingresso desse pedido já foi usado no check-in (tu já entrou).');
  const cleanReason = String(reason || '').trim().slice(0, 500);
  const requestedAt = nowText();
  // Marca o pedido (motivo + quando) antes de reembolsar: o refundOrder
  // fecha como 'aprovado' (automático). Se a API falhar, volta pra ''
  // pra pessoa poder tentar de novo — nada fica "aguardando" ninguém.
  await db.prepare(`UPDATE orders SET refund_requested_at=?, refund_request_reason=?,
    refund_request_status='pendente', refund_decided_at='', refund_request_email_sent=0
    WHERE id=? AND status='confirmado'`).run(requestedAt, cleanReason, fresh.id);
  const r = await refundOrder(fresh, user, { ...opts, byBuyer: true });
  if (!r.ok) {
    await db.prepare(`UPDATE orders SET refund_request_status='', refund_requested_at=''
      WHERE id=? AND status='confirmado' AND refund_request_status='pendente'`).run(fresh.id);
    return fail(buyerRefundError(r.error));
  }
  console.log(`reembolso automático a pedido do comprador: ${r.order.code} (${money(r.order.total)})`);
  const notice = await sendRefundNoticeEmail(r.order, { ...(opts.mailOpts || {}), baseUrl: opts.baseUrl || '' });
  return { ok: true, order: r.order, email: r.email, notice };
}

// Bloco de reembolso nas telas do comprador (página do pedido e Meus
// ingressos): botão com confirmação + motivo opcional. Pedir reembolsa
// NA HORA, automaticamente — sem organizador aprovar ou recusar.
function refundRequestBlock(o, usados) {
  if (o.status !== 'confirmado') return '';
  if (usados > 0)
    return '<p class="muted">Ingresso já usado no check-in — não dá mais pra pedir reembolso desse pedido.</p>';
  return `<form method="post" action="/pedido/${esc(o.code)}/pedir-reembolso" class="card"
    onsubmit="return confirm('Pedir o reembolso de ${money(o.total)} do pedido ${esc(o.code)}? Ele acontece NA HORA, automaticamente: o valor volta pela mesma forma de pagamento e os ingressos são cancelados. Não tem volta.')">
    <b>Não vai poder ir?</b>
    <label>Motivo (opcional)<textarea name="reason" maxlength="500" rows="2" placeholder="Conta por que tu quer o reembolso (o organizador recebe o aviso)"></textarea></label>
    <button class="btn-danger">Pedir reembolso</button>
    <p class="muted">O reembolso é <b>automático e na hora</b> — não precisa o organizador aprovar. Pix volta pra conta de onde saiu; cartão volta pra fatura. Os ingressos são cancelados junto.</p></form>`;
}

// ---- Tela de entrada (primeira tela do site) ----
// Pedido do dono: ao abrir o link, a pessoa vê logo/nome da empresa e
// dois botões grandes, "Entrar" e "Criar conta". Só depois de logada ela
// vê os eventos (vitrine), compra e organiza. Quem já tem sessão cai
// direto na vitrine. Link direto de evento (/evento/:id) sem conta mostra
// a entrada primeiro e, depois de entrar/criar conta, volta pro evento
// (destino guardado no parâmetro ?next=, validado pra ser caminho interno).
function safeNext(v) {
  v = String(v || '').trim();
  // Só caminho interno simples: sem //host, sem barra invertida, sem
  // voltar pras telas de entrada/saída (evita loop e open-redirect).
  if (!/^\/(?![/\\])/.test(v)) return '/';
  if (/[\s<>"']/.test(v)) return '/';
  const pathOnly = v.split(/[?#]/)[0];
  if (['/entrar', '/criar-conta', '/esqueci-senha', '/redefinir-senha', '/sair', '/ping'].includes(pathOnly)) return '/';
  return v;
}
// Destino depois do login a partir da rota que a pessoa tentou abrir.
// Rota só-POST vira a página equivalente (comprar -> evento, etc.).
function destFor(pathname) {
  let m;
  if ((m = pathname.match(/^\/comprar\/(\d+)$/))) return '/evento/' + m[1];
  if ((m = pathname.match(/^\/pedido\/([\w-]+)\/(novo-pix|pedir-reembolso)$/))) return '/pedido/' + m[1];
  if (/^\/organizar\/(reembolsar|excluir)\//.test(pathname)) return '/organizar';
  if (/^\/admin\//.test(pathname)) return '/admin';
  if (pathname === '/webhook/mercadopago') return '/';
  return safeNext(pathname);
}
const brandShell = (title, inner) => `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} — VemProEvento</title><style>
*{box-sizing:border-box}body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;color:#1c1530;background:linear-gradient(135deg,#6d28d9,#db2777 60%,#f59e0b)}
.card{background:#fff;border-radius:24px;padding:34px 28px;width:100%;max-width:420px;text-align:center;box-shadow:0 18px 50px rgba(0,0,0,.28)}
.logo{width:140px;height:140px;object-fit:cover;border-radius:26px;display:block;margin:0 auto 14px}
.logo-sm{width:92px;height:92px;border-radius:20px}
h1{margin:0;font-size:34px;letter-spacing:-.5px}.tag{margin:6px 0 0;font-weight:700;color:#6d28d9}
.sub{color:#555;margin:14px 0 22px;line-height:1.45}
.btn{display:block;width:100%;padding:16px;border-radius:999px;font-size:18px;font-weight:800;text-decoration:none;margin:10px 0;border:2px solid #6d28d9}
.btn-main{background:linear-gradient(90deg,#6d28d9,#db2777);border-color:transparent;color:#fff}
.btn-alt{background:#fff;color:#6d28d9}
form{text-align:left}label{font-weight:600}input{width:100%;padding:12px;border:1px solid #ccc;border-radius:10px;margin:5px 0 13px;font-size:16px}
button.btn{cursor:pointer;font-family:inherit}
.err{color:#b91c1c;font-weight:600}.muted{color:#666;font-size:14px}.foot{margin-top:18px;color:#777;font-size:13px;line-height:1.5}
a{color:#6d28d9;font-weight:700}
</style></head><body><div class="card">${inner}</div></body></html>`;
const logoImg = cls => `<img class="logo ${cls || ''}" src="data:image/jpeg;base64,${LOGO_JPEG_BASE64}" alt="VemProEvento — Ingressos Online">`;
function entryPage(next) {
  const dest = safeNext(next);
  const q = dest === '/' ? '' : '?next=' + encodeURIComponent(dest);
  const hint = dest.startsWith('/evento/')
    ? 'Entra ou cria tua conta e a gente te leva direto pro evento que tu queria. 🎟️'
    : 'Entra ou cria tua conta pra ver os eventos e garantir teu ingresso.';
  return brandShell('Bem-vindo', `
    ${logoImg()}
    <h1>VemProEvento</h1>
    <p class="tag">Ingressos online 🎟️</p>
    <p class="sub">${hint}</p>
    <a class="btn btn-main" href="/entrar${q}">Entrar</a>
    <a class="btn btn-alt" href="/criar-conta${q}">Criar conta</a>
    <p class="foot">Pix ou cartão · QR Code no teu e-mail<br>Check-in pelo celular, sem fila de papel</p>`);
}
function authPage(kind, next, error) {
  const dest = safeNext(next);
  const q = dest === '/' ? '' : '?next=' + encodeURIComponent(dest);
  const isLogin = kind === 'entrar';
  return brandShell(isLogin ? 'Entrar' : 'Criar conta', `
    ${logoImg('logo-sm')}
    <h1 style="font-size:28px">${isLogin ? 'Entrar' : 'Criar conta'}</h1>
    <p class="tag">VemProEvento 🎟️</p>
    ${error ? `<p class="err">${esc(error)}</p>` : ''}
    <form method="post" action="/${kind}${q}" style="margin-top:18px">
      <input type="hidden" name="next" value="${esc(dest)}">
      ${isLogin ? '' : '<label>Teu nome<input name="name" required autocomplete="name"></label>'}
      <label>E-mail<input name="email" type="email" required autocomplete="email"></label>
      <label>Senha<input name="password" type="password" required autocomplete="${isLogin ? 'current-password' : 'new-password'}"></label>
      <button class="btn btn-main">${isLogin ? 'Entrar' : 'Criar conta'}</button>
    </form>
    ${isLogin ? `<p class="muted"><a href="/esqueci-senha${q}">Esqueci minha senha</a></p>` : ''}
    <p class="muted">${isLogin
      ? `Ainda não tem conta? <a href="/criar-conta${q}">Criar conta</a>`
      : `Já tem conta? <a href="/entrar${q}">Entrar</a>`}</p>`);
}
// Tela "Esqueci minha senha": pede o e-mail e manda o código.
function forgotPage(next, error) {
  const dest = safeNext(next);
  const q = dest === '/' ? '' : '?next=' + encodeURIComponent(dest);
  return brandShell('Esqueci minha senha', `
    ${logoImg('logo-sm')}
    <h1 style="font-size:28px">Esqueci minha senha</h1>
    <p class="tag">VemProEvento 🎟️</p>
    <p class="sub">Digita o e-mail da tua conta que a gente manda um código de 6 dígitos pra tu criar uma senha nova.</p>
    ${error ? `<p class="err">${esc(error)}</p>` : ''}
    <form method="post" action="/esqueci-senha${q}">
      <input type="hidden" name="next" value="${esc(dest)}">
      <label>E-mail da conta<input name="email" type="email" required autocomplete="email" autofocus></label>
      <button class="btn btn-main">Mandar o código</button>
    </form>
    <p class="muted">Lembrou a senha? <a href="/entrar${q}">Entrar</a></p>`);
}
// Tela do código: mensagem neutra (não diz se a conta existe), código +
// senha nova (duas vezes, pra não trocar com erro de digitação).
function resetPage(next, email, error) {
  const dest = safeNext(next);
  const q = dest === '/' ? '' : '?next=' + encodeURIComponent(dest);
  return brandShell('Criar senha nova', `
    ${logoImg('logo-sm')}
    <h1 style="font-size:28px">Criar senha nova</h1>
    <p class="tag">VemProEvento 🎟️</p>
    <p class="sub">Se esse e-mail tiver conta aqui, o código chegou nele. Olha a caixa de entrada e o spam — ele vale por 15 minutos.</p>
    ${error ? `<p class="err">${esc(error)}</p>` : ''}
    <form method="post" action="/redefinir-senha${q}">
      <input type="hidden" name="next" value="${esc(dest)}">
      <label>E-mail da conta<input name="email" type="email" required autocomplete="email" value="${esc(email || '')}"></label>
      <label>Código de 6 dígitos<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required autofocus placeholder="000000"></label>
      <label>Senha nova<input name="password" type="password" required autocomplete="new-password"></label>
      <label>Repete a senha nova<input name="password2" type="password" required autocomplete="new-password"></label>
      <button class="btn btn-main">Trocar senha e entrar</button>
    </form>
    <p class="muted">Não chegou? <a href="/esqueci-senha${q}">Pedir outro código</a> · <a href="/entrar${q}">Voltar pra entrar</a></p>`);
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
  const user = await db.prepare('SELECT a.* FROM sessions s JOIN accounts a ON a.id=s.account_id WHERE s.token=?').get(t) || null;
  // Conta do dono pelo e-mail (OWNER_EMAIL/SMTP_FROM) ganha a marca
  // is_owner gravada — assim, se ele trocar o e-mail no Admin, não
  // perde o /admin. Cobre conta criada depois da subida do servidor.
  if (user && Number(user.is_owner) !== 1 && isSiteOwner(user)) {
    try { await db.prepare('UPDATE accounts SET is_owner=1 WHERE id=?').run(user.id); user.is_owner = 1; } catch {}
  }
  return user;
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

    // Sem conta, a primeira tela é a de entrada (logo + Entrar/Criar
    // conta) — vitrine, evento, compra, pedidos e painel só logado.
    // Ping (keep-alive) e webhook do Mercado Pago ficam de fora, acima.
    if (!user && !['/entrar', '/criar-conta', '/esqueci-senha', '/redefinir-senha'].includes(url.pathname)) {
      const dest = url.pathname === '/' ? safeNext(url.searchParams.get('next')) : destFor(url.pathname);
      if (req.method === 'GET') return send(entryPage(dest));
      return redirect('/?next=' + encodeURIComponent(dest));
    }

    if (url.pathname === '/') {
      const dest = safeNext(url.searchParams.get('next'));
      if (dest !== '/') return redirect(dest);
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
        <label>Teu nome<input name="buyer_name" required value="${esc(user?.name || '')}"></label>
        <label>Teu e-mail (o ingresso vai pra ele)<input name="buyer_email" type="email" required value="${esc(user?.email || '')}"></label>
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

    const pedirReembolsoMatch = url.pathname.match(/^\/pedido\/([\w-]+)\/pedir-reembolso$/);
    if (pedirReembolsoMatch && req.method === 'POST') {
      const order = await db.prepare('SELECT * FROM orders WHERE code=?').get(pedirReembolsoMatch[1]);
      if (!order) return send(layout('Não achei', '<p>Pedido não encontrado.</p>', user), 404);
      const form = await parseBody(req);
      const r = await requestRefund(order, user, form.reason, { codeProvided: pedirReembolsoMatch[1], baseUrl });
      if (!r.ok) return send(layout('Pedir reembolso', `<h1>Não deu pra reembolsar</h1><p class="err">${esc(r.error)}</p>
        <p><a href="/pedido/${esc(order.code)}">Voltar pro pedido e tentar de novo</a></p>`, user));
      return send(layout('Pedir reembolso', `<h1>Reembolso feito! 💸</h1>
        <p>Pronto: os <b>${money(r.order.total)}</b> do pedido <b>${esc(r.order.code)}</b> já foram devolvidos automaticamente, sem precisar de aprovação.</p>
        <p>${r.order.payment_method === 'cartao' ? 'O valor volta pra <b>fatura do cartão</b> usado na compra (o prazo de aparecer depende do banco).' : 'O valor volta pra <b>conta de onde o Pix saiu</b>, geralmente em segundos.'}
        Os ingressos foram cancelados — o QR Code não entra mais.
        ${r.email === 'enviado' ? 'Te mandamos o comprovante por e-mail.' : 'O comprovante por e-mail vai ser reenviado sozinho.'}</p>
        <p><a href="/pedido/${esc(r.order.code)}">Voltar pro pedido</a></p>`, user));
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
      let body = `<h1>${order.status === 'confirmado' ? 'Ingresso garantido! 🎉' : order.status === 'reembolsado' ? 'Pedido reembolsado 💸' : 'Pedido aguardando pagamento'}</h1>
        <p>${esc(ev.title)} · ${esc(ev.date)} ${esc(ev.time)} · ${esc(ev.city)}</p>
        <p class="muted">Pedido ${esc(order.code)} · ${money(order.total)}</p>`;
      if (order.status === 'reembolsado') {
        body += `<div class="card"><p>Esse pedido foi cancelado e ${Number(order.total) > 0 ? 'o valor foi devolvido pela mesma forma de pagamento (Pix volta pra conta de onde saiu; cartão volta pra fatura)' : 'os ingressos foram cancelados'}.</p>
        <p class="err">O QR Code e o código de entrada não valem mais.</p></div>`;
      } else if (order.status === 'confirmado') {
        for (const t of tickets) body += `<div class="card"><b>${esc(t.ticket_type_name)}</b><br><img src="${await QRCode.toDataURL(t.code)}" width="220"><br>Código: <b>${esc(t.code)}</b>${t.used ? '<br><span class="err">Já usado</span>' : ''}</div>`;
        body += '<p>Mostra o QR Code na entrada. Também enviamos pro teu e-mail.</p>';
        body += refundRequestBlock(order, tickets.filter(t => t.used).length);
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
        const orders = await db.prepare(`SELECT o.*, e.title,
          (SELECT COUNT(*) FROM tickets t WHERE t.order_id=o.id AND t.used=1) AS usados
          FROM orders o JOIN events e ON e.id=o.event_id WHERE o.buyer_email=? ORDER BY o.id DESC`).all(email);
        body += orders.map(o => `<div class="card"><b>${esc(o.title)}</b><br>Pedido <a href="/pedido/${esc(o.code)}">${esc(o.code)}</a> · ${money(o.total)} · ${esc(o.status)}${refundRequestBlock(o, Number(o.usados) || 0)}</div>`).join('') || '<p>Nenhum ingresso nesse e-mail.</p>';
      }
      return send(layout('Meus ingressos', body, user));
    }

    if (url.pathname === '/criar-conta') {
      if (user && req.method === 'GET') return redirect(safeNext(url.searchParams.get('next')));
      if (req.method === 'POST') {
        const f = await parseBody(req);
        const dest = safeNext(f.next || url.searchParams.get('next'));
        if (!f.name || !f.email || (f.password || '').length < 6) return send(authPage('criar-conta', dest, 'Nome, e-mail e senha de pelo menos 6 caracteres.'));
        if (await db.prepare('SELECT id FROM accounts WHERE email=?').get(f.email)) return send(authPage('criar-conta', dest, 'Já tem conta com esse e-mail. Tenta entrar.'));
        const a = await db.prepare('INSERT INTO accounts (name,email,pass_hash) VALUES (?,?,?)').run(f.name, f.email, hashPass(f.password));
        const token = crypto.randomBytes(24).toString('hex');
        await db.prepare('INSERT INTO sessions VALUES (?,?)').run(token, a.lastInsertRowid);
        res.writeHead(302, { Location: dest, 'Set-Cookie': `sess=${token}; HttpOnly; Path=/; Max-Age=2592000` }); return res.end();
      }
      return send(authPage('criar-conta', url.searchParams.get('next')));
    }

    if (url.pathname === '/entrar') {
      if (user && req.method === 'GET') return redirect(safeNext(url.searchParams.get('next')));
      if (req.method === 'POST') {
        const f = await parseBody(req);
        const dest = safeNext(f.next || url.searchParams.get('next'));
        const a = await db.prepare('SELECT * FROM accounts WHERE email=?').get(f.email || '');
        if (!a || !checkPass(f.password || '', a.pass_hash)) return send(authPage('entrar', dest, 'E-mail ou senha errados. Confere e tenta de novo.'));
        const token = crypto.randomBytes(24).toString('hex');
        await db.prepare('INSERT INTO sessions VALUES (?,?)').run(token, a.id);
        res.writeHead(302, { Location: dest, 'Set-Cookie': `sess=${token}; HttpOnly; Path=/; Max-Age=2592000` }); return res.end();
      }
      return send(authPage('entrar', url.searchParams.get('next')));
    }

    if (url.pathname === '/esqueci-senha') {
      if (user && req.method === 'GET') return redirect(safeNext(url.searchParams.get('next')));
      if (req.method === 'POST') {
        const f = await parseBody(req);
        const dest = safeNext(f.next || url.searchParams.get('next'));
        if (!f.email || !String(f.email).includes('@')) return send(forgotPage(dest, 'Digita o e-mail da tua conta.'));
        // Resposta sempre igual, exista a conta ou não (não vaza cadastro).
        await requestPasswordReset(f.email);
        return send(resetPage(dest, String(f.email).trim()));
      }
      return send(forgotPage(url.searchParams.get('next')));
    }

    if (url.pathname === '/redefinir-senha') {
      if (user && req.method === 'GET') return redirect(safeNext(url.searchParams.get('next')));
      if (req.method === 'POST') {
        const f = await parseBody(req);
        const dest = safeNext(f.next || url.searchParams.get('next'));
        if (f.password !== f.password2) return send(resetPage(dest, f.email, 'As duas senhas não são iguais. Digita de novo.'));
        const r = await resetPassword(f.email, f.code, f.password);
        if (!r.ok) return send(resetPage(dest, f.email, r.error));
        res.writeHead(302, { Location: dest, 'Set-Cookie': `sess=${r.token}; HttpOnly; Path=/; Max-Age=2592000` }); return res.end();
      }
      return send(resetPage(url.searchParams.get('next'), url.searchParams.get('email') || ''));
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
      const payoutRows = await db.prepare('SELECT * FROM payouts WHERE organizer_id=?').all(user.id);
      const payoutByEvent = Object.fromEntries(payoutRows.map(r => [r.event_id, r]));
      const pixMsg = url.searchParams.get('pix') === 'ok'
        ? '<p class="ok">✅ Chave Pix salva! Teu repasse cai nela automaticamente 3 dias depois de cada evento.</p>'
        : url.searchParams.get('pix') ? `<p class="err">${esc(url.searchParams.get('pix'))}</p>` : '';
      const hasPix = Boolean(user.pix_key && user.pix_key_type);
      const repasseLine = e => {
        const po = payoutByEvent[e.id];
        const amount = Math.round((Number(e.gross || 0) - Number(e.fees || 0)) * 100) / 100;
        const due = payoutDueAt(e);
        if (po?.status === 'pago') return `<p>💰 <b>Repasse: ${money(po.amount)} em ${fmtDayMonth(Date.parse(String(po.paid_at).replace(' ', 'T') + '-03:00') || due || Date.now())}</b> via Pix ✅</p>`;
        if (po?.status === 'processando') return `<p>💸 Repasse de <b>${money(po.amount)}</b> enviado, confirmando no banco…</p>`;
        if (!hasPix && amount > 0) return `<p class="err">⚠️ Repasse de <b>${money(amount)}</b> ${due && due <= Date.now() ? 'aguardando' : 'previsto pra ' + (due ? fmtDayMonth(due) : '')} — <b>cadastra tua chave Pix aqui em cima pra receber</b>.</p>`;
        if (po && ['falhou', 'aguardando-ativacao'].includes(po.status)) return `<p>💸 Repasse de <b>${money(po.amount)}</b> tentando de novo automaticamente (a cada 1h). Se demorar, chama o suporte do VemProEvento.</p>`;
        return `<p>💰 Repasse: <b>${money(amount)}</b> previsto pra <b>${due ? fmtDayMonth(due) : '3 dias após o evento'}</b> (90% via Pix, automático)</p>`;
      };
      return send(layout('Organizar', `<h1>Oi, ${esc(user.name)}! 👋</h1>
        <p><a class="btn" href="/organizar/novo">+ Criar meu evento</a> <a class="btn" href="/organizar/checkin">Check-in na portaria</a></p>
        <p class="muted">Taxa VemProEvento: 10% só quando vende. <b>Repasse automático:</b> 3 dias depois do evento, 90% das vendas cai via Pix na tua chave — sem tu precisar pedir.</p>
        ${pixMsg}
        <form method="post" action="/organizar/chave-pix" class="card">
          <h3 style="margin-top:0">💸 Tua chave Pix pra receber o repasse</h3>
          ${hasPix ? `<p>Chave cadastrada: <b>${esc(PIX_KEY_TYPES[user.pix_key_type] || user.pix_key_type)} · ${esc(maskPixKey(user.pix_key_type, user.pix_key))}</b></p>`
                   : '<p class="err">⚠️ Sem chave Pix cadastrada, teu repasse fica esperando. Cadastra aqui:</p>'}
          <label>Tipo da chave<select name="pix_key_type">
            ${Object.entries(PIX_KEY_TYPES).map(([v, label]) => `<option value="${v}"${user.pix_key_type === v ? ' selected' : ''}>${label}</option>`).join('')}
          </select></label>
          <label>Chave Pix<input name="pix_key" placeholder="CPF, CNPJ, e-mail, telefone com DDD ou chave aleatória" value="${esc(user.pix_key || '')}" required></label>
          <button>${hasPix ? 'Trocar chave Pix' : 'Salvar chave Pix'}</button>
          <p class="muted">Confere bem a chave: o repasse vai pra conta dela. Dá pra trocar quando quiser — vale pros próximos repasses.</p>
        </form>
        ${events.map(e => `<div class="card">${coverHtml(e)}<h3>${esc(e.title)}</h3>
          <p>${esc(e.date)} ${esc(e.time)} · ${esc(e.city)}</p>
          <p>Ingressos vendidos: <b>${e.sold}</b> · Bruto: <b>${money(e.gross)}</b> · Taxa: ${money(e.fees)} · Teu repasse: <b>${money(e.gross - e.fees)}</b></p>
          ${repasseLine(e)}
          <p><a href="/evento/${e.id}">Ver página pública</a> · <a href="/organizar/editar/${e.id}">Editar</a> · <a href="/organizar/pedidos/${e.id}">Pedidos e reembolsos</a></p>
          <form method="post" action="/organizar/excluir/${e.id}" onsubmit="return confirm('Excluir o evento ${esc(e.title)}? Não tem volta.')"><button class="btn-danger">Excluir evento</button></form></div>`).join('') || '<p>Nenhum evento ainda.</p>'}`, user));
    }

    if (url.pathname === '/organizar/chave-pix' && req.method === 'POST') {
      if (!user) return redirect('/entrar');
      const f = await parseBody(req);
      const norm = normalizePixKey(f.pix_key_type, f.pix_key);
      if (!norm.ok) return redirect('/organizar?pix=' + encodeURIComponent(norm.error));
      await db.prepare('UPDATE accounts SET pix_key=?,pix_key_type=? WHERE id=?').run(norm.key, norm.type, user.id);
      // Chave nova: libera aviso futuro de "sem chave" e tenta repassar
      // na hora o que já venceu (sem esperar a varredura de 1h).
      await db.prepare("UPDATE payouts SET warn_email_sent=0 WHERE organizer_id=? AND status='sem-chave'").run(user.id);
      processPayouts().catch(e => console.error('repasse automático:', e.message));
      return redirect('/organizar?pix=ok');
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
      await db.transaction(tx => deleteEventCascade(tx, ev.id));
      return redirect('/organizar');
    }

    const ordersMatch = url.pathname.match(/^\/organizar\/pedidos\/(\d+)$/);
    if (ordersMatch) {
      if (!user) return redirect('/entrar');
      const ev = await db.prepare('SELECT * FROM events WHERE id=? AND owner_id=?').get(ordersMatch[1], user.id);
      if (!ev) return send(layout('Não achei', '<p>Evento não encontrado ou não é teu.</p>', user), 404);
      const orders = await db.prepare(`SELECT o.*,
        (SELECT COUNT(*) FROM tickets t WHERE t.order_id=o.id) AS qtd,
        (SELECT COUNT(*) FROM tickets t WHERE t.order_id=o.id AND t.used=1) AS usados
        FROM orders o WHERE o.event_id=?
        ORDER BY o.id DESC`).all(ev.id);
      const statusLabel = { confirmado: '✅ Confirmado', pendente: '⏳ Aguardando pagamento', reembolsado: '💸 Reembolsado' };
      const methodLabel = o => !(Number(o.total) > 0) ? 'Grátis' : o.payment_method === 'cartao' ? 'Cartão' : 'Pix';
      return send(layout('Pedidos', `<h1>Pedidos — ${esc(ev.title)}</h1>
        <p><a href="/organizar">← Voltar pro painel</a></p>
        <p class="muted">Reembolsar devolve o valor total pra quem comprou (Pix volta pra conta de quem pagou; cartão volta pra fatura), cancela os ingressos na hora e avisa o comprador por e-mail. Pedido reembolsado sai das contas de vendas/taxa/repasse. Não dá pra reembolsar ingresso já usado no check-in. Se o <b>comprador</b> pedir reembolso, ele acontece <b>automaticamente na hora</b>, sem a tua aprovação — tu só recebe o aviso por e-mail.</p>
        ${orders.map(o => `<div class="card">
          <b>${esc(o.buyer_name)}</b> · ${esc(o.buyer_email)}<br>
          Pedido ${esc(o.code)} · ${o.qtd} ingresso(s) · ${money(o.total)} (${methodLabel(o)}) · ${statusLabel[o.status] || esc(o.status)}
          ${o.status === 'reembolsado' && o.refunded_at ? `<br><span class="muted">Reembolsado em ${esc(o.refunded_at)}</span>` : ''}
          ${o.usados > 0 ? `<br><span class="muted">${o.usados} ingresso(s) já usado(s) no check-in</span>` : ''}
          ${o.status === 'reembolsado' && o.refund_requested_at ? `<br><span class="muted">💸 Reembolsado automaticamente a pedido do comprador em ${esc(o.refund_requested_at)}${o.refund_request_reason ? ` · Motivo: <i>“${esc(o.refund_request_reason)}”</i>` : ''}</span>` : ''}
          ${o.status === 'confirmado' && !(o.usados > 0) ? `
          <form method="post" action="/organizar/reembolsar/${o.id}" style="margin-top:10px"
            onsubmit="return confirm('Reembolsar ${money(o.total)} pra ${esc(o.buyer_name)} e cancelar os ingressos do pedido ${esc(o.code)}? O valor volta pela mesma forma de pagamento e não tem volta.')">
            <button class="btn-danger">Reembolsar</button></form>` : ''}
        </div>`).join('') || '<p>Nenhum pedido ainda nesse evento.</p>'}`, user));
    }

    const refundMatch = url.pathname.match(/^\/organizar\/reembolsar\/(\d+)$/);
    if (refundMatch && req.method === 'POST') {
      if (!user) return redirect('/entrar');
      const order = await db.prepare('SELECT * FROM orders WHERE id=?').get(refundMatch[1]);
      if (!order) return send(layout('Não achei', '<p>Pedido não encontrado.</p>', user), 404);
      const r = await refundOrder(order, user);
      if (!r.ok) return send(layout('Reembolso', `<h1>Não reembolsou</h1><p class="err">${esc(r.error)}</p>
        <p><a href="/organizar/pedidos/${order.event_id}">Voltar pros pedidos</a></p>`, user));
      return send(layout('Reembolso', `<h1>Reembolso feito! 💸</h1>
        <p>Pedido <b>${esc(r.order.code)}</b> de ${esc(r.order.buyer_name)}: <b>${money(r.order.total)}</b> devolvido pela mesma forma de pagamento.</p>
        <p>Os ingressos foram cancelados (o QR Code não entra mais) e o pedido saiu das contas do painel.
        ${r.email === 'enviado' ? 'O comprador foi avisado por e-mail.' : 'O aviso por e-mail vai ser reenviado sozinho.'}</p>
        <p><a href="/organizar/pedidos/${r.order.event_id}">Voltar pros pedidos</a> · <a href="/organizar">Painel</a></p>`, user));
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
        else if (t.status === 'reembolsado') msg = '<p class="err">Ingresso reembolsado — entrada não liberada.</p>';
        else if (t.status !== 'confirmado') msg = '<p class="err">Pagamento não confirmado — ingresso não liberado.</p>';
        else if (t.used) msg = `<p class="err">Já usado! (${esc(t.used_at || '')})</p>`;
        else { await db.prepare("UPDATE tickets SET used=1, used_at=? WHERE id=?").run(new Date().toISOString().slice(0, 19).replace('T', ' '), t.id);
               msg = `<p class="ok">✅ Pode entrar, ${esc(t.buyer_name)}! ${esc(t.ticket_type_name)} — ${esc(t.title)}</p>`; }
      }
      return send(layout('Check-in', `<h1>Check-in na portaria</h1>${msg}
        <form method="post" class="card"><label>Código do ingresso (escaneia o QR com a câmera ou digita)
        <input name="code" placeholder="ING-XXXX-XXXX" required autofocus></label><button>Validar entrada</button></form>`, user));
    }

    // ---- Área do dono: vê tudo e sabe quem tem que pagar ----
    const adminMarkMatch = url.pathname.match(/^\/admin\/repasse-pago\/(\d+)$/);
    if (adminMarkMatch && req.method === 'POST') {
      if (!isSiteOwner(user)) return send(layout('Não achei', '<p>Página não encontrada.</p>', user), 404);
      await parseBody(req);
      const r = await markPayoutPaidManually(adminMarkMatch[1], { baseUrl });
      if (!r.ok) return redirect('/admin?erro=' + encodeURIComponent(r.error));
      return redirect('/admin?pago=' + (r.alreadyPaid ? 'ja' : 'ok'));
    }

    // Excluir qualquer evento (só o dono do site) — inclusive órfão de
    // teste sem organizador, que o painel Organizar não alcança. Mesma
    // trava da exclusão do organizador: pedido confirmado bloqueia.
    const adminDelMatch = url.pathname.match(/^\/admin\/excluir-evento\/(\d+)$/);
    if (adminDelMatch && req.method === 'POST') {
      if (!isSiteOwner(user)) return send(layout('Não achei', '<p>Página não encontrada.</p>', user), 404);
      await parseBody(req);
      const ev = await db.prepare('SELECT * FROM events WHERE id=?').get(adminDelMatch[1]);
      if (!ev) return redirect('/admin?erro=' + encodeURIComponent('Evento não encontrado (talvez já foi excluído).'));
      const sold = Number((await db.prepare("SELECT COUNT(*) c FROM orders WHERE event_id=? AND status='confirmado'").get(ev.id)).c);
      if (sold > 0) return redirect('/admin?erro=' + encodeURIComponent(
        `Não excluiu "${ev.title}": já tem ${sold} pedido(s) confirmado(s) — não dá pra excluir pra não sumir com ingresso de comprador.`));
      await db.transaction(tx => deleteEventCascade(tx, ev.id));
      return redirect('/admin?excluido=' + encodeURIComponent(ev.title));
    }

    // Trocar o e-mail de uma conta (só o dono) — ex.: dono esqueceu a
    // senha e o e-mail antigo não presta; troca pro e-mail bom e
    // recupera a senha por ele. Nada é trocado sozinho na subida.
    if (url.pathname === '/admin/trocar-email' && req.method === 'POST') {
      if (!isSiteOwner(user)) return send(layout('Não achei', '<p>Página não encontrada.</p>', user), 404);
      const f = await parseBody(req);
      const r = await changeAccountEmail(f.email_atual, f.email_novo,
        { keepSessionToken: cookies(req).sess || '' });
      if (!r.ok) return redirect('/admin?erro=' + encodeURIComponent(r.error));
      return redirect('/admin?email_trocado=' + encodeURIComponent(`${r.oldEmail} → ${r.newEmail}`));
    }

    if (url.pathname === '/admin' && req.method === 'GET') {
      if (!isSiteOwner(user)) return send(layout('Não achei', '<p>Página não encontrada.</p>', user), 404);
      const events = await db.prepare(`SELECT e.id, e.title, e.date, e.time, e.city, e.owner_id,
          a.name AS organizer_name, a.email AS organizer_email,
          a.pix_key AS organizer_pix_key, a.pix_key_type AS organizer_pix_key_type,
          COALESCE(tk.sold, 0) AS sold, COALESCE(o.gross, 0) AS gross, COALESCE(o.fees, 0) AS fees,
          p.status AS payout_status, p.amount AS payout_amount, p.paid_at AS payout_paid_at, p.error AS payout_error
        FROM events e
        LEFT JOIN accounts a ON a.id=e.owner_id
        LEFT JOIN (SELECT o2.event_id, COUNT(*) AS sold FROM tickets t JOIN orders o2 ON o2.id=t.order_id WHERE o2.status='confirmado' GROUP BY o2.event_id) tk ON tk.event_id=e.id
        LEFT JOIN (SELECT event_id, SUM(total) AS gross, SUM(fee) AS fees FROM orders WHERE status='confirmado' GROUP BY event_id) o ON o.event_id=e.id
        LEFT JOIN payouts p ON p.event_id=e.id
        ORDER BY e.date DESC, e.id DESC`).all();
      const recentOrders = await db.prepare(`SELECT o.code, o.buyer_name, o.buyer_email, o.total, o.fee,
          o.status, o.payment_method, o.created_at, e.title AS event_title,
          (SELECT COUNT(*) FROM tickets t WHERE t.order_id=o.id) AS qtd
        FROM orders o JOIN events e ON e.id=o.event_id
        ORDER BY o.id DESC LIMIT 50`).all();
      const round2 = v => Math.round(Number(v || 0) * 100) / 100;
      for (const e of events) {
        e.gross = round2(e.gross); e.fees = round2(e.fees);
        e.amount = round2(e.gross - e.fees);
        e.due = payoutDueAt(e);
      }
      const totalSold = round2(events.reduce((s, e) => s + e.gross, 0));
      const totalFees = round2(events.reduce((s, e) => s + e.fees, 0));
      const toPay = events.filter(e => e.owner_id && e.amount > 0 && e.payout_status !== 'pago')
        .sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity));
      const totalToPay = round2(toPay.reduce((s, e) => s + e.amount, 0));
      const totalPaid = round2(events.filter(e => e.payout_status === 'pago')
        .reduce((s, e) => s + Number(e.payout_amount || 0), 0));
      const payoutLabel = e => {
        if (e.payout_status === 'pago') return `✅ Repassado ${money(e.payout_amount)}${e.payout_paid_at ? ' em ' + esc(String(e.payout_paid_at).slice(0, 10).split('-').reverse().join('/')) : ''}`;
        if (!e.owner_id) return '— (sem organizador)';
        if (e.amount <= 0) return '— (sem venda confirmada)';
        if (e.payout_status === 'processando') return '💸 Enviado ao Mercado Pago, confirmando…';
        if (e.payout_status === 'sem-chave') return '⚠️ Aguardando chave Pix do organizador';
        if (e.payout_status === 'aguardando-ativacao') return '⏳ Aguardando ativação do Payouts (dá pra pagar na mão)';
        if (e.payout_status === 'falhou') return '⚠️ Repasse automático falhou (dá pra pagar na mão)';
        return e.due && e.due <= Date.now() ? '🔴 Vencido — pagar' : '🗓️ Previsto';
      };
      const orderLabel = { confirmado: '✅ Confirmado', pendente: '⏳ Aguardando pagamento', reembolsado: '💸 Reembolsado' };
      const msg = url.searchParams.get('pago') === 'ok'
        ? '<p class="ok">✅ Repasse marcado como pago! Registrado com a data de hoje e o organizador foi avisado por e-mail.</p>'
        : url.searchParams.get('pago') === 'ja'
        ? '<p class="ok">Esse repasse já estava marcado como pago — nada foi duplicado.</p>'
        : url.searchParams.get('excluido') ? `<p class="ok">🗑️ Evento "${esc(url.searchParams.get('excluido'))}" excluído.</p>`
        : url.searchParams.get('email_trocado') ? `<p class="ok">✉️ E-mail trocado: ${esc(url.searchParams.get('email_trocado'))}. Agora a pessoa entra e recupera a senha pelo e-mail novo.</p>`
        : url.searchParams.get('erro') ? `<p class="err">${esc(url.searchParams.get('erro'))}</p>` : '';
      return send(layout('Admin', `<h1>👑 Área do dono</h1>
        <p class="muted">Tudo do VemProEvento num lugar só: vendas, tua taxa e quem tu tem que pagar.</p>
        ${msg}
        <div class="card"><h3 style="margin-top:0">💰 Resumo</h3>
          <p>Total vendido: <b>${money(totalSold)}</b> · Tua taxa (10%): <b>${money(totalFees)}</b></p>
          <p>A repassar pros organizadores: <b>${money(totalToPay)}</b> · Já repassado: <b>${money(totalPaid)}</b></p>
        </div>
        <div class="card"><h3 style="margin-top:0">✉️ Trocar e-mail de uma conta</h3>
          <p class="muted">Pra quem esqueceu a senha e o e-mail antigo não presta mais: troca pro e-mail bom e a pessoa recupera a senha por ele em <b>Entrar → Esqueci minha senha</b>. As sessões antigas da conta caem.</p>
          <form method="post" action="/admin/trocar-email"
            onsubmit="return confirm('Trocar o e-mail dessa conta? O login e a recuperação de senha passam a ser pelo e-mail novo.')">
            <label>E-mail atual da conta<input name="email_atual" type="email" required placeholder="email-antigo@exemplo.com"></label>
            <label>E-mail novo<input name="email_novo" type="email" required placeholder="email-novo@exemplo.com"></label>
            <button>Trocar e-mail</button></form>
        </div>
        <h2>💸 Quem pagar (${toPay.length})</h2>
        <p class="muted">Repasse vence <b>3 dias depois do evento</b>. Enquanto o repasse automático não estiver ativado no Mercado Pago, faz o Pix na mão pra chave do organizador e toca em <b>Marcar como pago</b> — fica registrado e ele recebe o e-mail de aviso.</p>
        ${toPay.map(e => `<div class="card">
          <b>${esc(e.organizer_name || '')}</b> · ${esc(e.organizer_email || '')}<br>
          Evento: <b>${esc(e.title)}</b> (${esc(e.date)} ${esc(e.time)})<br>
          Pagar: <b>${money(e.amount)}</b> · Dia: <b>${e.due ? fmtDateBR(e.due) : '3 dias após o evento'}</b>${e.due && e.due <= Date.now() ? ' <span class="err">(vencido)</span>' : ''}<br>
          Situação: ${payoutLabel(e)}<br>
          ${e.organizer_pix_key
            ? `Chave Pix: <b>${esc(PIX_KEY_TYPES[e.organizer_pix_key_type] || e.organizer_pix_key_type || '')} · ${esc(e.organizer_pix_key)}</b>`
            : '<span class="err">⚠️ Organizador ainda não cadastrou a chave Pix — pede pra ele cadastrar no painel Organizar.</span>'}
          ${e.payout_status === 'processando'
            ? '<p class="muted">Já enviado ao Mercado Pago — não marca na mão pra não pagar 2x.</p>'
            : `<form method="post" action="/admin/repasse-pago/${e.id}" style="margin-top:10px"
              onsubmit="return confirm('Marcar o repasse de ${money(e.amount)} pra ${esc(e.organizer_name || '')} (${esc(e.title)}) como PAGO? Faz isso só depois de mandar o Pix. Fica registrado com a data de hoje e o organizador recebe o e-mail de aviso.')">
              <button>Marcar como pago</button></form>`}
        </div>`).join('') || '<p class="ok">Ninguém pra pagar agora. 🎉</p>'}
        <h2>🎟️ Todos os eventos (${events.length})</h2>
        ${events.map(e => `<div class="card">
          <b>${esc(e.title)}</b> · ${esc(e.date)} ${esc(e.time)} · ${esc(e.city)}<br>
          Organizador: ${e.owner_id ? `<b>${esc(e.organizer_name || '')}</b> (${esc(e.organizer_email || '')})` : '<span class="muted">sem organizador (teste)</span>'}<br>
          Ingressos vendidos: <b>${e.sold}</b> · Vendido: <b>${money(e.gross)}</b> · Tua taxa: <b>${money(e.fees)}</b> · Repasse (90%): <b>${money(e.amount)}</b><br>
          Repasse: ${payoutLabel(e)}${e.due && e.payout_status !== 'pago' && e.amount > 0 && e.owner_id ? ` · dia ${fmtDateBR(e.due)}` : ''}
          <br><a href="/evento/${e.id}">Ver página do evento</a>
          <form method="post" action="/admin/excluir-evento/${e.id}" style="margin-top:10px"
            onsubmit="return confirm('Excluir o evento ${esc(e.title)}? Não tem volta. Se tiver pedido confirmado, o site bloqueia.')"><button class="btn-danger">Excluir evento</button></form>
        </div>`).join('') || '<p>Nenhum evento ainda.</p>'}
        <h2>🧾 Pedidos recentes</h2>
        ${recentOrders.map(o => `<div class="card">
          <b>${esc(o.buyer_name)}</b> · ${esc(o.buyer_email)}<br>
          ${esc(o.event_title)} · Pedido ${esc(o.code)} · ${o.qtd} ingresso(s) · <b>${money(o.total)}</b>${Number(o.total) > 0 ? ` (${o.payment_method === 'cartao' ? 'Cartão' : 'Pix'})` : ' (Grátis)'} · ${orderLabel[o.status] || esc(o.status)}
          <br><span class="muted">${esc(o.created_at || '')}</span>
        </div>`).join('') || '<p>Nenhum pedido ainda.</p>'}`, user));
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
  // E-mail de quem já pagou e não recebeu: tenta ao subir e a cada 10 min.
  resendPendingEmails().catch(e => console.error('reenvio de e-mail:', e.message));
  setInterval(() => resendPendingEmails().catch(e => console.error('reenvio de e-mail:', e.message)),
    Number(process.env.EMAIL_RESEND_INTERVAL_MS) || 10 * 60 * 1000).unref();
  // Repasse automático (90% via Pix, 3 dias após o evento): varre ao
  // subir e a cada 1h. Sem MP_PAYOUT_PRIVATE_KEY/ativação do Payouts,
  // marca aguardando e avisa o dono — não tenta enviar sem assinatura.
  processPayouts().catch(e => console.error('repasse automático:', e.message));
  setInterval(() => processPayouts().catch(e => console.error('repasse automático:', e.message)),
    Number(process.env.PAYOUT_INTERVAL_MS) || 60 * 60 * 1000).unref();
})();
}
module.exports = { buildPreferencePayload, buildPixPaymentPayload, MP_MIN_PAID, server, db, initDb, smtpPortsToTry, isSmtpConnectionError, sendMailWithFallback, sendTicketEmail, resendPendingEmails, buildTicketEmail, buildRefundEmail, sendRefundEmail, refundOrder, buildRefundNoticeEmail, sendRefundNoticeEmail, requestRefund, isBuyerOwner, refundRequestBlock, safeNext, destFor, entryPage, buildPasswordResetEmail, requestPasswordReset, resetPassword, forgotPage, resetPage, processPayouts, buildPayoutPayload, normalizePixKey, maskPixKey, payoutDueAt, signPayoutBody, buildPayoutPaidEmail, ownerEmail, isSiteOwner, markPayoutPaidManually, deleteEventCascade, cleanupOrphanTestEvents, validEmail, changeAccountEmail };
