/* ============================================================
   IzdeMe — accounts, roles and saved user data.
   Unlike the hh/LLM code, this file is NOT mirrored: server.js (local) and
   api/account/[action].js (Vercel) both call handle() from here.

   • Storage is plain PostgreSQL through DATABASE_URL, so the database can be
     moved between hosts by changing one variable.
   • With no DATABASE_URL, accounts are switched off and the app works as a
     guest-only product.
   ============================================================ */
"use strict";
const crypto = require("crypto");
const { promisify } = require("util");
const scrypt = promisify(crypto.scrypt);

const ROLES = ["seeker", "admin"];           // add "employer" here when B2B starts
const CONSENT_VERSION = "2026-12-30.2";        // bump whenever the consent text in account.js changes
const COOKIE = "izdeme_session";
const SESSION_DAYS = 30;
const RESET_MINUTES = 60;
const MAX_SAVED = 200;
const MAX_SEARCHES = 50;

const enabled = () => !!process.env.DATABASE_URL;
const resetEnabled = () => !!(process.env.RESEND_API_KEY && process.env.MAIL_FROM && process.env.APP_URL);

/* ---------- database ---------- */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email           text NOT NULL UNIQUE,
    password_hash   text NOT NULL,
    name            text NOT NULL DEFAULT '',
    role            text NOT NULL DEFAULT 'seeker',
    blocked         boolean NOT NULL DEFAULT false,
    consent_version text NOT NULL,
    consent_at      timestamptz NOT NULL DEFAULT now(),
    created_at      timestamptz NOT NULL DEFAULT now(),
    last_login_at   timestamptz
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash text PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
  CREATE TABLE IF NOT EXISTS profiles (
    user_id      uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    city         text NOT NULL DEFAULT '',
    desired_role text NOT NULL DEFAULT '',
    resume       jsonb,
    updated_at   timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS saved_vacancies (
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    vacancy_key text NOT NULL,
    data        jsonb NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, vacancy_key)
  );
  CREATE TABLE IF NOT EXISTS searches (
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    query      text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, query)
  );
  CREATE TABLE IF NOT EXISTS password_resets (
    token_hash text PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
  );
  CREATE TABLE IF NOT EXISTS attempts (
    key text NOT NULL,
    at  timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS attempts_key ON attempts(key, at);
`;
let _pool, _ready;
function pool() {
  if (!_pool) {
    const { Pool } = require("pg");          // loaded lazily: not needed while accounts are off
    _pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 8000 });
    _pool.on("error", e => console.error("db pool:", e.message));
  }
  return _pool;
}
async function tx(fn) {
  const c = await pool().connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally { c.release(); }
}
function ready() {
  // create tables once per process; the lock stops parallel cold starts from racing
  if (!_ready) _ready = tx(async c => {
    await c.query("SELECT pg_advisory_xact_lock(715001)");
    await c.query(SCHEMA);
  }).catch(e => { _ready = null; throw e; });
  return _ready;
}
async function db(sql, args) { await ready(); return (await pool().query(sql, args)).rows; }
async function close() { if (_pool) await _pool.end(); _pool = _ready = null; }

/* ---------- helpers ---------- */
class Fail extends Error { constructor(status, message) { super(message); this.status = status; } }
const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const str = (v, max) => (typeof v === "string" ? v : "").trim().slice(0, max);
const isObj = v => !!v && typeof v === "object" && !Array.isArray(v);

const SCRYPT = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password.normalize("NFKC"), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}
async function checkPassword(password, stored) {
  const [, N, r, p, salt, key] = stored.split("$");
  const want = Buffer.from(key, "base64");
  const got = await scrypt(password.normalize("NFKC"), Buffer.from(salt, "base64"), want.length, { N: +N, r: +r, p: +p, maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(got, want);
}
let _dummy;                                  // makes "no such email" as slow as "wrong password"
const dummyHash = () => (_dummy = _dummy || hashPassword(crypto.randomUUID()));

function readEmail(v) {
  const email = str(v, 255).toLowerCase();
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email)) throw new Fail(400, "Проверьте адрес почты.");
  return email;
}
function readPassword(v) {
  if (typeof v !== "string" || v.length < 8) throw new Fail(400, "Пароль должен быть не короче 8 символов.");
  if (v.length > 200) throw new Fail(400, "Пароль слишком длинный.");
  return v;
}

// Counts an attempt and refuses when the key was used too often.
async function limit(key, max, minutes) {
  const [{ n }] = await db(
    `WITH ins AS (INSERT INTO attempts(key) VALUES ($1))
     SELECT count(*)::int AS n FROM attempts WHERE key = $1 AND at > now() - make_interval(mins => $2)`, [key, minutes]);
  if (n >= max) throw new Fail(429, "Слишком много попыток. Попробуйте позже.");
}

/* ---------- sessions ---------- */
function cookie(value, maxAge, secure) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}
function tokenFrom(headers) {
  const m = String(headers.cookie || "").match(new RegExp("(?:^|;\\s*)" + COOKIE + "=([\\w-]+)"));
  return m ? m[1] : "";
}
async function startSession(ctx, userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  await db("DELETE FROM sessions WHERE expires_at < now()");
  await db("DELETE FROM attempts WHERE at < now() - interval '1 day'");
  await db("INSERT INTO sessions(token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))", [sha(token), userId, SESSION_DAYS]);
  await db("UPDATE users SET last_login_at = now() WHERE id = $1", [userId]);
  ctx.setCookie = cookie(token, SESSION_DAYS * 86400, ctx.secure);
}
async function currentUser(ctx) {
  const token = tokenFrom(ctx.headers);
  if (!token) return null;
  const [u] = await db(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND NOT u.blocked`, [sha(token)]);
  return u || null;
}
const publicUser = u => ({ id: u.id, email: u.email, name: u.name, role: u.role });

