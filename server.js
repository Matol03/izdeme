/* ============================================================
   IzdeMe — Backend API (Node.js, zero dependencies)
   Maps to the MVP spec architecture:
     Frontend  ──▶  Backend API  ──▶  Job Fetcher (hh.kz)
   Responsibilities:
     • Serve the static frontend
     • Proxy live vacancy search to the HeadHunter (hh.kz) API
       with a proper registered User-Agent (required by hh.ru)
     • Normalize vacancies to the spec shape
       (name, company, description, requirements, link)
   ------------------------------------------------------------
   Run:  node server.js   (Node 18+ for built-in fetch)
   ============================================================ */
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const Account = require("./api/_account");   // shared with production, not mirrored

/* ---------- minimal .env loader (no dotenv dependency) ---------- */
function loadEnv() {
  const f = path.join(__dirname, ".env");
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadEnv();

const PORT = Number(process.env.PORT || 4173);
const ROOT = __dirname;
// hh.ru REQUIRES a descriptive User-Agent: "AppName/version (contact-email)".
// Register a real app at https://dev.hh.ru/admin to get whitelisted in production.
const HH_USER_AGENT = process.env.HH_USER_AGENT || "IzdeMe-JobAgent/1.0 (murat.askarov@nu.edu.kz)";
const HH_AREA = process.env.HH_AREA || "40";    // 40 = Kazakhstan (hh.kz)
const HH_HOST = process.env.HH_HOST || "hh.kz";
// hh.kz city → area id (verified from api.hh.ru/areas/40)
const KZ_AREAS = {
  kazakhstan:40, almaty:160, "alma-ata":160, astana:159, "nur-sultan":159, nursultan:159,
  shymkent:205, chimkent:205, karaganda:177, karagandy:177, aktobe:154, atyrau:153,
  pavlodar:181, kostanay:172, kostanai:172, kyzylorda:174, taraz:187, semey:185, semipalatinsk:185,
  aktau:152, kokshetau:176, taldykorgan:188, temirtau:190, "ust-kamenogorsk":194, oskemen:194, petropavlovsk:180,
};
const cityToArea = c => KZ_AREAS[String(c || "").toLowerCase().trim()] || HH_AREA;
const HH_CLIENT_ID = process.env.HH_CLIENT_ID || "";
const HH_CLIENT_SECRET = process.env.HH_CLIENT_SECRET || "";
// App access token: static HH_ACCESS_TOKEN wins; else obtained via client_credentials
// and cached (the token endpoint is DDoS-guarded, so hit it rarely).
let _hhTok = process.env.HH_ACCESS_TOKEN || "";
let _hhTokExp = _hhTok ? Infinity : 0;
async function hhToken(force) {
  const now = Date.now();
  if (!force && _hhTok && now < _hhTokExp) return _hhTok;
  if (!HH_CLIENT_ID || !HH_CLIENT_SECRET) return _hhTok;
  try {
    const r = await fetch("https://api.hh.ru/token", {
      method: "POST",
      headers: { "User-Agent": HH_USER_AGENT, "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=client_credentials&client_id=${encodeURIComponent(HH_CLIENT_ID)}&client_secret=${encodeURIComponent(HH_CLIENT_SECRET)}`,
    });
    if (!r.ok) return _hhTok;
    const j = await r.json();
    if (j.access_token) { _hhTok = j.access_token; _hhTokExp = now + ((j.expires_in || 1209600) * 1000) - 60000; }
    return _hhTok;
  } catch { return _hhTok; }
}

// LLM providers — all OpenAI-compatible. Frontend can switch between any with a key.
// Both Groq and Gemini have free tiers (no credit card).
const PROVIDERS = {
  groq: {
    label: "Groq",
    baseUrl: (process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, ""),
    apiKey: process.env.GROQ_API_KEY || process.env.LLM_API_KEY || "",
    model: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
    backupModel: "openai/gpt-oss-20b",             // Groq counts limits per model, so this one has its own
  },
  gemini: {
    label: "Gemini",
    baseUrl: (process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/+$/, ""),
    apiKey: process.env.GEMINI_API_KEY || "",
    model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    noPersonalData: process.env.GEMINI_PAID !== "1",   // set GEMINI_PAID=1 only once billing is on
  },
};
// Optionally LOCK to one provider: forces every call to it and hides the UI switch.
const LOCK = (PROVIDERS[process.env.LLM_LOCK] && PROVIDERS[process.env.LLM_LOCK].apiKey) ? process.env.LLM_LOCK : "";
const DEFAULT_PROVIDER = LOCK || ((PROVIDERS[process.env.LLM_PROVIDER] && PROVIDERS[process.env.LLM_PROVIDER].apiKey) ? process.env.LLM_PROVIDER
  : PROVIDERS.groq.apiKey ? "groq" : PROVIDERS.gemini.apiKey ? "gemini" : "groq");
function resolve(id) { return LOCK || ((PROVIDERS[id] && PROVIDERS[id].apiKey) ? id : DEFAULT_PROVIDER); }
function providerOf(id) {
  const p = PROVIDERS[resolve(id)];
  return { id: resolve(id), label: p.label, model: p.model, enabled: !!p.apiKey };
}
function providerStatus() {
  return {
    default: DEFAULT_PROVIDER,
    locked: LOCK || null,
    providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, label: p.label, model: p.model, enabled: !!p.apiKey })),
  };
}

