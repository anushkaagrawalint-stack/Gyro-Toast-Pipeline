// Builds the report-panel part of the output layer, ONLY from the output facts / dimensions and the three panel seed files
// (schema/panel_seeds/*.csv):  panel_sections, panel_measures, panel_members_fixed  ->  output seed tables
//                              agg_waterfall_daily, rpt_waterfall_daily
//                              rpt_order_panel, rpt_item_panel, rpt_payment_panel, rpt_discount_panel, rpt_charge_panel,
//                              rpt_tax_panel, rpt_exception_panel, rpt_labor_daily
// Every panel row = one store, one day, one section, one member (+ label, sort order) with the measures of its fact table.
// panel_sections.csv says which fact / dimension / column each section uses; the table SECTIONS below maps those names onto
// the columns we actually have (a few differ in name from the BigQuery build).
//   node src/build_panels.js
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const SEED_DIR = path.join(__dirname, "../schema/panel_seeds");
const parseCsv = (file) => {
  const lines = fs.readFileSync(path.join(SEED_DIR, file), "utf8").replace(/\r/g, "").trim().split("\n");
  const split = (l) => { const v = []; let c = "", q = false; for (let i = 0; i < l.length; i++) { const ch = l[i]; if (ch === '"') { if (q && l[i + 1] === '"') { c += '"'; i++; } else q = !q; } else if (ch === "," && !q) { v.push(c); c = ""; } else c += ch; } v.push(c); return v; };
  const head = split(lines[0]);
  return { head, rows: lines.slice(1).map((l) => Object.fromEntries(split(l).map((v, i) => [head[i], v]))) };
};
const q = (s) => '"' + s.replace(/"/g, '""') + '"';
const lit = (s) => "'" + String(s).replace(/'/g, "''") + "'";

// measure columns of each panel table (same names as the fact they sum); net = what "net_desc" ranks by
const INTS = new Set(["order_count", "guest_count", "turn_time_seconds", "turn_time_orders", "payment_count", "payment_rows", "application_count", "charge_count", "shift_count"]);
const PANELS = {
  rpt_order_panel: { net: "net_sales", m: ["gross_sales", "discount_amount", "refund_amount", "net_sales", "tax_amount", "tax_refund_amount", "order_count", "guest_count", "item_qty", "turn_time_seconds", "turn_time_orders"] },
  rpt_item_panel: { net: "net_amount", m: ["qty_sold", "gross_amount", "discount_amount", "refund_amount", "net_amount", "tax_amount", "voided_gross_amount", "voided_qty", "deferred_amount", "waste_qty", "waste_amount"] },
  rpt_payment_panel: { net: "amount", m: ["payment_count", "amount", "tips", "gratuity", "tax_amount", "refunds", "tip_refunds", "processing_fees", "payment_rows"] },
  rpt_discount_panel: { net: "discount_amount", m: ["application_count", "order_count", "discount_amount"] },
  rpt_charge_panel: { net: "charge_amount", m: ["charge_count", "charge_gross", "charge_refund_amount", "charge_amount", "charge_tax_amount"] },
  rpt_tax_panel: { net: "tax_amount", m: ["tax_amount", "tax_refund_amount", "net_tax_amount", "taxable_amount", "facilitator_base"] },
  rpt_exception_panel: { net: "amount", m: ["amount", "order_count", "item_qty"] },
  rpt_labor_daily: { net: "regular_hours", m: ["shift_count", "regular_hours", "overtime_hours", "regular_pay", "cash_tips_declared", "non_cash_tips", "gratuity", "tips_withheld", "sales"] },
};

// how each section reads its fact: dim join, member code / label expression (f = fact, d = dimension), optional filter / null handling
const J = (key) => `d.${key}=f.${key} AND d.tenant_id=f.tenant_id`;
const NAME = (join, col) => ({ dim: null, join, code: `d.${col}`, label: `d.${col}` });
const SECTIONS = {
  // ---- orders (agg_order_daily)
  "rpt_order_panel/SALES_BY_DAY": { code: "to_char(f.business_date,'YYYYMMDD')", label: "f.business_date::text" },
  "rpt_order_panel/DAY_OF_WEEK": { dim: "dim_date", join: "d.business_date=f.business_date", code: "d.day_of_week_code", label: "d.day_of_week_name" },
  "rpt_order_panel/HOUR_OF_DAY": { code: "f.order_hour::text", label: "f.order_hour::text" },
  "rpt_order_panel/DINING_OPTION": { dim: "dim_channel", join: J("channel_key"), code: "d.dining_option_name", label: "d.dining_option_name" },
  "rpt_order_panel/DINING_OPTION_BEHAVIOR": { dim: "dim_channel", join: J("channel_key"), code: "d.dining_option_behavior", label: "d.dining_option_behavior_label" },
  "rpt_order_panel/SALES_CHANNEL": { dim: "dim_channel", join: J("channel_key"), code: "d.sales_channel", label: "d.sales_channel" },
  "rpt_order_panel/PARTNER": { dim: "dim_channel", join: J("channel_key"), code: "coalesce(d.partner_brand,'None (first party)')", label: "coalesce(d.partner_brand,'None (first party)')" },
  "rpt_order_panel/REVENUE_CENTER": { dim: "dim_revenue_center", join: J("revenue_center_key"), code: "d.revenue_center_name", label: "d.revenue_center_name" },
  "rpt_order_panel/SERVICE_DAYPART": { dim: "dim_daypart", join: J("daypart_key"), code: "d.service_window_name", label: "d.service_window_name" },
  "rpt_order_panel/SERVICE_MODE": { dim: "dim_location", join: "d.store_location_id=f.store_location_id AND d.tenant_id=f.tenant_id", code: "d.service_mode", label: "d.service_mode_label" },
  "rpt_order_panel/ORDER_SOURCE": { dim: "dim_order_source", join: J("order_source_key"), code: "d.order_source", label: "d.order_source" },
  "rpt_order_panel/STORE_LOCATION": { code: "f.store_location_id", label: "f.store_location_id" },
  // ---- items (agg_item_daily / agg_modifier_daily)
  "rpt_item_panel/SALES_CATEGORY": { dim: "dim_sales_category", join: J("sales_category_key"), code: "d.sales_category_name", label: "d.sales_category_name" },
  "rpt_item_panel/REVENUE_CENTER": { dim: "dim_revenue_center", join: J("revenue_center_key"), code: "d.revenue_center_name", label: "d.revenue_center_name" },
  "rpt_item_panel/MENU": { dim: "dim_menu_item", join: J("menu_item_key"), code: "d.menu_name", label: "d.menu_name" },
  "rpt_item_panel/MENU_GROUP": { dim: "dim_menu_item", join: J("menu_item_key"), code: "d.menu_group_name", label: "d.menu_group_name" },
  "rpt_item_panel/MENU_ITEM": { dim: "dim_menu_item", join: J("menu_item_key"), code: "d.menu_item_name", label: "d.menu_item_name" },
  "rpt_item_panel/OPEN_ITEM": { dim: "dim_menu_item", join: J("menu_item_key"), code: "d.item_name", label: "d.item_name", filter: "d.is_open_item IS TRUE" },
  "rpt_item_panel/ITEM_TYPE": { dim: "dim_menu_item", join: J("menu_item_key"), code: "d.item_type", label: "d.item_type_label" },
  "rpt_item_panel/MODIFIER": { dim: "dim_modifier", join: J("modifier_key"), code: "d.modifier_name", label: "d.modifier_name", filter: "d.is_special_request IS NOT TRUE" },
  "rpt_item_panel/MODIFIER_GROUP": { dim: "dim_modifier", join: J("modifier_key"), code: "d.modifier_group_name", label: "d.modifier_group_name", filter: "d.is_special_request IS NOT TRUE" },
  "rpt_item_panel/SPECIAL_REQUEST": { dim: "dim_modifier", join: J("modifier_key"), code: "d.modifier_name", label: "d.modifier_name", filter: "d.is_special_request IS TRUE" },
  "rpt_item_panel/SALES_STATUS": { code: "f.sales_status", label: "f.sales_status" },
  "rpt_item_panel/DINING_OPTION": { dim: "dim_channel", join: J("channel_key"), code: "d.dining_option_name", label: "d.dining_option_name" },
  "rpt_item_panel/SERVICE_DAYPART": { dim: "dim_daypart", join: J("daypart_key"), code: "d.service_window_name", label: "d.service_window_name" },
  "rpt_item_panel/HOUR_OF_DAY": { code: "f.order_hour::text", label: "f.order_hour::text" },
  // ---- payments (agg_payment_daily: payments on the paid date + refunds on the refund date)
  "rpt_payment_panel/PAYMENT_TYPE": { dim: "dim_tender", join: J("tender_key"), code: "d.payment_type", label: "d.payment_type" },
  "rpt_payment_panel/PAYMENT_SUB_TYPE": { dim: "dim_tender", join: J("tender_key"), code: "d.payment_sub_type_code", label: "d.payment_sub_type_label" },
  "rpt_payment_panel/CARD_TYPE": { dim: "dim_tender", join: J("tender_key"), code: "d.card_type", label: "d.card_type" },
  "rpt_payment_panel/PAYMENT_STATUS": { dim: "dim_tender", join: J("tender_key"), code: "d.payment_status", label: "d.payment_status" },
  "rpt_payment_panel/DINING_OPTION": { dim: "dim_channel", join: J("channel_key"), code: "d.dining_option_name", label: "d.dining_option_name" },
  "rpt_payment_panel/REVENUE_CENTER": { dim: "dim_revenue_center", join: J("revenue_center_key"), code: "d.revenue_center_name", label: "d.revenue_center_name" },
  // ---- discounts
  "rpt_discount_panel/DISCOUNT_SCOPE": { dim: "dim_discount", join: J("discount_key"), code: "d.discount_scope", label: "d.discount_scope_label" },
  "rpt_discount_panel/ITEM_DISCOUNT_NAME": { dim: "dim_discount", join: J("discount_key"), code: "d.discount_name", label: "d.discount_name", filter: "d.discount_scope='ITEM'" },
  "rpt_discount_panel/CHECK_DISCOUNT_NAME": { dim: "dim_discount", join: J("discount_key"), code: "d.discount_name", label: "d.discount_name", filter: "d.discount_scope='CHECK'" },
  "rpt_discount_panel/DISCOUNT_TYPE": { dim: "dim_discount", join: J("discount_key"), code: "d.discount_type", label: "d.discount_type" },
  "rpt_discount_panel/LOYALTY_VENDOR": { dim: "dim_discount", join: J("discount_key"), code: "d.loyalty_vendor", label: "d.loyalty_vendor", skipNull: true },
  // ---- service charges
  "rpt_charge_panel/SERVICE_CHARGE_NAME": { dim: "dim_service_charge", join: J("service_charge_key"), code: "d.service_charge_name", label: "d.service_charge_name" },
  "rpt_charge_panel/IS_GRATUITY": { dim: "dim_service_charge", join: J("service_charge_key"), code: "d.is_gratuity_code", label: "d.is_gratuity_code" },
  "rpt_charge_panel/IS_TAXABLE": { dim: "dim_service_charge", join: J("service_charge_key"), code: "d.is_taxable_code", label: "d.is_taxable_code" },
  "rpt_charge_panel/SERVICE_CHARGE_TYPE": { dim: "dim_service_charge", join: J("service_charge_key"), code: "d.service_charge_type", label: "d.service_charge_type" },
  // ---- tax
  "rpt_tax_panel/TAX_NAME": { dim: "dim_tax_authority", join: J("tax_key"), code: "d.tax_name", label: "d.tax_name" },
  "rpt_tax_panel/TAX_RATE_PCT": { dim: "dim_tax_authority", join: J("tax_key"), code: "d.tax_rate_code", label: "d.tax_rate_label", skipNull: true, filter: "d.tax_rate IS NOT NULL" },
  "rpt_tax_panel/IS_MARKETPLACE_REMITTED": { dim: "dim_tax_authority", join: J("tax_key"), code: "d.is_tax_marketplace_remitted::text", label: "d.remitted_by_label" },
  "rpt_tax_panel/TAX_JURISDICTION": { dim: "dim_tax_authority", join: J("tax_key"), code: "d.jurisdiction", label: "d.jurisdiction" },
  // ---- exceptions
  "rpt_exception_panel/EXCEPTION_TYPE": { dim: "dim_exception_type", join: J("exception_key"), code: "d.exception_type", label: "d.exception_type" },
  "rpt_exception_panel/VOID_REASON": { dim: "dim_exception_type", join: J("exception_key"), code: "d.void_reason_name", label: "d.void_reason_name", filter: "d.exception_type='VOID'" },
  "rpt_exception_panel/DEFERRED_TYPE": { dim: "dim_exception_type", join: J("exception_key"), code: "d.deferred_type", label: "d.deferred_type", filter: "d.exception_type='DEFERRED'" },
  // ---- labor
  "rpt_labor_daily/EMPLOYEE": { dim: "dim_employee", join: J("employee_key"), code: "d.employee_code", label: "d.employee_name" },
  "rpt_labor_daily/JOB": { dim: "dim_job", join: J("job_key"), code: "d.job_id_code", label: "d.job_title" },
  "rpt_labor_daily/STORE_LOCATION": { code: "f.store_location_id", label: "f.store_location_id" },
};
// sections that read agg_modifier_daily (the seed says so; everything else uses the section's own fact)
const RUN = "(SELECT max(_run_id) FROM sem.sem_order_header)";
const ASOF = "(SELECT max(_extracted_at) FROM sem.sem_order_header)";

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const warn = [];
  const exec = (s) => pool.query(s);

  // ---------- seed tables ----------
  const seeds = { panel_sections: parseCsv("panel_sections.csv"), panel_measures: parseCsv("panel_measures.csv"), panel_members_fixed: parseCsv("panel_members_fixed.csv") };
  for (const [name, s] of Object.entries(seeds)) {
    await exec(`DROP TABLE IF EXISTS output.${name}`);
    await exec(`CREATE TABLE output.${name} (${s.head.map((h) => `${q(h)} ${h === "sort_order" ? "bigint" : "text"}`).join(", ")})`);
    for (let i = 0; i < s.rows.length; i += 200) {
      const chunk = s.rows.slice(i, i + 200), vals = [], ph = [];
      chunk.forEach((r, ri) => { ph.push("(" + s.head.map((h, ci) => "$" + (ri * s.head.length + ci + 1)).join(",") + ")"); s.head.forEach((h) => vals.push(r[h] === "" ? null : r[h])); });
      await pool.query(`INSERT INTO output.${name} VALUES ${ph.join(",")}`, vals);
    }
  }
  const sections = seeds.panel_sections.rows;

  // ---------- waterfall (agg_waterfall_daily): one row per metric per store and day ----------
  await exec("DROP TABLE IF EXISTS output.agg_waterfall_daily");
  await exec(`CREATE TABLE output.agg_waterfall_daily AS
    WITH o AS (SELECT tenant_id, store_location_id, business_date, sum(gross_sales) gross, sum(discount_amount) disc, sum(refund_amount) refunds, sum(net_sales) net, sum(tax_amount) tax, sum(service_charge_amount) svc
               FROM output.agg_order_daily GROUP BY 1,2,3),
      p AS (SELECT tenant_id, store_location_id, business_date, sum(tips) tips, sum(gratuity) grat, sum(paid_in_amount) paid_in FROM output.agg_payment_daily WHERE row_kind='PAID' GROUP BY 1,2,3),
      tr AS (SELECT tenant_id, store_location_id, business_date, sum(tip_refunds) tip_ref FROM output.agg_payment_daily WHERE row_kind='REFUND' GROUP BY 1,2,3),
      l AS (SELECT tenant_id, store_location_id, business_date, sum(tips_withheld) withheld FROM output.agg_labor_daily GROUP BY 1,2,3),
      ex AS (SELECT a.tenant_id, a.store_location_id, a.business_date,
               sum(a.amount) FILTER (WHERE e.exception_type='VOID') void_amt, sum(a.order_count) FILTER (WHERE e.exception_type='VOID') void_orders, sum(a.item_qty) FILTER (WHERE e.exception_type='VOID') void_items,
               sum(a.amount) FILTER (WHERE e.exception_type='UNPAID') unpaid, sum(a.amount) FILTER (WHERE e.exception_type='DEFERRED') deferred
             FROM output.agg_exception_daily a JOIN output.dim_exception_type e ON e.exception_key=a.exception_key AND e.tenant_id=a.tenant_id GROUP BY 1,2,3),
      dc AS (SELECT a.tenant_id, a.store_location_id, a.business_date, sum(a.discount_amount) FILTER (WHERE d.discount_scope='ITEM') item_disc, sum(a.discount_amount) FILTER (WHERE d.discount_scope='CHECK') check_disc
             FROM output.agg_discount_daily a JOIN output.dim_discount d ON d.discount_key=a.discount_key AND d.tenant_id=a.tenant_id GROUP BY 1,2,3),
      k AS (SELECT tenant_id, store_location_id, business_date FROM o UNION SELECT tenant_id, store_location_id, business_date FROM p UNION SELECT tenant_id, store_location_id, business_date FROM tr
            UNION SELECT tenant_id, store_location_id, business_date FROM l UNION SELECT tenant_id, store_location_id, business_date FROM ex)
    SELECT k.tenant_id, k.store_location_id, k.business_date, v.section_code, v.member_code, v.value::numeric AS value, ${RUN} AS run_id, ${ASOF} AS as_of_ts
    FROM k
    LEFT JOIN o USING (tenant_id, store_location_id, business_date) LEFT JOIN p USING (tenant_id, store_location_id, business_date) LEFT JOIN tr USING (tenant_id, store_location_id, business_date)
    LEFT JOIN l USING (tenant_id, store_location_id, business_date) LEFT JOIN ex USING (tenant_id, store_location_id, business_date) LEFT JOIN dc USING (tenant_id, store_location_id, business_date)
    CROSS JOIN LATERAL (VALUES
      ('NET_SALES_SUMMARY','GROSS_SALES', coalesce(o.gross,0)+coalesce(o.svc,0)),
      ('NET_SALES_SUMMARY','SALES_DISCOUNTS', -coalesce(o.disc,0)),
      ('NET_SALES_SUMMARY','SALES_REFUNDS', -coalesce(o.refunds,0)),
      ('NET_SALES_SUMMARY','NET_SALES', coalesce(o.net,0)+coalesce(o.svc,0)),
      ('NET_SALES_SUMMARY','ITEM_DISCOUNTS', -coalesce(dc.item_disc,0)),
      ('NET_SALES_SUMMARY','CHECK_DISCOUNTS', -coalesce(dc.check_disc,0)),
      ('REVENUE_SUMMARY','NET_SALES', coalesce(o.net,0)+coalesce(o.svc,0)),
      ('REVENUE_SUMMARY','GRATUITY', coalesce(p.grat,0)),
      ('REVENUE_SUMMARY','TAX_AMOUNT', coalesce(o.tax,0)),
      ('REVENUE_SUMMARY','FUNDRAISING_CONTRIBUTIONS', NULL),
      ('REVENUE_SUMMARY','FUNDRAISING_REFUNDS', NULL),
      ('REVENUE_SUMMARY','CASH_ROUNDING', NULL),
      ('REVENUE_SUMMARY','TIPS', coalesce(p.tips,0)),
      ('REVENUE_SUMMARY','DEFERRED_GIFT_CARDS', coalesce(ex.deferred,0)),
      ('REVENUE_SUMMARY','DEFERRED_HOUSE_ACCOUNTS', NULL),
      ('REVENUE_SUMMARY','DEFERRED_OTHER', NULL),
      ('REVENUE_SUMMARY','DEFERRED_TAX', 0),
      ('REVENUE_SUMMARY','PAID_IN_TOTAL', coalesce(p.paid_in,0)),
      ('REVENUE_SUMMARY','TOTAL', coalesce(o.net,0)+coalesce(o.svc,0)+coalesce(p.grat,0)+coalesce(o.tax,0)+coalesce(p.tips,0)+coalesce(p.paid_in,0)),
      ('TIP_SUMMARY','TIPS_COLLECTED', coalesce(p.tips,0)),
      ('TIP_SUMMARY','TIPS_REFUNDED', coalesce(tr.tip_ref,0)),
      ('TIP_SUMMARY','TOTAL_TIPS', coalesce(p.tips,0)-coalesce(tr.tip_ref,0)),
      ('TIP_SUMMARY','TIPS_WITHHELD', -coalesce(l.withheld,0)),
      ('TIP_SUMMARY','TIPS_AFTER_WITHHOLDING', coalesce(p.tips,0)-coalesce(tr.tip_ref,0)-coalesce(l.withheld,0)),
      ('VOID_SUMMARY','VOID_AMOUNT', coalesce(ex.void_amt,0)),
      ('VOID_SUMMARY','VOID_ORDER_COUNT', coalesce(ex.void_orders,0)),
      ('VOID_SUMMARY','VOID_ITEM_COUNT', coalesce(ex.void_items,0)),
      ('DEFERRED_SUMMARY','DEFERRED_GROSS', coalesce(ex.deferred,0)),
      ('DEFERRED_SUMMARY','DEFERRED_DISCOUNTS', 0),
      ('DEFERRED_SUMMARY','DEFERRED_REFUNDS', 0),
      ('DEFERRED_SUMMARY','DEFERRED_NET', coalesce(ex.deferred,0)),
      ('UNPAID_SUMMARY','UNPAID_AMOUNT', coalesce(ex.unpaid,0))
    ) v(section_code, member_code, value)`);
  await exec("DROP TABLE IF EXISTS output.rpt_waterfall_daily");
  await exec(`CREATE TABLE output.rpt_waterfall_daily AS
    SELECT a.tenant_id, a.store_location_id, a.business_date, a.section_code, a.member_code, x.member_label, x.sort_order, a.value, a.run_id, a.as_of_ts, now() AS built_at
    FROM output.agg_waterfall_daily a LEFT JOIN output.panel_members_fixed x ON x.subject='Summary' AND x.section_code=a.section_code AND x.member_code=a.member_code`);

  // ---------- the 8 other panels, section by section ----------
  const have = {};
  for (const r of (await pool.query("select table_name t, column_name c from information_schema.columns where table_schema='output'")).rows) (have[r.t] ??= new Set()).add(r.c);
  const summary = [{ panel: "rpt_waterfall_daily", sections: 6, rows: +(await pool.query("select count(*) n from output.rpt_waterfall_daily")).rows[0].n }];
  for (const [panel, def] of Object.entries(PANELS)) {
    const selects = [];
    for (const s of sections.filter((x) => x.panel_table === panel)) {
      const cfg = SECTIONS[`${panel}/${s.section_code}`];
      if (!cfg) { warn.push(`${panel}/${s.section_code}: no mapping -> skipped`); continue; }
      const fact = s.fact_table;
      if (!have[fact]) { warn.push(`${panel}/${s.section_code}: fact ${fact} missing -> skipped`); continue; }
      if (cfg.dim && !have[cfg.dim]) { warn.push(`${panel}/${s.section_code}: dimension ${cfg.dim} missing -> skipped`); continue; }
      const where = [];
      if (panel === "rpt_payment_panel") where.push("f.row_kind IN ('PAID','REFUND')");
      if (cfg.filter) where.push(cfg.filter);
      if (cfg.skipNull) where.push(`(${cfg.code}) IS NOT NULL`);
      const ms = def.m.map((m) => have[fact].has(m) ? `sum(f.${q(m)})::${INTS.has(m) ? "bigint" : "numeric"} AS ${q(m)}` : (warn.push(`${panel}/${s.section_code}: ${fact}.${m} missing -> NULL`), `NULL::${INTS.has(m) ? "bigint" : "numeric"} AS ${q(m)}`));
      const rank = s.sort_rule === "member_code" ? `m.member_code` : `m.${q(def.net)} DESC NULLS LAST, m.member_code`;
      selects.push(`SELECT m.tenant_id, m.store_location_id, m.business_date, m.section_code, m.member_code, m.member_label,
          coalesce(m.fixed_sort, 1000 + row_number() OVER (PARTITION BY m.tenant_id, m.store_location_id, m.business_date ORDER BY ${rank}))::bigint AS sort_order,
          ${def.m.map((c) => "m." + q(c)).join(", ")}
        FROM (SELECT f.tenant_id, f.store_location_id, f.business_date, ${lit(s.section_code)}::text AS section_code,
                coalesce((${cfg.code})::text, 'UNKNOWN') AS member_code, coalesce(x.member_label, (${cfg.label})::text, 'UNKNOWN') AS member_label, x.sort_order AS fixed_sort, ${ms.join(", ")}
              FROM output.${fact} f ${cfg.dim ? `JOIN output.${cfg.dim} d ON ${cfg.join}` : ""}
              LEFT JOIN output.panel_members_fixed x ON x.subject=${lit(s.subject)} AND x.section_code=${lit(s.section_code)} AND x.member_code=coalesce((${cfg.code})::text, 'UNKNOWN')
              ${where.length ? "WHERE " + where.join(" AND ") : ""}
              GROUP BY f.tenant_id, f.store_location_id, f.business_date, coalesce((${cfg.code})::text, 'UNKNOWN'), coalesce(x.member_label, (${cfg.label})::text, 'UNKNOWN'), x.sort_order) m`);
    }
    await exec(`DROP TABLE IF EXISTS output.${panel}`);
    await exec(`CREATE TABLE output.${panel} AS SELECT u.*, ${RUN} AS run_id, ${ASOF} AS as_of_ts, now() AS built_at FROM (${selects.join("\n UNION ALL \n")}) u`);
    await exec(`CREATE INDEX ON output.${panel} (store_location_id, business_date, section_code)`);
    summary.push({ panel, sections: selects.length, rows: +(await pool.query(`select count(*) n from output.${panel}`)).rows[0].n });
  }
  await exec("CREATE INDEX ON output.rpt_waterfall_daily (store_location_id, business_date, section_code)");
  console.table(summary);
  console.log("seed tables:", Object.entries(seeds).map(([n, s]) => `${n}=${s.rows.length}`).join(", "));
  console.log("warnings:", warn.length); warn.slice(0, 40).forEach((w) => console.log("  -", w));
  await pool.end();
}
main().catch((e) => { console.error("FAIL:", e.message); process.exit(1); });
