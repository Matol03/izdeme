"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { cleanReason, cleanSummary } = require("../api/_lib");

test("a card comment never says that a skill is missing", () => {
  for (const [given, want] of [
    ["SQL и Power BI, опыт 1-3 года", "SQL и Power BI, опыт 1-3 года"],
    ["Аналитик в Алматы, нет SQL", "Аналитик в Алматы"],
    ["Аналитик данных, но нет SQL, Python", "Аналитик данных"],     // must not become "Python"
    ["Power BI есть, SQL не указан", ""],
    ["Подходит роль, отсутствует машинное обучение", "Подходит роль"],
    ["Без опыта, удалённо, Python", "Без опыта, удалённо, Python"],
    ["Python, зарплата не указана", "Python, зарплата не указана"],
    ["Нет опыта с SQL", ""],
    ["Интернет-маркетинг, Алматы", "Интернет-маркетинг, Алматы"],
    [undefined, ""],
  ]) assert.equal(cleanReason(given), want);
});

const resume = { skills: ["sql", "excel", "python", "tableau", "c++"], soft: ["communication"], domains: ["retail"], inRussian: ["Коммуникация", "Розничная торговля", "Внимание к деталям"],
  projects: ["Аналитик (Magnum): отчёты по продажам", "Учёт материалов и персонала", "Дашборд продаж в Tableau"], years: 2, education: "Бакалавр" };
const vacancy = { name: "Data Analyst / Аналитик данных (Power BI)", company: "Kaspi Bank" };
const gaps = ["Power BI", "DAX", "английский B2", "машинное обучение", "опыт работы от 3 лет"];
const clean = s => cleanSummary(s, gaps, resume, vacancy);

test("the tailored text keeps facts from the resume", () => {
  for (const s of [
    "Опыт работы в розничной торговле: 2 года.",
    "Работаю с SQL, Excel и Tableau, пишу SQL-запросы и код на C++.",
    "Интересует роль Data Analyst в Kaspi Bank.",
    "Веду учёт материалов и персонала.",
    "Опыт в аналитике: 2 года. Строю отчётность и дашборды продаж, уделяю внимание деталям.",
  ]) assert.equal(clean(s), s);
});

test("the tailored text loses invented facts and guessed gender", () => {
  for (const s of [
    "Осваиваю DAX.", "Владею Power BI.", "Планирую изучить новые инструменты.", "Подтягиваю английский до уровня B2.",
    "Применяю машинного обучения методы.", "Сокращаю время отчётов на 30%.", "Опыт 5 лет.",
    "Готов к новым задачам.", "Готова к новым задачам.", "Успешно создавал отчёты.", "Анализировала продажи.", "Вёл отчётность.",
    "Разрабатываю отчёты для руководства.", "Веду проекты по автоматизации финансовых процессов.",
    "Создаю дашборды продаж, перенося готовые модели в более гибкие среды.",
  ]) assert.equal(clean("Работаю с SQL. " + s), "Работаю с SQL.", s);
  assert.equal(cleanSummary(undefined, "x", resume, {}), "");
});

test("server.js and api/_lib.js hold the same AI text code", () => {
  const part = f => {
    const s = fs.readFileSync(path.join(__dirname, "..", f), "utf8");
    return ["function cleanReason(", "function cleanSummary(", "async function aiTailor(", "async function aiRankVacancies("]
      .map(h => { const i = s.indexOf("\n" + h); assert.ok(i > 0, h); return s.slice(i, s.indexOf("\n}\n", i)); })
      .concat(s.split("\n").filter(l => /^const (terms|GENDERED|LEARNING|ruWords|sameRoot|NEUTRAL) =/.test(l)));
  };
  assert.deepEqual(part("server.js"), part("api/_lib.js"));
});