const MIME = { ".html":"text/html; charset=utf-8", ".js":"text/javascript", ".css":"text/css",
  ".svg":"image/svg+xml", ".json":"application/json", ".ico":"image/x-icon", ".png":"image/png",
  ".txt":"text/plain; charset=utf-8", ".xml":"application/xml" };

/* Pages and public files. Vercel runs this server and ships only files it sees
   opened by literal name, so keep each path.join directly inside fs.readFile. */
const PAGES = {
  "/": { ext: ".html", read: cb => fs.readFile(path.join(__dirname, "landing.html"), cb) },
  "/app": { ext: ".html", read: cb => fs.readFile(path.join(__dirname, "index.html"), cb) },
  "/favicon.svg": { ext: ".svg", read: cb => fs.readFile(path.join(__dirname, "favicon.svg"), cb) },
  "/og.png": { ext: ".png", read: cb => fs.readFile(path.join(__dirname, "og.png"), cb) },
  "/robots.txt": { ext: ".txt", read: cb => fs.readFile(path.join(__dirname, "robots.txt"), cb) },
  "/sitemap.xml": { ext: ".xml", read: cb => fs.readFile(path.join(__dirname, "sitemap.xml"), cb) },
};

/* strip hh <highlighttext> markup */
const clean = s => (s || "").replace(/<\/?highlighttext>/g, "");
// hh moved pay to salary_range and remote/on-site to work_format; the old fields now arrive empty.
// salary = [from, to, currency, MONTH|SHIFT|HOUR|FLY_IN_FLY_OUT|SERVICE]
function hhSalary(v) {
  const s = v.salary_range || v.salary;
  return s ? [s.from, s.to, s.currency, s.mode?.id || "MONTH"] : null;
}
const hhSchedule = v => (v.work_format || []).map(f => f.name).join(", ") || v.schedule?.name || null;

/* ---------- hh.kz vacancy proxy ---------- */
async function fetchVacancies(query, opts = {}) {
  const { page = 0, perPage = 30, area, schedule, experience, employment, salary, onlyWithSalary, orderBy } = opts;
  const url = new URL("https://api.hh.ru/vacancies");
  url.searchParams.set("text", query);
  url.searchParams.set("area", area || HH_AREA);
  url.searchParams.set("host", HH_HOST);
  url.searchParams.set("order_by", orderBy || "relevance");         // relevance|salary_desc|salary_asc|publication_time
  url.searchParams.set("per_page", String(perPage));
  url.searchParams.set("page", String(page));
  if (schedule === "remote") url.searchParams.set("work_format", "REMOTE");   // hh replaced schedule=remote
  if (experience) url.searchParams.set("experience", experience);
  if (["full", "part", "project"].includes(employment)) url.searchParams.set("employment_form", employment.toUpperCase());
  if (salary) {                                                     // desired monthly salary, in tenge
    url.searchParams.set("salary", String(salary));
    url.searchParams.set("currency", "KZT");                        // without it hh reads the number as roubles
  }
  if (salary || onlyWithSalary) url.searchParams.set("label", "with_salary");

  const doFetch = async (tok) => {
    const headers = { "User-Agent": HH_USER_AGENT, "Accept": "application/json" };
    if (tok) headers["Authorization"] = "Bearer " + tok;      // authenticated → passes DDoS-Guard
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try { return await fetch(url, { headers, signal: ctrl.signal }); } finally { clearTimeout(t); }
  };

  let tok = await hhToken();
  let r = await doFetch(tok);
  if ((r.status === 401 || r.status === 403) && HH_CLIENT_ID && HH_CLIENT_SECRET) {
    tok = await hhToken(true);                                // token stale/missing → refresh once
    if (tok) r = await doFetch(tok);
  }

  if (!r.ok) {
    const err = new Error("hh responded " + r.status);
    err.status = r.status;
    err.ddosGuard = /ddos-guard/i.test(r.headers.get("server") || "");
    throw err;
  }
  const data = await r.json();
  const items = (data.items || []).map(v => ({
    id: v.id,
    name: v.name,
    company: v.employer?.name || "Компания",
    area: v.area?.name || "—",
    salary: hhSalary(v),
    requirements: clean(v.snippet?.requirement),
    responsibilities: clean(v.snippet?.responsibility),
    description: clean(`${v.snippet?.requirement || ""} ${v.snippet?.responsibility || ""}`).trim(),
    url: v.alternate_url,
    schedule: hhSchedule(v),
    experience: v.experience?.name || null,
  }));
  return { found: data.found, items };
}

