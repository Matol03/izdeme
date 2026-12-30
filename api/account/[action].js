const L = require("../_lib");
const A = require("../_account");
// One function serves every /api/account/* route (the free Vercel plan limits their number).
module.exports = async (req, res) => {
  const out = await A.handle({
    action: String((req.query && req.query.action) || ""), method: req.method, headers: req.headers, body: L.body(req),
    ip: req.headers["x-real-ip"] || "",
  });
  res.setHeader("Cache-Control", "no-store");
  if (out.setCookie) res.setHeader("Set-Cookie", out.setCookie);
  res.status(out.status).json(out.body);
};
