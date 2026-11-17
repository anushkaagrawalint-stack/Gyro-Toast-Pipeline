// Sales breakdown by dining option x sales category (same shape as Toast's "sales-breakdown" export), built ONLY from the output layer.
//   node src/build_dining_breakdown.js --from 2026-07-27 --to 2026-08-23 --out <file.csv> [--compare <toast_export.csv>]
// --compare diffs every (dining option, category) line against a Toast export and prints the differences.
require("dotenv").config({ quiet: true });
const fs = require("fs");
const { Pool } = require("pg");

const arg = (n) => { const i = process.argv.indexOf("--" + n); return i > -1 ? process.argv[i + 1] : null; };
const FROM = arg("from"), TO = arg("to"), OUT = arg("out"), CMP = arg("compare");
if (!/^\d{4}-\d{2}-\d{2}$/.test(FROM || "") || !/^\d{4}-\d{2}-\d{2}$/.test(TO || "") || !OUT) {
  console.error("usage: node src/build_dining_breakdown.js --from YYYY-MM-DD --to YYYY-MM-DD --out file.csv [--compare toast.csv]"); process.exit(1);
}
const r2 = (x) => Math.round(Number(x || 0) * 100) / 100;
const csv = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const { rows } = await pool.query(
    `SELECT ch.dining_option_name AS dining, s.sales_category_name AS cat, sum(a.qty_sold) AS qty, sum(a.net_amount) AS net,
            sum(a.discount_amount) AS disc, sum(a.gross_amount) AS gross, sum(a.tax_amount) AS tax
       FROM output.agg_item_daily a
       JOIN output.dim_channel ch ON ch.channel_key = a.channel_key AND ch.tenant_id = a.tenant_id
       JOIN output.dim_sales_category s ON s.sales_category_key = a.sales_category_key AND s.tenant_id = a.tenant_id
      WHERE a.business_date BETWEEN $1 AND $2 GROUP BY 1, 2`, [FROM, TO]);
  await pool.end();

  const by = new Map();
  for (const r of rows) {
    if (!by.has(r.dining)) by.set(r.dining, { tot: { qty: 0, net: 0, disc: 0, gross: 0, tax: 0 }, cats: [] });
    const d = by.get(r.dining), l = { cat: r.cat, qty: +r.qty, net: r2(r.net), disc: r2(r.disc), gross: r2(r.gross), tax: r2(r.tax) };
    if (!l.qty && !l.net && !l.disc && !l.gross && !l.tax) continue; // Toast leaves all-zero lines out
    d.cats.push(l); for (const k of ["qty", "net", "disc", "gross", "tax"]) d.tot[k] += l[k];
  }
  const dinings = [...by.entries()].sort((a, b) => b[1].tot.net - a[1].tot.net);
  const lines = ["Dining Option,Sales Category,Item Qty,Net Sales,Discount Amount,Gross Sales,Tax Amount"];
  const flat = new Map();
  for (const [name, d] of dinings) {
    const t = d.tot; flat.set(`${name}|`, [t.qty, r2(t.net), r2(t.disc), r2(t.gross), r2(t.tax)]);
    lines.push([name, "", t.qty, r2(t.net), r2(t.disc), r2(t.gross), r2(t.tax)].map(csv).join(","));
    for (const l of d.cats.sort((a, b) => b.net - a.net)) {
      flat.set(`${name}|${l.cat}`, [l.qty, l.net, l.disc, l.gross, l.tax]);
      lines.push([name, l.cat, l.qty, l.net, l.disc, l.gross, l.tax].map(csv).join(","));
    }
  }
  fs.writeFileSync(OUT, lines.join("\n") + "\n");
  console.log(`wrote ${OUT}: ${dinings.length} dining options, ${lines.length - 1} lines (${FROM} .. ${TO})`);

  if (CMP) {
    const toast = new Map();
    for (const ln of fs.readFileSync(CMP, "utf8").trim().split("\n").slice(1)) {
      const p = ln.replace(/,$/, "").split(",");
      toast.set(`${p[0]}|${p[1]}`, p.slice(2, 7).map(Number));
    }
    const diffs = [];
    // Toast calls the uncategorised bucket "No Sales Category"; ours is "No Sales Category Assigned"
    for (const k of [...flat.keys()]) if (k.endsWith("|No Sales Category Assigned")) { flat.set(k.replace("Assigned", "").trimEnd(), flat.get(k)); flat.delete(k); }
    for (const k of new Set([...flat.keys(), ...toast.keys()])) {
      const a = flat.get(k), b = toast.get(k);
      if (!a || !b || a.some((v, i) => Math.abs(v - b[i]) > 0.005)) diffs.push({ line: k.replace("|", " | ") || k, ours: a ? a.join(" / ") : "-", toast: b ? b.join(" / ") : "-" });
    }
    const totals = (m) => [...m.entries()].filter(([k]) => k.endsWith("|")).reduce((s, [, v]) => s.map((x, i) => x + v[i]), [0, 0, 0, 0, 0]).map(r2);
    console.log(`totals (qty / net / discount / gross / tax)  ours: ${totals(flat).join(" / ")}   toast: ${totals(toast).join(" / ")}`);
    console.log(`lines compared: ${new Set([...flat.keys(), ...toast.keys()]).size}, identical: ${new Set([...flat.keys(), ...toast.keys()]).size - diffs.length}, different: ${diffs.length}`);
    if (diffs.length) console.table(diffs.filter((d) => !/^(Dine In|UNKNOWN|No Dining Option) \|/.test(d.line)).slice(0, 80));
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