/* ---------- LLM helpers (OpenAI-compatible) ---------- */
function readJson(req) {
  return new Promise((resolve, reject) => {
    let b = "";
    req.on("data", c => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on("end", () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

// One request to one model. `tries` > 1 retries network blips and 503 "high demand".
async function askModel(p, model, messages, { json, maxTokens, temperature }, tries) {
  const reqBody = { model, messages, temperature, max_tokens: maxTokens };
  if (json) reqBody.response_format = { type: "json_object" };
  // these models always reason, and that spends output tokens: keep it short and give it headroom
  if (model.startsWith("openai/gpt-oss")) Object.assign(reqBody, { reasoning_effort: "low", include_reasoning: false, max_tokens: maxTokens + 600 });
  else if (model.startsWith("gemini-2.5")) reqBody.reasoning_effort = "none";
  else if (model.startsWith("gemini-")) Object.assign(reqBody, { reasoning_effort: "minimal", max_tokens: maxTokens + 600 });
  const headers = { "Content-Type": "application/json", "Authorization": "Bearer " + p.apiKey };
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 400 * attempt));
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const r = await fetch(p.baseUrl + "/chat/completions", { method: "POST", headers, body: JSON.stringify(reqBody), signal: ctrl.signal });
      if (r.status === 503) { lastErr = new Error(`${p.label} 503 (busy)`); continue; }
      if (!r.ok) { const txt = await r.text(); const e = new Error(`${p.label} ${r.status}: ${txt.slice(0, 240)}`); e.status = r.status; throw e; }
      const data = await r.json();
      const content = data.choices?.[0]?.message?.content || "{}";
      if (json) JSON.parse(content);                               // cut-off JSON counts as a failure
      return content;
    } catch (e) { if (e.status) throw e; lastErr = e; }            // network/abort/bad JSON → retry
    finally { clearTimeout(t); }
  }
  throw lastErr;
}

// Which models may answer, best first. personal = the messages contain résumé data.
// Google's free plan forbids personal data and may use what it receives, so résumés never go there.
function modelChain(provider, personal) {
  const { groq, gemini } = PROVIDERS;
  const first = PROVIDERS[resolve(provider)];
  const chain = [[first, first.model], [groq, groq.model], [gemini, gemini.model], [groq, groq.backupModel]];
  const seen = new Set();
  return chain.filter(([p, model]) => p.apiKey && model && !(personal && p.noPersonalData) && !seen.has(model) && seen.add(model));
}

// personal defaults to true, so a new caller has to opt in to sending text to every provider
async function callLLM(messages, { json = true, maxTokens = 700, temperature = 0.3, provider, personal = true, used } = {}) {
  const chain = modelChain(provider, personal);
  if (!chain.length) { const e = new Error("No LLM API key set for this request"); e.code = "NO_KEY"; throw e; }
  let firstErr;
  for (const [i, [p, model]] of chain.entries()) {
    try {
      const content = await askModel(p, model, messages, { json, maxTokens, temperature }, chain.length > 1 ? 1 : 3);
      if (used) used.push(model);
      return content;
    } catch (e) {
      firstErr = firstErr || e;
      console.warn(`LLM ${model} failed (${e.status || e.name})${i < chain.length - 1 ? ", trying the next model" : ""}`);
    }
  }
  throw firstErr;
}

// Extract a resume PDF's text → structured JSON (spec 2.2)
async function aiParseResume(text, provider) {
  const content = await callLLM([
    { role: "system", content:
      "You are an expert resume parser. Extract ONLY information explicitly present in the resume. " +
      "Never invent, assume, or infer skills, employers, or dates that are not stated. Reply with strict JSON only." },
    { role: "user", content:
`Parse the resume below (Russian, Kazakh or English) into JSON with EXACTLY these keys:
- "name": candidate full name, or "".
- "title": current/most-recent professional title, or "".
- "skills": array of hard/technical skills, lowercase, normalized to canonical names (e.g. "javascript" not "JS", "postgresql" not "Postgres", "kubernetes" not "k8s"). Use the English name when one is standard ("машинное обучение" → "machine learning"), otherwise Russian ("бухгалтерский учёт"). Deduplicate.
- "soft": array of soft skills explicitly mentioned, lowercase. When one matches a key in this list, output that exact key: communication, leadership, teamwork, collaboration, problem-solving, agile, scrum, stakeholder, cross-functional, adaptability, mentoring, presentation, analytical, creativity, time management, ownership, critical thinking, negotiation, research, attention to detail, decision making, organization, planning, public speaking, fast learner, self-motivated, flexibility, empathy, multitasking, resourcefulness, accountability. Otherwise write it in Russian. Do not repeat anything from "skills".
- "experience": array of objects { "title": string, "company": string, "start": "YYYY" or "YYYY-MM" or "", "end": "YYYY"/"YYYY-MM"/"present"/"", "highlights": array of short bullet strings }. [] if none.
- "projects": array of short one-line project descriptions, written in Russian. [] if none.
- "education": array of objects { "degree": string, "institution": string, "year": string }. [] if none.
- "domains": array of industry/domain keywords, lowercase. When one matches a key in this list, output that exact key: fintech, ecology, climate, sustainability, banking, e-commerce, healthcare, edtech, marketing, saas, b2b, gaming, logistics, cybersecurity, telecom, insurance, retail, energy. Otherwise write it in Russian.
- "languages": array of spoken/written human languages, named in Russian (e.g. "Английский").
- "certifications": array of certification names.
- "years": integer — TOTAL years of professional experience, computed by summing the experience date ranges (treat "present" as the current year). 0 if none.
- "seniority": one of "intern","junior","middle","senior","lead", inferred from titles/years, or "" if unclear.

Rules: valid JSON only, no commentary or markdown. Copy names, titles, companies, institutions and degrees as written in the resume; write "highlights" in Russian. Use [] for empty arrays and "" for empty strings. Prefer precision over recall — if unsure whether something is a skill, omit it.

Resume text:
"""
${String(text).slice(0, 9000)}
"""` },
  ], { maxTokens: 1800, temperature: 0, provider });
  return JSON.parse(content);
}

/* ---------- checks on AI text: models break prompt rules now and then ---------- */
// Latin words and numbers, lowercase: "SQL-запросы, 1С и C++ за 2 года." → sql, 1c, c++, 2
const terms = s => (String(s ?? "").toLowerCase().replace(/1с(?![а-яё])/g, "1c").match(/[a-z0-9][a-z0-9+#.]*/g) || [])
  .map(t => t.replace(/\.+$/, "").replace(/^(\d+)\+$/, "$1"));

// The ranking model sees only the start of a vacancy, so "нет SQL" is a guess and may contradict the card.
// Keeps what stands before such a claim; an unclear phrase is dropped whole rather than turned into its opposite.
function cleanReason(reason) {
  const kept = [];
  for (const part of String(reason ?? "").split(/,?\s+(?:но|хотя)\s+|[,;.]\s+|(?<!\d)\s+[—–-]\s+/i)) {
    const no = part.match(/(?<!\p{L})(?:нет|без|не|отсутств\p{L}*|недоста\p{L}*)(?!\p{L})/iu);
    const known = /зарплат|оклад|удал[её]н|офис|гибрид|город|график|без опыта(?: работы)?$|опыт(?: работы)? не (?:нуж|треб|обяз|важ)/i.test(part) && !/[a-z]/i.test(part);
    if (no && !known) return no.index === 0 ? kept.join(", ") : "";
    if (part.trim()) kept.push(part.trim());
  }
  return String(reason ?? "");
}

const GENDERED = /(?<!\p{L})(?:готова?|уверена?|заинтересована?|мотивирована?|нацелена?|ориентирована?|способ(?:ен|на)|должн?[ае]н?|рада?|\p{L}+(?:ывал|ивал|овал)а?(?:с[ья])?|(?:работал|создал|создавал|делал|сделал|писал|написал|строил|построил|внедрил|внедрял|настроил|запустил|готовил|подготовил|собрал|собирал|улучшил|увеличил|сократил|снизил|повысил|получил|изучил|изучал|освоил|обучил|обучал|выполнял|выполнил|применял|управлял|занимал|окончил|закончил|проводил|в[её]л|пров[её]л|помогал)а?(?:с[ья])?|вела|провела|помог(?:ла)?|достиг(?:ла)?)(?!\p{L})/iu;
const LEARNING = /(?<!\p{L})(?:осво(?:ить|ю|ени)|осваива|изуч(?:ить|аю|ени)|развива|развить|учусь|научиться|обучаюсь|расшир|совершенств)/iu;

// Russian words of 4+ letters, and whether two of them share a root: "отчётность" and "отчёты", "банк" and "банковский"
const ruWords = s => String(s ?? "").toLowerCase().replace(/ё/g, "е").match(/[а-я]{4,}/g) || [];
const sameRoot = (a, b) => {
  const need = Math.max(4, Math.min(6, a.length - 1, b.length - 1));
  return a.slice(0, need) === b.slice(0, need);
};
// Words that state no fact by themselves; any other word of the tailored text must come from the resume
const NEUTRAL = /^(?:опыт|работа[юе]|работы|работе$|стро[юи]|постро|созда|разраб|веду$|ведени|выполня|занима|дела[юе]|готовлю|подготов|использ|примен|владе|умею|умени|знаю|знани|навык|облада|имею|имеет|явля|специалист|интерес|ваканс|роль$|роли$|компани|года$|годы$|годам|месяц|сфер|област|отрасл|направлени|хочу$|ключев|основн|сильн|сторон|качеств|также$|включая|задач|уделя|пишу$|запрос|уверенн|помощь|основ[еу]$|данны|инструмент|практическ|профессиональн|различн|регулярн|котор|этом$|числе$|через$|более$|чтобы$|свои|своей|своих|моей$|мной$|между$|после$|перед$)/;

// Drops every sentence of the tailored text that states what the resume does not: a tool, a number,
// a duty, one of the vacancy's gaps, plans to learn. Also drops wording that reveals a guessed gender.
function cleanSummary(summary, gaps, resume, vacancy) {
  const own = JSON.stringify(resume).toLowerCase();
  const inResume = new Set(terms(own));
  const ownWords = [...new Set(ruWords(own))];
  const missing = (Array.isArray(gaps) ? gaps : []).map(String);
  const missingTerms = new Set(missing.flatMap(terms).filter(t => !inResume.has(t)));
  const allowed = new Set([...inResume, "it", ...terms(vacancy.company).filter(t => !missingTerms.has(t))]);
  const role = String(vacancy.name || "").split("(")[0];
  const roles = [role, ...role.split(/[/|]/)].map(s => s.trim()).filter(s => /\s/.test(s));
  // word stems, so that a gap is found in any Russian case; words such as "опыт" say nothing by themselves
  const gapStems = missing.map(g => (g.toLowerCase().match(/[а-яё]{4,}/g) || [])
    .filter(w => !/^(?:опыт|работ|знани|навык|владени|умени|понимани|уров|уверенн|года|лет)/.test(w))
    .map(w => w.slice(0, Math.max(4, w.length - 3)))).filter(st => st.length && !st.every(w => own.includes(w)));
  return String(summary ?? "").split(/(?<=[.!?])\s+/).filter(sentence => {
    let s = sentence;
    for (const r of roles) s = s.split(r).join(" ");
    const low = s.toLowerCase(), learning = low.match(LEARNING);
    return s.trim() && !GENDERED.test(s) && !(learning && !own.includes(learning[0]))
      && terms(s).every(t => allowed.has(t))
      && ruWords(s).every(w => NEUTRAL.test(w) || ownWords.some(o => sameRoot(w, o))) && !gapStems.some(st => st.every(w => low.includes(w)));
  }).join(" ").trim();
}

// Resume + vacancy → tailored summary + explainability (spec 2.3 / 2.4)
async function aiTailor(resume, vacancy, provider) {
  const content = await callLLM([
    { role: "system", content: "You are a precise career assistant. Reply with JSON only. Never invent skills the candidate does not have." },
    { role: "user", content:
      "Given a candidate resume profile and a job vacancy, return JSON with keys: " +
      "matches (array of skills the candidate already has that the job needs), " +
      "gaps (array of important skills the job needs but the candidate lacks), " +
      "suggestions (array of 2-3 concrete, specific actions to improve fit), " +
      "summary (a 2-3 sentence tailored resume summary for THIS role, built only from facts in the resume, starting with those the job needs most). " +
      "In the summary never mention a skill, tool, language, duty or number that is absent from the resume, not even as something the candidate is learning, plans to learn or is ready to learn: those belong in gaps and suggestions. " +
      "Every duty, result, audience and purpose in the summary must be stated in the resume: reuse the resume's own words, do not borrow duties from the vacancy, and do not add what the work was for or whom it served. If the resume says little, write less. " +
      "Write every value in natural, grammatical Russian, whatever language the input is in. The candidate's gender is unknown, so in the summary use nouns and present-tense verbs of the first person («Опыт в аналитике: 3 года. Работаю с SQL, строю отчёты»), never past-tense verbs («создал», «работала») or short adjectives («готов», «уверена»). " +
      "Keep technology, product and company names in their original spelling (Python, Power BI).\n\n" +
      "Resume: " + JSON.stringify(resume).slice(0, 2500) + "\n\nVacancy: " +
      JSON.stringify({ name: vacancy.name, company: vacancy.company, requirements: vacancy.requirements, responsibilities: vacancy.responsibilities }).slice(0, 2500) },
  ], { maxTokens: 800, provider });
  const out = JSON.parse(content);
  return { ...out, summary: cleanSummary(out.summary, out.gaps, resume, vacancy) };   // "" → the page keeps its own text
}

/* ---------- LLM-optimized vacancy search ---------- */
async function aiSearchPlan(prompt, provider, used) {
  const content = await callLLM([
    { role: "system", content: "You are a search-query engineer for HeadHunter (hh.kz). You turn a job seeker's natural-language request — conversational, multi-constraint, English or Russian — into precise hh.kz search filters. Reply with strict JSON only." },
    { role: "user", content:
`Convert the request into hh.kz search filters. Output JSON with EXACTLY these keys:

- "text": the hh.kz full-text query. Use hh query language and include ONLY the role + must-have skills (NEVER the city, remote, salary or experience — those are separate fields below):
    • operators AND / OR / NOT must be UPPERCASE.
    • group interchangeable roles/skills in parentheses with OR: (python OR django) backend
    • quote exact multi-word phrases with double quotes: "machine learning".
    • exclude what the seeker rejects with NOT: NOT manager
    • stay focused — 2–6 concepts, no filler words.
- "textSimple": the same core role/skills as plain space-separated keywords, no operators or quotes (fallback if "text" is too strict). e.g. "python backend developer".
- "city": one city in English from [Almaty, Astana, Shymkent, Karaganda, Aktobe, Atyrau, Pavlodar, Kostanay, Kyzylorda, Taraz, Semey, Aktau, Kokshetau, Taldykorgan, Temirtau, Ust-Kamenogorsk, Petropavlovsk] if one is named (translate Russian names, e.g. Алматы→Almaty), else "".
- "remote": true if remote / online / work-from-home / удалёнка is wanted, else false.
- "experience": map the seeker's seniority to one of "noExperience" (intern, graduate, no experience), "between1And3" (junior, 1–3 yrs), "between3And6" (middle/senior, 3–6 yrs), "moreThan6" (lead, 6+ yrs), or "" if unstated.
- "employment": one of "full","part","project", or "".
- "salary": integer desired MONTHLY salary if a number is given ("400k"→400000, "от 500000"→500000), else null.
- "onlyWithSalary": true if the seeker sets a minimum pay or insists the salary be disclosed, else false.
- "orderBy": "salary_desc" if they want the highest-paying roles, "publication_time" if they want the newest, else "relevance".

Examples:
Request: "remote python or golang backend, entry level, not fintech, at least 400k"
JSON: {"text":"(python OR golang) backend NOT fintech","textSimple":"python golang backend","city":"","remote":true,"experience":"noExperience","employment":"","salary":400000,"onlyWithSalary":true,"orderBy":"relevance"}
Request: "ищу работу senior аналитиком данных в Алматы, хочу самую высокую зарплату"
JSON: {"text":"(data analyst OR analytics)","textSimple":"data analyst","city":"Almaty","remote":false,"experience":"between3And6","employment":"","salary":null,"onlyWithSalary":false,"orderBy":"salary_desc"}

Request: """${String(prompt).slice(0, 900)}"""
Rules: JSON only, no prose. Use "" / null / false when a field is not stated.` },
  ], { maxTokens: 420, temperature: 0, provider, personal: false, used });
  return JSON.parse(content);
}
async function aiRankVacancies(prompt, items, provider, used) {
  // "req" is cut to save tokens; "also" tells the model which words of the request stand in the part it cannot see
  const asked = [...new Set(terms(prompt))].filter(t => /[a-z]/.test(t));
  const also = v => {
    const shown = terms(`${v.name} ${(v.requirements || "").slice(0, 130)}`), all = terms(`${v.requirements} ${v.responsibilities}`);
    return asked.filter(t => all.includes(t) && !shown.includes(t)).join(" ") || undefined;
  };
  const compact = items.slice(0, 40).map((v, i) => ({
    i, title: v.name, company: v.company, city: v.area,
    schedule: v.schedule || "", experience: v.experience || "",
    salary: v.salary ? `${v.salary[0] || ""}-${v.salary[1] || ""} ${v.salary[2] || ""} per ${v.salary[3] || "MONTH"}` : "n/a",
    req: (v.requirements || "").slice(0, 130), also: also(v),
  }));
  const content = await callLLM([
    { role: "system", content: "You are a vacancy-matching engine. Score how well each vacancy matches the seeker's request, weighing ALL metadata: role/skills, city, remote vs on-site (schedule), seniority/experience, and salary. Reply with strict JSON only." },
    { role: "user", content:
`Request: """${String(prompt).slice(0, 700)}"""

Vacancies: ${JSON.stringify(compact)}

Return a JSON object (not a bare array) {"ranked":[{"i":<index>,"score":<0-100>,"reason":"<in Russian, max 9 words>"}]} sorted best first. Include only vacancies with score >= 45, at most 15 of them. Never write a score, number of points or percentage of match in "reason". "req" is only the beginning of the requirements and "also" lists more words found in the vacancy, so "reason" must name what matches and never say that a skill is missing or not mentioned.` },
  ], { maxTokens: 1400, temperature: 0, provider, personal: false, used });
  const j = JSON.parse(content);
  // some models return the bare list, or put it under another key
  const list = Array.isArray(j) ? j : [j.ranked, ...Object.values(j)].find(Array.isArray) || [];
  if (!list.some(r => items[r?.i])) console.warn(`LLM ranking unusable, keys: ${Object.keys(j).slice(0, 5)}, first item keys: ${Object.keys(list[0] || {})}`);
  return list.filter(r => items[r?.i]);
}
// phone numbers and e-mails have no place in a job search, so they never reach the AI
const stripContacts = s => String(s).replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, " ").replace(/(?:\+7|\b[78])[\s(-]*7\d\d[\s)-]*\d{3}[\s-]*\d\d[\s-]*\d\d\b/g, " ");

async function aiSearch(prompt, provider) {
  prompt = stripContacts(prompt);
  const used = [];                                            // models that answered, for diagnostics
  const plan = await aiSearchPlan(prompt, provider, used);
  const area = cityToArea(plan.city);
  const advText = (plan.text || "").trim() || (plan.textSimple || "").trim() || prompt;
  const simpleText = (plan.textSimple || "").trim();
  // whitelist against hh's accepted order_by values — the LLM can hallucinate others,
  // and an unknown order_by makes hh 400 (killing every fetch below, including the relaxes).
  const orderBy = ["salary_desc", "salary_asc", "publication_time"].includes(plan.orderBy) ? plan.orderBy : undefined;
  const opts = { perPage: 40, area, orderBy,
    schedule: plan.remote ? "remote" : undefined,
    experience: plan.experience || undefined,
    employment: plan.employment || undefined,
    salary: plan.salary || undefined,
    onlyWithSalary: plan.onlyWithSalary || undefined };
  let { items } = await fetchVacancies(advText, opts);
  // relax 1: strict filters returned nothing → keep the advanced text + area (+ ordering) only
  if (!items.length && (opts.schedule || opts.experience || opts.employment || opts.salary || opts.onlyWithSalary)) {
    ({ items } = await fetchVacancies(advText, { perPage: 40, area, orderBy }));
  }
  // relax 2: the boolean query itself is too strict → fall back to plain keywords
  if (!items.length && simpleText && simpleText !== advText) {
    ({ items } = await fetchVacancies(simpleText, { perPage: 40, area, orderBy }));
  }
  let ranked = [];
  try { ranked = await aiRankVacancies(prompt, items, provider, used); } catch (e) { /* keep hh order */ }
  const out = ranked.length
    ? ranked.map(r => items[r.i] ? { ...items[r.i], _match: r.score, _reason: cleanReason(r.reason) } : null).filter(Boolean)
    : items.map(v => ({ ...v }));
  return { plan: { ...plan, area }, models: used, items: out.slice(0, 15) };
}

/* ---------- request routing ---------- */
function send(res, code, body, type = "application/json") {
  res.writeHead(code, { "Content-Type": type, "Access-Control-Allow-Origin": "*" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);

  // --- API: health ---
  if (u.pathname === "/api/health") {
    return send(res, 200, { ok: true, userAgent: HH_USER_AGENT, area: HH_AREA, host: HH_HOST, oauth: !!HH_CLIENT_ID });
  }

  // --- API: live vacancy search from hh.kz ---
  if (u.pathname === "/api/vacancies") {
    const q = (u.searchParams.get("text") || "").trim();
    if (!q) return send(res, 400, { error: "missing 'text' query param" });
    try {
      const result = await fetchVacancies(q, { perPage: Number(u.searchParams.get("per_page") || 30) });
      return send(res, 200, { source: "hh.kz", ...result });
    } catch (e) {
      // Surface why we failed so the frontend can fall back gracefully.
      return send(res, 502, {
        error: e.message,
        ddosGuard: !!e.ddosGuard,
        hint: e.ddosGuard
          ? "DDoS-Guard blocked this server IP. Use a residential IP, the client-side path, or register an app + OAuth token at https://dev.hh.ru/admin."
          : "hh.kz request failed — check User-Agent / rate limits.",
      });
    }
  }

  // --- API: LLM-optimized search (plan filters + metadata-aware ranking) ---
  if (u.pathname === "/api/search") {
    const q = (u.searchParams.get("text") || "").trim();
    if (!q) return send(res, 400, { error: "missing 'text' query param" });
    try {
      const result = await aiSearch(q, u.searchParams.get("provider") || undefined);
      return send(res, 200, { source: "hh.kz · AI", ...result });
    } catch (e) {
      return send(res, e.code === "NO_KEY" ? 503 : 502, { error: e.message, disabled: e.code === "NO_KEY" });
    }
  }

  // --- API: which LLM providers are configured? ---
  if (u.pathname === "/api/ai/status") {
    const s = providerStatus();
    return send(res, 200, { enabled: s.providers.some(p => p.enabled), ...s });
  }

  // --- API: AI resume parsing (PDF text → JSON) ---
  if (u.pathname === "/api/ai/parse-resume" && req.method === "POST") {
    try {
      const { text, provider } = await readJson(req);
      if (!text || String(text).length < 20) return send(res, 400, { error: "missing resume text" });
      const resume = await aiParseResume(text, provider);
      const p = providerOf(provider);
      return send(res, 200, { source: p.label, provider: p.id, model: p.model, resume });
    } catch (e) {
      return send(res, e.code === "NO_KEY" ? 503 : 502, { error: e.message, disabled: e.code === "NO_KEY" });
    }
  }

  // --- API: AI tailored summary + matches/gaps/suggestions ---
  if (u.pathname === "/api/ai/tailor" && req.method === "POST") {
    try {
      const { resume, vacancy, provider } = await readJson(req);
      if (!resume || !vacancy) return send(res, 400, { error: "resume and vacancy required" });
      const out = await aiTailor(resume, vacancy, provider);
      const p = providerOf(provider);
      return send(res, 200, { source: p.label, provider: p.id, model: p.model, ...out });
    } catch (e) {
      return send(res, e.code === "NO_KEY" ? 503 : 502, { error: e.message, disabled: e.code === "NO_KEY" });
    }
  }

  // --- API: accounts, roles, saved data (logic in api/_account.js) ---
  if (u.pathname.startsWith("/api/account/")) {
    let body = {};
    if (req.method === "POST") { try { body = await readJson(req); } catch { return send(res, 400, { error: "bad JSON" }); } }
    const out = await Account.handle({ action: u.pathname.slice("/api/account/".length), method: req.method,
      headers: req.headers, body, ip: (process.env.VERCEL && req.headers["x-real-ip"]) || req.socket.remoteAddress });
    res.writeHead(out.status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...(out.setCookie ? { "Set-Cookie": out.setCookie } : {}) });
    return res.end(JSON.stringify(out.body));
  }

  // Vercel runs this file in production and ships only files it sees opened by literal name.
  if (u.pathname === "/account.js") {
    return fs.readFile(path.join(__dirname, "account.js"), (err, data) =>
      err ? send(res, 404, "not found", "text/plain") : send(res, 200, data.toString("utf8"), "text/javascript; charset=utf-8"));
  }

  // --- static files ---
  let p = decodeURIComponent(u.pathname);
  if (/\/\./.test(p)) return send(res, 404, "not found", "text/plain");   // never serve .env or .git
  if (p.length > 1) p = p.replace(/\/$/, "");
  const page = Object.hasOwn(PAGES, p) ? PAGES[p] : null;
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT)) return send(res, 403, "forbidden", "text/plain");
  (page ? page.read : cb => fs.readFile(file, cb))((err, data) => {
    if (err) return send(res, 404, "not found", "text/plain");
    res.writeHead(200, { "Content-Type": MIME[page ? page.ext : path.extname(file)] || "application/octet-stream" });
    res.end(data);
  });
});

server.listen(PORT, () => {
  console.log(`\n  IzdeMe backend  →  http://localhost:${PORT}`);
  console.log(`  hh.kz proxy     →  /api/vacancies?text=...  (area=${HH_AREA}, host=${HH_HOST})`);
  console.log(`  User-Agent      →  ${HH_USER_AGENT}`);
  console.log(`  hh OAuth        →  ${HH_CLIENT_ID ? "client_credentials ✓ (authenticated → bypasses DDoS-Guard)" : "none → unauth (DDoS-Guard may block server-side)"}`);
  const ps = providerStatus();
  console.log(`  LLM providers   →  ${ps.providers.map(p => `${p.label}${p.enabled ? " ✓" : " ✗"}`).join("  ")}  (default: ${ps.default})`);
  if (!ps.providers.some(p => p.enabled)) console.log(`                     no key → local heuristic fallback`);
  console.log("");
});
