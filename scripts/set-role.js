// Usage: DATABASE_URL=... node scripts/set-role.js person@example.com admin
// Makes the first administrator; later role changes can be made in the app.
"use strict";
const { db, close, ROLES } = require("../api/_account");
(async () => {
  const [email, role] = process.argv.slice(2);
  if (!process.env.DATABASE_URL || !email || !ROLES.includes(role)) {
    console.error(`Set DATABASE_URL, then: node scripts/set-role.js <email> <${ROLES.join("|")}>`);
    process.exit(1);
  }
  const rows = await db("UPDATE users SET role = $2 WHERE email = $1 RETURNING email, role", [email.toLowerCase(), role]);
  console.log(rows.length ? `${rows[0].email} is now ${rows[0].role}` : "No account with this email. Register in the app first.");
  await close();
  if (!rows.length) process.exit(1);
})().catch(e => { console.error(e.message); process.exit(1); });
