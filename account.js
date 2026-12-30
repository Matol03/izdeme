/* ============================================================
   IzdeMe — sign-in, profile, saved vacancies, history, admin (browser side).
   Loaded after the main script in index.html and uses its globals:
   RESUME, CURRENT, renderProfile(), runMatch(), score10().
   index.html tells it what happened through two events:
     izdeme:resume  a résumé was parsed      izdeme:search  results are on screen
   If accounts are off (no database), nothing is shown and the app stays guest-only.
   ============================================================ */
(function () {
"use strict";
const mount = document.getElementById("accountMount");
if (!mount) return;

let me = null, saved = [], searches = [], profile = {}, canReset = false, on = false;
let pending = null, resetToken = "", adminQuery = "", adminRows = [];

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const date = s => s ? new Date(s).toLocaleDateString("ru-RU") : "не входил";
const ROLE = { seeker: "Соискатель", admin: "Администратор" };

async function api(action, body) {
  let r, j;
  try {
    r = await fetch("/api/account/" + action, body === undefined ? {} :
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    j = await r.json();
  } catch { throw new Error("Нет связи с сервером. Попробуйте ещё раз."); }
  if (r.status === 401 && me) { me = null; saved = []; searches = []; renderButton(); markCards(); }
  if (!r.ok) throw new Error(j.error || "Что-то пошло не так. Попробуйте ещё раз.");
  return j;
}

/* ---------- look ---------- */
document.head.insertAdjacentHTML("beforeend", `<style>
  .acc-btns{display:flex;gap:8px;align-items:center}
  .acc-btn{padding:10px 16px;border:1px solid var(--stroke-strong);border-radius:11px;background:rgba(255,255,255,.04);color:var(--txt);font-family:inherit;font-weight:600;font-size:13.5px;line-height:1.2;cursor:pointer;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .acc-dlg .acc-btn{max-width:none;flex-shrink:0}
  .acc-btn:hover{border-color:rgba(124,92,255,.55)}
  .acc-btn.main{background:linear-gradient(100deg,var(--brand),var(--brand-2));border-color:transparent;color:#fff}
  .acc-btn.danger{color:var(--red)}
  .acc-btn:disabled{opacity:.6;cursor:wait}
  .acc-dlg{margin:auto;width:min(560px,calc(100vw - 24px));max-height:calc(100dvh - 24px);overflow:auto;border:1px solid var(--stroke-strong);border-radius:20px;background:var(--panel-solid);color:var(--txt);padding:26px}
  .acc-dlg::backdrop{background:rgba(3,3,8,.72)}
  .acc-dlg h2{font-size:21px;font-family:inherit;font-weight:700}
  .acc-dlg h3{font-size:15px;font-family:inherit;font-weight:700;margin:26px 0 4px}
  .acc-top{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:16px}
  .acc-x{width:36px;height:36px;border:none;border-radius:9px;background:transparent;color:var(--muted);font-size:24px;line-height:1;cursor:pointer}
  .acc-x:hover{color:var(--txt)}
  .acc-dlg form{display:flex;flex-direction:column;gap:14px}
  .acc-dlg label{font-size:13px;color:var(--muted);display:flex;flex-direction:column;gap:6px}
  .acc-dlg input:not([type=checkbox]),.acc-dlg select{padding:12px 13px;border:1px solid var(--stroke-strong);border-radius:10px;background:#0b0b15;color:var(--txt);font:inherit;font-size:16px;width:100%}
  .acc-dlg :focus-visible,.acc-btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  .acc-dlg label.acc-check{flex-direction:row;align-items:flex-start;gap:10px;line-height:1.5}
  .acc-check input{margin-top:3px;width:16px;height:16px;flex-shrink:0;accent-color:var(--brand)}
  .acc-dlg a,.acc-link{color:var(--accent);background:none;border:none;font:inherit;font-size:13.5px;cursor:pointer;text-decoration:underline;padding:0}
  .acc-note{font-size:13px;color:var(--muted);line-height:1.55}
  .acc-note ul{padding-left:18px;margin:6px 0}
  .acc-msg{font-size:13.5px;color:var(--red);line-height:1.45}
  .acc-msg.ok{color:var(--green)} .acc-msg:empty{display:none}
  .acc-row{display:flex;flex-wrap:wrap;gap:10px 18px;align-items:center}
  .acc-tabs{display:flex;flex-wrap:wrap;gap:4px;border-bottom:1px solid var(--stroke);margin-bottom:18px}
  .acc-tab{padding:10px 12px;border:none;border-bottom:2px solid transparent;background:none;color:var(--muted);font:inherit;font-size:14px;cursor:pointer}
  .acc-tab[aria-selected=true]{color:var(--txt);border-color:var(--brand)}
  .acc-item{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:13px 0;border-bottom:1px solid var(--stroke)}
  .acc-item>div:first-child{min-width:0;overflow-wrap:anywhere}
  .acc-item b{font-size:14.5px;font-weight:600}
  .acc-item small{display:block;color:var(--muted);font-size:12.5px;margin-top:3px;line-height:1.45}
  .acc-side{display:flex;gap:8px;align-items:center;flex-shrink:0}
  .acc-dlg .acc-side select{width:auto;font-size:13px;padding:8px}
  .acc-save.on{color:var(--accent);border-color:rgba(124,92,255,.6)}
  @media(max-width:560px){.acc-dlg{padding:20px 16px}.acc-user{flex-direction:column;align-items:stretch}.acc-btn{padding:10px 12px}}
  @media(max-width:360px){#accountMount .acc-btns{gap:6px}#accountMount .acc-btn{padding:10px 9px;font-size:13px}}
</style>`);

const dlg = document.createElement("dialog");
dlg.className = "acc-dlg";
document.body.appendChild(dlg);
dlg.addEventListener("click", e => { if (e.target === dlg) dlg.close(); });
dlg.addEventListener("close", () => { pending = null; });

function show(title, html) {
  dlg.innerHTML = `<div class="acc-top"><h2>${title}</h2><button class="acc-x" data-do="close" aria-label="Закрыть">×</button></div>${html}`;
  if (!dlg.open) dlg.showModal();
}
const msg = (text, ok) => { const m = dlg.querySelector(".acc-msg"); if (m) { m.textContent = text; m.classList.toggle("ok", !!ok); } };
const MSG = '<div class="acc-msg" role="alert"></div>';
const field = (label, name, attrs = "") => `<label>${label}<input name="${name}" ${attrs}></label>`;
const EMAIL = field("Почта", "email", 'type="email" autocomplete="email" required maxlength="255"');
const newPass = (label, name) => field(label, name, 'type="password" autocomplete="new-password" required minlength="8" maxlength="200"');

/* ---------- signed-out screens ---------- */
function login() {
  show("Вход", `<form data-form="login">${EMAIL}
    ${field("Пароль", "password", 'type="password" autocomplete="current-password" required maxlength="200"')}${MSG}
    <button class="acc-btn main">Войти</button>
    <div class="acc-row"><button type="button" class="acc-link" data-do="signup">Создать аккаунт</button>
    ${canReset ? '<button type="button" class="acc-link" data-do="forgot">Забыли пароль?</button>' : ""}</div></form>`);
}
function signup() {
  // The consent text below is what CONSENT_VERSION in api/_account.js refers to.
  show("Регистрация", `<form data-form="register">
    ${pending ? '<p class="acc-note">Создайте аккаунт, и вакансия сохранится в нём.</p>' : ""}
    ${field("Имя", "name", 'autocomplete="name" maxlength="100"')}${EMAIL}${newPass("Пароль, не короче 8 символов", "password")}
    <label class="acc-check"><input type="checkbox" name="consent" required><span>Я согласен(на) на сбор и обработку моих персональных данных, в том числе на их передачу за пределы Казахстана, на условиях ниже.</span></label>
    <details class="acc-note"><summary>Какие данные и зачем</summary><ul>
      <li>Мы храним имя, почту, город, желаемую должность, данные из резюме (навыки, опыт, образование), сохранённые вакансии и историю поиска. Они нужны, чтобы подбирать вакансии и не заполнять всё заново.</li>
      <li>Сам PDF-файл мы не храним.</li>
      <li>Текст резюме обрабатывает зарубежный сервис искусственного интеллекта Groq. Текст поискового запроса может обрабатывать и Google, который вправе использовать его для улучшения своих сервисов. Не указывайте в запросе личные данные.</li>
      <li>Данные хранятся, пока у вас есть аккаунт. Удалить резюме или весь аккаунт можно в любой момент в профиле.</li></ul></details>
    <label class="acc-check"><input type="checkbox" name="hh" required><span>Я принимаю <a href="https://hh.ru/account/agreement" target="_blank" rel="noopener">соглашение HeadHunter об оказании услуг по содействию в трудоустройстве</a>.</span></label>
    ${MSG}<button class="acc-btn main">Создать аккаунт</button>
    <div class="acc-row"><button type="button" class="acc-link" data-do="login">Уже есть аккаунт? Войти</button></div></form>`);
}
function forgot() {
  show("Восстановление пароля", `<form data-form="forgot"><p class="acc-note">Пришлём ссылку, по которой можно задать новый пароль.</p>${EMAIL}${MSG}
    <button class="acc-btn main">Отправить ссылку</button>
    <div class="acc-row"><button type="button" class="acc-link" data-do="login">Вернуться ко входу</button></div></form>`);
}
function reset() {
  show("Новый пароль", `<form data-form="reset">${newPass("Новый пароль, не короче 8 символов", "password")}${MSG}<button class="acc-btn main">Сохранить и войти</button></form>`);
}

/* ---------- signed-in screens ---------- */
function account(tab) {
  const tabs = [["profile", "Профиль"], ["saved", "Сохранённые"], ["history", "История"]];
  if (me.role === "admin") tabs.push(["admin", "Пользователи"]);
  const body = { profile: profileTab, saved: savedTab, history: historyTab, admin: adminTab }[tab]();
  show(esc(me.name || me.email), `<div class="acc-tabs" role="tablist">${tabs.map(([id, t]) =>
    `<button class="acc-tab" role="tab" aria-selected="${id === tab}" data-do="tab" data-tab="${id}">${t}</button>`).join("")}</div>${body}`);
  if (tab === "admin") loadAdmin();
}
function profileTab() {
  const r = profile.resume;
  return `<form data-form="profile">
      ${field("Имя", "name", `maxlength="100" autocomplete="name" value="${esc(me.name)}"`)}
      ${field("Желаемая должность", "desiredRole", `maxlength="200" value="${esc(profile.desiredRole)}"`)}
      ${field("Город", "city", `maxlength="100" value="${esc(profile.city)}"`)}
      ${MSG}<div><button class="acc-btn main">Сохранить</button></div></form>
    <h3>Резюме</h3>
    ${r ? `<div class="acc-item"><div><b>${esc(r.title || r.name || "Резюме загружено")}</b><small>Навыков: ${(r.skills || []).length}, лет опыта: ${esc(r.years || 0)}</small></div>
      <div class="acc-side"><button class="acc-btn" data-do="drop-resume">Удалить</button></div></div>`
      : '<p class="acc-note">Загрузите PDF на главном экране, и данные из него сохранятся здесь.</p>'}
    <h3>Аккаунт</h3><p class="acc-note" style="margin-bottom:12px">${esc(me.email)}</p>
    <div class="acc-row"><button class="acc-btn" data-do="logout">Выйти</button>
    <button class="acc-link" data-do="password">Сменить пароль</button><button class="acc-link" data-do="delete">Удалить аккаунт</button></div>`;
}
function savedTab() {
  if (!saved.length) return '<p class="acc-note">Пока пусто. Нажмите «Сохранить» на карточке вакансии, и она появится здесь.</p>';
  return saved.map(v => `<div class="acc-item"><div><b>${v.url ? `<a href="${esc(v.url)}" target="_blank" rel="noopener">${esc(v.name)}</a>` : esc(v.name)}</b>
    <small>${[v.company, v.area, v.score ? "совпадение " + score10(v.score) + " из 10" : ""].filter(Boolean).map(esc).join(", ")}</small></div>
    <div class="acc-side"><button class="acc-btn" data-do="unsave" data-key="${esc(v.key)}">Убрать</button></div></div>`).join("");
}
function historyTab() {
  if (!searches.length) return '<p class="acc-note">Здесь появятся ваши последние запросы.</p>';
  return searches.map((q, i) => `<div class="acc-item"><div>${esc(q)}</div>
    <div class="acc-side"><button class="acc-btn" data-do="repeat" data-i="${i}">Повторить</button></div></div>`).join("");
}
function password() {
  show("Смена пароля", `<form data-form="password">${field("Текущий пароль", "password", 'type="password" autocomplete="current-password" required')}
    ${newPass("Новый пароль, не короче 8 символов", "next")}<p class="acc-note">На других устройствах нужно будет войти заново.</p>${MSG}
    <div class="acc-row"><button class="acc-btn main">Сменить пароль</button><button type="button" class="acc-link" data-do="account">Отмена</button></div></form>`);
}
function remove() {
  show("Удаление аккаунта", `<form data-form="delete"><p class="acc-note">Мы сразу удалим профиль, резюме, сохранённые вакансии и историю. Восстановить их не получится.</p>
    ${field("Пароль для подтверждения", "password", 'type="password" autocomplete="current-password" required')}${MSG}
    <div class="acc-row"><button class="acc-btn danger">Удалить навсегда</button><button type="button" class="acc-link" data-do="account">Отмена</button></div></form>`);
}

/* ---------- admin ---------- */
function adminTab() {
  return `<form data-form="admin-search" style="flex-direction:row"><input name="q" aria-label="Поиск пользователей" placeholder="Почта или имя" value="${esc(adminQuery)}"><button class="acc-btn">Найти</button></form>
    <p class="acc-note" id="accStats" style="margin:14px 0 4px"></p>${MSG}<div id="accUsers"></div>`;
}
async function loadAdmin(more) {
  try {
    const q = adminQuery, j = await api("admin-users", { q, offset: more ? adminRows.length : 0 });
    const box = dlg.querySelector("#accUsers"); if (!box || q !== adminQuery) return;
    adminRows = more ? adminRows.concat(j.users) : j.users;
    const s = j.stats;
    dlg.querySelector("#accStats").textContent = `Всего: ${s.total}. Новых за 7 дней: ${s.new_week}. Входили за 30 дней: ${s.active_month}. С резюме: ${s.with_resume}.`;
    box.innerHTML = adminRows.map((u, i) => `<div class="acc-item acc-user"><div><b>${esc(u.email)}</b>
      <small>${u.name ? esc(u.name) + ". " : ""}Регистрация: ${date(u.created_at)}. Последний вход: ${date(u.last_login_at)}${u.blocked ? ". Заблокирован" : ""}</small></div>
      ${u.id === me.id ? '<div class="acc-note">Это вы</div>' : `<div class="acc-side"><select data-role="${i}" aria-label="Роль: ${esc(u.email)}">${Object.keys(ROLE).map(r =>
        `<option value="${r}"${r === u.role ? " selected" : ""}>${ROLE[r]}</option>`).join("")}</select>
      <button class="acc-btn" data-do="block" data-i="${i}">${u.blocked ? "Разблокировать" : "Заблокировать"}</button></div>`}</div>`).join("")
      + (j.more ? '<div style="margin-top:14px"><button class="acc-btn" data-do="more">Показать ещё</button></div>' : "")
      || '<p class="acc-note">Никого не нашли.</p>';
  } catch (e) { msg(e.message); }
}
async function updateUser(i, change) {
  const u = adminRows[i];
  try { await api("admin-update", { id: u.id, role: u.role, blocked: u.blocked, ...change }); } catch (e) { msg(e.message); }
  loadAdmin();
}

/* ---------- state ---------- */
function renderButton() {
  mount.innerHTML = !on ? "" : me ? `<button class="acc-btn" data-do="account">${esc(me.name || me.email)}</button>`
    : '<div class="acc-btns"><button class="acc-btn" data-do="login">Войти</button><button class="acc-btn main" data-do="signup">Регистрация</button></div>';
}
function apply(j) {
  me = j.user;
  if (me) {
    saved = j.saved; searches = j.searches; profile = j.profile;
    const own = RESUME && !RESUME._fromQuery;
    if (own) saveResume();                                // uploaded before signing in → keep it
    else if (profile.resume) {
      const r = profile.resume, arr = v => Array.isArray(v) ? v : [];
      RESUME = { ...r, years: Number(r.years) || 0, education: r.education || "" };
      for (const k of ["skills", "soft", "domains", "projects", "experience", "educationList", "languages", "certifications"]) RESUME[k] = arr(r[k]);
      renderProfile();
    }
    const prompt = document.getElementById("prompt");
    if (prompt && !prompt.value && profile.desiredRole) prompt.value = [profile.desiredRole, profile.city].filter(Boolean).join(", ");
  }
  renderButton(); markCards();
}
async function saveResume() {
  if (!me || !RESUME || RESUME._fromQuery) return;
  const resume = RESUME;
  try { await api("resume", { resume }); profile.resume = resume; } catch (e) { console.warn("resume not saved:", e.message); }
}

/* ---------- vacancy cards ---------- */
const same = (s, v) => s.url && v.url ? s.url === v.url : s.name === v.name && s.company === v.company;
const findSaved = v => saved.find(s => same(s, v));
function markCards() {
  if (!on) return;
  document.querySelectorAll("#grid .card").forEach((c, i) => {
    const v = CURRENT.vacancies[i], row = c.querySelector(".card-actions");
    if (!v || !row) return;
    let b = row.querySelector(".acc-save");
    if (!b) { b = document.createElement("button"); b.className = "btn-ghost acc-save"; b.addEventListener("click", () => toggleSave(v)); row.insertBefore(b, row.children[1] || null); }
    const yes = !!findSaved(v);
    b.textContent = yes ? "Сохранено" : "Сохранить"; b.classList.toggle("on", yes); b.setAttribute("aria-pressed", yes);
  });
}
async function toggleSave(v) {
  if (!me) { pending = v; signup(); return; }
  const s = findSaved(v);
  try {
    if (s) { await api("unsave", { key: s.key }); saved = saved.filter(x => x !== s); }
    else {
      const j = await api("save", { vacancy: { name: v.name, company: v.company, area: v.area, url: v.url, salary: v.salary, experience: v.experience, schedule: v.schedule, score: v._a && v._a.score } });
      saved = [j.saved, ...saved.filter(x => x.key !== j.saved.key)];
    }
    markCards();
  } catch (e) { if (!me) login(); else show("Не получилось", `<p class="acc-note">${esc(e.message)}</p>`); }
}

/* ---------- events ---------- */
const DO = {
  close: () => dlg.close(), login, signup, forgot, password, delete: remove,
  account: () => account("profile"), tab: b => account(b.dataset.tab),
  async logout() { await api("logout", {}); location.reload(); },   // reload clears the résumé from the screen
  async "drop-resume"() { await api("resume", { resume: null }); profile.resume = null; account("profile"); },
  async unsave(b) { await api("unsave", { key: b.dataset.key }); saved = saved.filter(s => s.key !== b.dataset.key); markCards(); account("saved"); },
  repeat(b) { document.getElementById("prompt").value = searches[b.dataset.i]; dlg.close(); runMatch(); },
  more: () => loadAdmin(true),
  block: b => updateUser(b.dataset.i, { blocked: !adminRows[b.dataset.i].blocked }),
};
async function onClick(e) {
  const b = e.target.closest("[data-do]"); if (!b) return;
  try { await DO[b.dataset.do](b); } catch (err) { if (me) msg(err.message); else login(); }
}
mount.addEventListener("click", onClick);
dlg.addEventListener("click", onClick);
dlg.addEventListener("change", e => { if (e.target.dataset.role) updateUser(e.target.dataset.role, { role: e.target.value }); });
dlg.addEventListener("submit", async e => {
  e.preventDefault();
  const f = e.target, kind = f.dataset.form, d = Object.fromEntries(new FormData(f)), btn = f.querySelector("button:not([type=button])");
  if (kind === "admin-search") { adminQuery = d.q.trim(); return loadAdmin(); }
  msg(""); btn.disabled = true;
  try {
    if (kind === "login" || kind === "register" || kind === "reset") {
      const j = await api(kind, { ...d, consent: !!d.consent, token: resetToken });
      const v = pending; apply(j); dlg.close();
      if (v && !findSaved(v)) toggleSave(v);
    } else if (kind === "forgot") {
      await api("forgot", d); msg("Если такой аккаунт есть, письмо со ссылкой уже в пути.", true);
    } else if (kind === "profile") {
      await api("profile", d); me.name = d.name.trim(); profile.city = d.city; profile.desiredRole = d.desiredRole;
      renderButton(); msg("Сохранено.", true);
    } else if (kind === "password") {
      await api("password", d); account("profile"); msg("Пароль изменён.", true);
    } else if (kind === "delete") {
      await api("delete", d); location.reload();
    }
  } catch (err) { msg(err.message); }
  btn.disabled = false;
});
document.addEventListener("izdeme:resume", saveResume);
document.addEventListener("izdeme:search", () => {
  markCards();
  const q = CURRENT.query; if (!me || !q) return;
  searches = [q, ...searches.filter(x => x !== q)].slice(0, 10);
  api("search", { query: q }).catch(() => {});
});

function openFromHash() {                                 // links: /app#login, /app#signup, reset e-mail
  const h = location.hash, m = h.match(/^#reset=([\w-]+)$/);
  if (!on || !(m || h === "#login" || h === "#signup")) return;
  history.replaceState(null, "", location.pathname + location.search);
  if (m) { resetToken = m[1]; reset(); } else if (!me) (h === "#login" ? login : signup)();
}
window.addEventListener("hashchange", openFromHash);
api("me").then(j => { on = !!j.enabled; canReset = !!j.resetEnabled; if (on) { apply(j); openFromHash(); } }).catch(() => {});
})();