async function userData(u) {
  const [profile] = await db("SELECT city, desired_role, resume FROM profiles WHERE user_id = $1", [u.id]);
  const saved = await db("SELECT vacancy_key AS key, data FROM saved_vacancies WHERE user_id = $1 ORDER BY created_at DESC", [u.id]);
  const searches = await db("SELECT query, created_at FROM searches WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10", [u.id]);
  return {
    user: publicUser(u),
    profile: { city: profile?.city || "", desiredRole: profile?.desired_role || "", resume: profile?.resume || null },
    saved: saved.map(s => ({ key: s.key, ...s.data })),
    searches: searches.map(s => s.query),
  };
}

/* ---------- vacancies ---------- */
function cleanVacancy(v) {
  if (!isObj(v) || !str(v.name, 300)) throw new Fail(400, "Не удалось сохранить вакансию.");
  const url = str(v.url, 500);
  const out = {
    name: str(v.name, 300), company: str(v.company, 300), area: str(v.area, 100),
    url: /^https:\/\//i.test(url) ? url : "",
    experience: str(v.experience, 100), schedule: str(v.schedule, 100),
    salary: Array.isArray(v.salary) ? [Number(v.salary[0]) || null, Number(v.salary[1]) || null, str(v.salary[2], 5), str(v.salary[3], 20)] : null,
    score: Math.max(0, Math.min(100, Math.round(Number(v.score) || 0))),
  };
  // both sites use /vacancy/<id>, so the id alone does not identify a vacancy
  const [, host, id] = out.url.match(/^https:\/\/([^/]+)\/(?:[a-z]{2}\/)?vacancy\/(\d+)/i) || [];
  const site = /(^|\.)astanahub\.com$/i.test(host || "") ? "ah:" : "hh:";
  return { key: id ? site + id : "x:" + sha(out.name + "|" + out.company).slice(0, 24), data: out };
}

/* ---------- mail (password reset only) ---------- */
async function sendReset(email, token) {
  const link = `${process.env.APP_URL.replace(/\/+$/, "")}#reset=${token}`;   // fragment: never reaches logs or analytics
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.RESEND_API_KEY },
    body: JSON.stringify({ from: process.env.MAIL_FROM, to: [email], subject: "Новый пароль для IzdeMe",
      text: `Чтобы задать новый пароль, откройте ссылку:\n${link}\n\nСсылка действует ${RESET_MINUTES} минут. Если вы не запрашивали новый пароль, просто удалите это письмо.` }),
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) console.error("reset mail failed:", r.status);
}

