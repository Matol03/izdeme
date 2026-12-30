// Needs an empty scratch database: TEST_DATABASE_URL=postgres://... npm test
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
if (!process.env.TEST_DATABASE_URL) { test("accounts", { skip: "TEST_DATABASE_URL is not set" }, () => {}); return; }
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { RESEND_API_KEY: "k", MAIL_FROM: "a@b.c", APP_URL: "https://x.test/app" });
const A = require("../api/_account");

let mail = "";
global.fetch = async (u, o) => { mail = JSON.parse(o.body).text; return { ok: true }; };

function client(ip) {
  let jar = "";
  return async (action, body, { origin = "https://x.test", type = "application/json", method } = {}) => {
    const r = await A.handle({ action, method: method || (body === undefined ? "GET" : "POST"), body, ip,
      headers: { host: "x.test", origin, "content-type": type, cookie: jar, "x-forwarded-proto": "https" } });
    if (r.setCookie) { assert.match(r.setCookie, /HttpOnly; SameSite=Lax; .*Secure/); jar = r.setCookie.split(";")[0]; }
    return r;
  };
}
const reg = (email, extra) => ({ email, password: "correct horse", name: "Аида", consent: true, ...extra });

test.before(async () => { await A.db("TRUNCATE users, attempts CASCADE"); });
test.after(() => A.close());

test("register, restore data, log out, log in", async () => {
  const c = client("1");
  assert.equal((await c("register", reg("a@test.kz", { consent: false }))).status, 400);
  assert.equal((await c("register", reg("a@test.kz", { password: "short" }))).status, 400);
  const r = await c("register", reg(" A@Test.kz "));
  assert.equal(r.status, 200); assert.equal(r.body.user.role, "seeker"); assert.equal(r.body.user.password_hash, undefined);
  assert.equal((await client("1")("register", reg("a@test.kz"))).status, 409);
  await c("resume", { resume: { skills: ["sql"], years: 2 } });
  await c("profile", { name: "Аида", city: "Алматы", desiredRole: "Аналитик" });
  await c("search", { query: "python" }); await c("search", { query: "sql" }); await c("search", { query: "python" });
  const s = await c("save", { vacancy: { name: "Аналитик", company: "X", url: "https://hh.kz/vacancy/42?from=1", score: 91 } });
  assert.equal(s.body.saved.key, "hh:42");
  assert.equal((await c("save", { vacancy: { name: "Evil", url: "javascript:alert(1)" } })).body.saved.url, "");
  const m = (await c("me")).body;
  assert.deepEqual(m.profile, { city: "Алматы", desiredRole: "Аналитик", resume: { skills: ["sql"], years: 2 } });
  assert.deepEqual(m.searches, ["python", "sql"]); assert.equal(m.saved.length, 2);
  await c("logout", {});
  assert.equal((await c("me")).body.user, null);
  assert.equal((await c("login", { email: "a@test.kz", password: "wrong pass" })).status, 401);
  assert.equal((await c("login", { email: "a@test.kz", password: "correct horse" })).status, 200);
});

test("requests from other sites are refused", async () => {
  const c = client("2"); await c("register", reg("csrf@test.kz"));
  assert.equal((await c("delete", { password: "correct horse" }, { origin: "https://evil.test" })).status, 403);
  assert.equal((await c("delete", { password: "correct horse" }, { origin: "" })).status, 403);
  assert.equal((await c("logout", {}, { type: "text/plain" })).status, 415);
  assert.equal((await c("constructor", {})).status, 404);
});

test("users only reach their own data; delete removes everything", async () => {
  const a = client("3"), b = client("3");
  await a("register", reg("own1@test.kz")); await b("register", reg("own2@test.kz"));
  const { key } = (await a("save", { vacancy: { name: "V", company: "C" } })).body.saved;
  await b("unsave", { key });
  assert.equal((await a("me")).body.saved.length, 1); assert.equal((await b("me")).body.saved.length, 0);
  assert.equal((await a("delete", { password: "nope nope" })).status, 403);
  assert.equal((await a("delete", { password: "correct horse" })).status, 200);
  assert.equal((await A.db("SELECT * FROM users WHERE email = 'own1@test.kz'")).length, 0);
  assert.equal((await A.db("SELECT * FROM saved_vacancies WHERE vacancy_key = $1", [key])).length, 0);
});

test("only admins manage users; blocking ends sessions", async () => {
  const admin = client("4"), user = client("4");
  await admin("register", reg("boss@test.kz")); const u = (await user("register", reg("u@test.kz"))).body.user;
  assert.equal((await user("admin-users", {})).status, 403);
  assert.equal((await user("admin-update", { id: u.id, role: "admin", blocked: false })).status, 403);
  assert.equal((await client("4")("admin-users", {})).status, 401);
  await A.db("UPDATE users SET role = 'admin' WHERE email = 'boss@test.kz'");
  const list = (await admin("admin-users", { q: "u@test" })).body;
  assert.equal(list.users.length, 1); assert.equal(list.users[0].password_hash, undefined);
  const boss = (await admin("me")).body.user;
  assert.equal((await admin("admin-update", { id: boss.id, role: "seeker", blocked: false })).status, 400);
  assert.equal((await admin("admin-update", { id: u.id, role: "root", blocked: false })).status, 400);
  assert.equal((await admin("admin-update", { id: u.id, role: "seeker", blocked: true })).status, 200);
  assert.equal((await user("me")).body.user, null);
  assert.equal((await user("login", { email: "u@test.kz", password: "correct horse" })).status, 403);
});

test("password reset works once and signs out other devices", async () => {
  const old = client("5"); await old("register", reg("r@test.kz"));
  mail = ""; assert.equal((await client("5")("forgot", { email: "nobody@test.kz" })).status, 200); assert.equal(mail, "");
  await client("5")("forgot", { email: "r@test.kz" });
  const token = mail.match(/https:\/\/x\.test\/app#reset=([\w-]+)/)[1];
  assert.equal((await client("5")("reset", { token, password: "brand new pass" })).status, 200);
  assert.equal((await old("me")).body.user, null);
  assert.equal((await client("5")("reset", { token, password: "again again" })).status, 400);
});

test("changing the password keeps this device and signs out the rest", async () => {
  const a = client("6"), b = client("6");
  await a("register", reg("p@test.kz")); await b("login", { email: "p@test.kz", password: "correct horse" });
  assert.equal((await a("password", { password: "correct horse", next: "another pass" })).status, 200);
  assert.ok((await a("me")).body.user); assert.equal((await b("me")).body.user, null);
});

test("password guessing is limited", async () => {
  const c = client("7"); let last;
  for (let i = 0; i < 11; i++) last = await c("login", { email: "guess@test.kz", password: "bad password" });
  assert.equal(last.status, 429);
});
