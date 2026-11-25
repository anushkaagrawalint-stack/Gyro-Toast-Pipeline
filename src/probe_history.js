// Probe: how far back does Toast return orders for each location, and how big is a day? (a few calls only)
require("dotenv").config({ quiet: true });
const HOST = process.env.TOAST_API_HOSTNAME;
const LOCS = ["FONDREN", "KATY", "MISSOURI_CITY", "PEARLAND", "RICHMOND", "SPRING_KLEIN", "SUGAR_LAND"];
const DATES = ["20241230", "20250201", "20250601", "20250901", "20260101", "20260601"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const tok = (await (await fetch(HOST + "/authentication/v1/authentication/login", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: process.env.TOAST_CLIENT_ID, clientSecret: process.env.TOAST_CLIENT_SECRET, userAccessType: process.env.TOAST_USER_ACCESS_TYPE }) })).json()).token.accessToken;
  const rows = [];
  for (const l of LOCS) {
    const row = { location: l };
    for (const d of DATES) {
      await sleep(220);
      const r = await fetch(`${HOST}/orders/v2/ordersBulk?businessDate=${d}&page=1&pageSize=100`, { headers: { Authorization: "Bearer " + tok, "Toast-Restaurant-External-ID": process.env["TOAST_GUID_" + l] } });
      const txt = await r.text(); let n = "?";
      try { const j = JSON.parse(txt); n = Array.isArray(j) ? j.length + (j.length === 100 ? "+" : "") : "err " + r.status; } catch { n = "err " + r.status; }
      row[d] = n;
    }
    rows.push(row);
  }
  console.table(rows);
})().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