/* ---------- actions ---------- */
const PUBLIC = {
  async register(ctx, b) {
    const email = readEmail(b.email), password = readPassword(b.password);
    if (b.consent !== true) throw new Fail(400, "Нужно согласие на обработку персональных данных.");
    await limit("register:" + ctx.ip, 10, 60);
    const [u] = await db(
      `INSERT INTO users(email, password_hash, name, consent_version) VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO NOTHING RETURNING *`, [email, await hashPassword(password), str(b.name, 100), CONSENT_VERSION]);
    if (!u) throw new Fail(409, "Аккаунт с такой почтой уже есть. Попробуйте войти.");
    await startSession(ctx, u.id);
    return userData(u);
  },
  async login(ctx, b) {
    const email = readEmail(b.email), password = typeof b.password === "string" ? b.password.slice(0, 200) : "";
    await limit("login:" + ctx.ip, 50, 15);
    await limit("login:" + sha(email) + ":" + ctx.ip, 10, 15);
    const [u] = await db("SELECT * FROM users WHERE email = $1", [email]);
    const ok = await checkPassword(password, u ? u.password_hash : await dummyHash());
    if (!u || !ok) throw new Fail(401, "Неверная почта или пароль.");
    if (u.blocked) throw new Fail(403, "Этот аккаунт заблокирован.");
    await startSession(ctx, u.id);
    return userData(u);
  },
  async logout(ctx) {
    await db("DELETE FROM sessions WHERE token_hash = $1", [sha(tokenFrom(ctx.headers))]);
    ctx.setCookie = cookie("", 0, ctx.secure);
    return { user: null };
  },
  async forgot(ctx, b) {
    if (!resetEnabled()) throw new Fail(503, "Восстановление пароля пока не подключено.");
    const email = readEmail(b.email);
    await limit("forgot:" + ctx.ip, 10, 60);
    await limit("forgot:" + sha(email), 3, 60);
    const [u] = await db("SELECT id FROM users WHERE email = $1 AND NOT blocked", [email]);
    if (u) {
      const token = crypto.randomBytes(32).toString("base64url");
      await db("DELETE FROM password_resets WHERE user_id = $1 OR expires_at < now()", [u.id]);
      await db("INSERT INTO password_resets(token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))", [sha(token), u.id, RESET_MINUTES]);
      await sendReset(email, token).catch(e => console.error("reset mail failed:", e.message));
    }
    return { ok: true };                     // same answer whether or not the account exists
  },
  async reset(ctx, b) {
    const password = readPassword(b.password);
    await limit("reset:" + ctx.ip, 10, 60);
    const hash = await hashPassword(password);
    const u = await tx(async c => {
      const { rows: [r] } = await c.query("DELETE FROM password_resets WHERE token_hash = $1 AND expires_at > now() RETURNING user_id", [sha(b.token)]);
      if (!r) throw new Fail(400, "Ссылка устарела. Запросите новую.");
      await c.query("DELETE FROM sessions WHERE user_id = $1", [r.user_id]);
      return (await c.query("UPDATE users SET password_hash = $2 WHERE id = $1 RETURNING *", [r.user_id, hash])).rows[0];
    });
    if (u.blocked) throw new Fail(403, "Этот аккаунт заблокирован.");
    await startSession(ctx, u.id);
    return userData(u);
  },
};

const SIGNED_IN = {
  async profile(ctx, b, u) {
    await db("UPDATE users SET name = $2 WHERE id = $1", [u.id, str(b.name, 100)]);
    await db(
      `INSERT INTO profiles(user_id, city, desired_role) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET city = $2, desired_role = $3, updated_at = now()`, [u.id, str(b.city, 100), str(b.desiredRole, 200)]);
    return { ok: true };
  },
  async resume(ctx, b, u) {                  // parsed profile only; null removes it
    if (b.resume !== null && !isObj(b.resume)) throw new Fail(400, "Не удалось сохранить резюме.");
    const json = b.resume === null ? null : JSON.stringify(b.resume);
    if (json && json.length > 60000) throw new Fail(413, "Резюме слишком большое.");
    await db(
      `INSERT INTO profiles(user_id, resume) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET resume = $2, updated_at = now()`, [u.id, json]);
    return { ok: true };
  },
  async save(ctx, b, u) {
    const { key, data } = cleanVacancy(b.vacancy);
    const [{ n }] = await db("SELECT count(*)::int AS n FROM saved_vacancies WHERE user_id = $1", [u.id]);
    if (n >= MAX_SAVED) throw new Fail(400, `Можно сохранить не больше ${MAX_SAVED} вакансий.`);
    await db("INSERT INTO saved_vacancies(user_id, vacancy_key, data) VALUES ($1, $2, $3) ON CONFLICT (user_id, vacancy_key) DO UPDATE SET data = $3", [u.id, key, JSON.stringify(data)]);
    return { saved: { key, ...data } };
  },
  async unsave(ctx, b, u) {
    await db("DELETE FROM saved_vacancies WHERE user_id = $1 AND vacancy_key = $2", [u.id, str(b.key, 100)]);
    return { ok: true };
  },
  async search(ctx, b, u) {
    const query = str(b.query, 500);
    if (!query) throw new Fail(400, "Пустой запрос.");
    await db("INSERT INTO searches(user_id, query) VALUES ($1, $2) ON CONFLICT (user_id, query) DO UPDATE SET created_at = now()", [u.id, query]);
    await db(`DELETE FROM searches WHERE user_id = $1 AND query NOT IN
      (SELECT query FROM searches WHERE user_id = $1 ORDER BY created_at DESC LIMIT ${MAX_SEARCHES})`, [u.id]);
    return { ok: true };
  },
  async password(ctx, b, u) {
    const next = readPassword(b.next);
    await confirmPassword(ctx, b.password, u);
    await db("UPDATE users SET password_hash = $2 WHERE id = $1", [u.id, await hashPassword(next)]);
    await db("DELETE FROM sessions WHERE user_id = $1", [u.id]);   // sign out everywhere else
    await startSession(ctx, u.id);
    return { ok: true };
  },
  async delete(ctx, b, u) {
    await confirmPassword(ctx, b.password, u);
    await db("DELETE FROM users WHERE id = $1", [u.id]);           // everything else cascades
    ctx.setCookie = cookie("", 0, ctx.secure);
    return { user: null };
  },
};
async function confirmPassword(ctx, password, u) {
  await limit("confirm:" + u.id, 10, 15);
  if (typeof password !== "string" || !(await checkPassword(password.slice(0, 200), u.password_hash))) throw new Fail(403, "Неверный текущий пароль.");
}

// Admins see account records and counts, never résumés, saved vacancies or searches.
const ADMIN = {
  async "admin-users"(ctx, b) {
    const q = str(b.q, 100).toLowerCase(), offset = Math.max(0, Math.min(1e6, parseInt(b.offset, 10) || 0));
    const [stats] = await db(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE created_at > now() - interval '7 days')::int AS new_week,
              count(*) FILTER (WHERE last_login_at > now() - interval '30 days')::int AS active_month,
              (SELECT count(*)::int FROM profiles WHERE resume IS NOT NULL) AS with_resume FROM users`);
    const users = await db(
      `SELECT id, email, name, role, blocked, created_at, last_login_at FROM users
       WHERE $1 = '' OR strpos(email, $1) > 0 OR strpos(lower(name), $1) > 0
       ORDER BY created_at DESC, id LIMIT 51 OFFSET $2`, [q, offset]);
    return { stats, users: users.slice(0, 50), more: users.length > 50 };
  },
  async "admin-update"(ctx, b, u) {
    const id = str(b.id, 40);
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Fail(400, "Пользователь не найден.");
    if (id === u.id) throw new Fail(400, "Свою роль и доступ изменить нельзя.");
    if (!ROLES.includes(b.role) || typeof b.blocked !== "boolean") throw new Fail(400, "Неизвестная роль.");
    const [t] = await db("UPDATE users SET role = $2, blocked = $3 WHERE id = $1 RETURNING id", [id, b.role, b.blocked]);
    if (!t) throw new Fail(404, "Пользователь не найден.");
    if (b.blocked) await db("DELETE FROM sessions WHERE user_id = $1", [id]);
    return { ok: true };
  },
};

/* ---------- entry point ----------
   handle({action, method, headers, body, ip}) → {status, body, setCookie?} */
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
async function handle({ action, method, headers, body, ip }) {
  const host = headers["x-forwarded-host"] || headers.host || "";
  const ctx = { headers, ip: sha(ip || "").slice(0, 24), secure: headers["x-forwarded-proto"] === "https" };
  try {
    if (action === "me" && method === "GET") {
      if (!enabled()) return { status: 200, body: { enabled: false, user: null } };
      const u = await currentUser(ctx);
      return { status: 200, body: { enabled: true, resetEnabled: resetEnabled(), ...(u ? await userData(u) : { user: null }) } };
    }
    if (!enabled()) throw new Fail(503, "Аккаунты пока не подключены.");
    if (method !== "POST") throw new Fail(405, "Метод не поддерживается.");
    // Other sites cannot send JSON with our cookie: both checks must pass.
    if (!/^application\/json/i.test(headers["content-type"] || "")) throw new Fail(415, "Ожидается JSON.");
    let origin = ""; try { origin = new URL(headers.origin).host; } catch { /* missing or "null" */ }
    if (!origin || origin !== host) throw new Fail(403, "Запрос с другого сайта отклонён.");

    const b = isObj(body) ? body : {};
    let out;
    if (own(PUBLIC, action)) out = await PUBLIC[action](ctx, b);
    else if (own(SIGNED_IN, action) || own(ADMIN, action)) {
      const u = await currentUser(ctx);
      if (!u) throw new Fail(401, "Войдите в аккаунт.");
      if (own(ADMIN, action) && u.role !== "admin") throw new Fail(403, "Недостаточно прав.");
      out = await (SIGNED_IN[action] || ADMIN[action])(ctx, b, u);
    } else throw new Fail(404, "Не найдено.");
    return { status: 200, body: out, setCookie: ctx.setCookie };
  } catch (e) {
    if (e instanceof Fail) return { status: e.status, body: { error: e.message } };
    console.error("account", action, e.message);
    // "me" must never break the page: treat a database outage as "accounts off"
    if (action === "me") return { status: 200, body: { enabled: false, user: null } };
    return { status: 503, body: { error: "Сервис аккаунтов временно недоступен. Поиск работает как обычно." } };
  }
}

module.exports = { handle, db, close, ROLES };
