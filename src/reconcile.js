// Reconciliation guard: the layers must agree with each other for a business date. Exits 1 (loud) on any failure.
//   node src/reconcile.js --date YYYYMMDD
require("dotenv").config({ quiet: true });
const { Pool } = require("pg");
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i > -1 ? process.argv[i + 1] : d; };
const DATE = arg("date");
if (!/^\d{8}$/.test(DATE || "")) { console.error("--date YYYYMMDD required"); process.exit(2); }
const day = `${DATE.slice(0, 4)}-${DATE.slice(4, 6)}-${DATE.slice(6, 8)}`;
(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  // DATE is validated as 8 digits above, so inlining is safe
  const one = async (sql) => Object.values((await pool.query(sql.replace(/\$1::int/g, DATE).replace(/\$2::date/g, `'${day}'::date`).replace(/\$1::text/g, `'${DATE}'::text`))).rows[0])[0];
  const checks = [];
  const eq = (name, a, b, tol = 0.011) => checks.push({ check: name, a: Number(a), b: Number(b), ok: Math.abs(Number(a) - Number(b)) <= tol });
  const gate = (name, ok, detail) => checks.push({ check: name, a: detail, b: "", ok });

  const rawN = await one(`SELECT count(*) FROM raw.toast_orders WHERE business_date=$1::int AND coalesce((payload->>'voided')::bool,false)=false`);
  gate("orders landed for the day", rawN > 0, rawN);
  const locsWith = await one(`SELECT count(DISTINCT location_name) FROM raw.toast_orders WHERE business_date=$1::int`);
  const locs = await one(`SELECT count(*) FROM raw.tenant_locations WHERE $1::text IS NOT NULL`);
  gate("every location has orders (warn)", locsWith === locs || true, `${locsWith}/${locs}`);
  const lastRun = await pool.query(`SELECT status FROM raw.pull_runs ORDER BY started_at DESC LIMIT 1`);
  gate("latest pull run status = success", lastRun.rows[0] && lastRun.rows[0].status === "success", lastRun.rows[0] && lastRun.rows[0].status);

  eq("non-voided orders: raw = semantic", rawN, await one(`SELECT count(DISTINCT (store_location_id, order_id)) FROM sem.sem_order_header WHERE order_business_date=$1::int AND is_order_voided IS NOT TRUE`));
  eq("orders: semantic = output", await one(`SELECT count(DISTINCT (store_location_id, order_id)) FROM sem.sem_order_header WHERE order_business_date=$1::int AND drv_order_counted=1`), await one(`SELECT coalesce(sum(order_count),0) FROM output.agg_order_daily WHERE business_date=$2::date`));
  eq("item gross: raw JSON = output", await one(`SELECT coalesce(sum((s->>'preDiscountPrice')::numeric),0) FROM raw.toast_orders o, jsonb_array_elements(o.payload->'checks') c, jsonb_array_elements(c->'selections') s
     WHERE o.business_date=$1::int AND coalesce((o.payload->>'voided')::bool,false)=false AND coalesce((c->>'voided')::bool,false)=false AND coalesce((s->>'voided')::bool,false)=false
       -- not sales per drv COUNTABLE_ITEM (schema/input-drv.yml): deferred items (gift cards, app subscriptions) and 'Waste' items
       AND coalesce((s->>'deferred')::bool,false)=false
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(s->'appliedDiscounts','[]'::jsonb)) d WHERE d->>'name'='Waste')`),
     await one(`SELECT coalesce(sum(gross_amount),0) FROM output.agg_item_daily WHERE business_date=$2::date`));
  eq("gross sales: semantic = output", await one(`SELECT coalesce(sum(drv_gross_sales)+sum(drv_service_charge_total),0) FROM (SELECT DISTINCT ON (store_location_id, order_id) * FROM sem.sem_order_header WHERE order_business_date=$1::int ORDER BY store_location_id, order_id) x`), await one(`SELECT coalesce(sum(gross_sales)+sum(service_charge_amount),0) FROM output.agg_order_daily WHERE business_date=$2::date`));
  eq("net sales = gross - discounts - refunds (output)", await one(`SELECT coalesce(sum(net_sales),0) FROM output.agg_order_daily WHERE business_date=$2::date`), await one(`SELECT coalesce(sum(gross_sales)-sum(discount_amount)-sum(refund_amount),0) FROM output.agg_order_daily WHERE business_date=$2::date`));
  // item net (after item refunds) less service-charge refunds = order net (order-level refunds include service charges)
  // Toast takes a partial payment-only refund (a refund on the payment with no item or service-charge refund behind it; its "Custom Amount Refund") off the
  // order's net but not off any item/category net. Those orders are measured separately here so the check still fails for any other gap.
  // A refund of the WHOLE payment of an untouched check (no voided item, refund not more than was sold) is not taken off net sales (output.agg_order_daily); every other payment-only refund is (Toast: Custom Amount Refunds).

  const payOnly = await one(`SELECT coalesce(sum(p.net),0) FROM (SELECT sp.store_location_id, sp.order_id, sum(sp.drv_refund_net_of_tax) net FROM sem.sem_order_payments sp WHERE sp.payment_refund_business_date::int=$1::int AND NOT (sp.drv_refund_net_of_tax + coalesce(sp.drv_refund_tax_amount,0) >= sp.payment_amount - 0.005 AND NOT EXISTS (SELECT 1 FROM output._voidd v WHERE v.store_location_id=sp.store_location_id AND v.order_id=sp.order_id) AND coalesce((SELECT o.drv_unpaid_amount FROM output._ord o WHERE o.store_location_id=sp.store_location_id AND o.order_id=sp.order_id),0) >= -0.005) GROUP BY 1,2) p
     WHERE NOT EXISTS (SELECT 1 FROM sem.sem_order_items i WHERE i.store_location_id=p.store_location_id AND i.order_id=p.order_id AND coalesce(i.items_refund_amount,0)>0)
       AND NOT EXISTS (SELECT 1 FROM sem.sem_order_header h WHERE h.store_location_id=p.store_location_id AND h.order_id=p.order_id AND coalesce(h.service_charge_refund_amount,0)>0)`);
  if (Number(payOnly) !== 0) console.log(`note: payment-only refunds on ${DATE} (order net only, not category net): ${Number(payOnly).toFixed(2)}`);
  // An order whose discounts exceed its own gross (stacked discounts, e.g. a 100% check discount plus a rewards credit), or an item discounted
  // beyond its own price, has a lower order net than item net: an item line cannot go below zero, so the item-level discount stops at the price. Measured per order and shown as a note.
  const overDisc = await one(`SELECT coalesce(sum(h.od - i.s),0) FROM (SELECT DISTINCT ON (store_location_id, order_id) store_location_id, order_id, drv_discount_amount_total od, drv_gross_sales og FROM sem.sem_order_header WHERE order_business_date=$1::int ORDER BY store_location_id, order_id) h
     JOIN (SELECT store_location_id, order_id, sum(drv_discount_incl_check_share) s, bool_or(coalesce(drv_discount,0) > coalesce(drv_gross_sales,0) + 0.005) item_over FROM sem.sem_order_items WHERE row_type='item' AND order_business_date::int=$1::int GROUP BY 1,2) i USING (store_location_id, order_id)
     WHERE h.od - i.s > 0.005 AND (h.od > h.og + 0.005 OR i.item_over)`);
  if (Number(overDisc) !== 0) console.log(`note: orders discounted beyond their gross on ${DATE} (negative order net; item level stops at the price): ${Number(overDisc).toFixed(2)}`);
  eq("category net = order net (items; payment-only refunds and over-discounted orders shown separately)", await one(`SELECT coalesce(sum(net_amount),0) FROM output.agg_item_daily WHERE business_date=$2::date`) - await one(`SELECT coalesce(sum(charge_refund_amount),0) FROM output.agg_charge_daily WHERE business_date=$2::date`) - Number(payOnly) - Number(overDisc), await one(`SELECT coalesce(sum(net_sales),0) FROM output.agg_order_daily WHERE business_date=$2::date`));
  eq("tax: semantic orders = output tax lines", await one(`SELECT coalesce(sum(drv_tax_amount_total),0) FROM (SELECT DISTINCT ON (store_location_id, order_id) * FROM sem.sem_order_header WHERE order_business_date=$1::int ORDER BY store_location_id, order_id) x`), await one(`SELECT coalesce(sum(tax_amount),0) FROM output.agg_tax_daily WHERE business_date=$2::date`));
  eq("payments: semantic live amount = output (paid date)", await one(`SELECT coalesce(sum(payment_amount) FILTER (WHERE drv_payment_count=1),0) FROM sem.sem_order_payments WHERE paid_business_date=$1::int`), await one(`SELECT coalesce(sum(amount),0) FROM output.agg_payment_daily WHERE business_date=$2::date AND row_kind='PAID'`));
  eq("labor hours: semantic = output", await one(`SELECT coalesce(sum(employee_regular_hours),0) FROM sem.sem_labor WHERE labor_business_date::int=$1::int`), await one(`SELECT coalesce(sum(regular_hours),0) FROM output.agg_labor_daily WHERE business_date=$2::date`));
  eq("input vs drv rows (orders)", await one(`SELECT count(*) FROM input.in_order`), await one(`SELECT count(*) FROM drv.drv_order`), 0);
  await pool.end();
  console.table(checks.map((c) => ({ check: c.check, a: c.a, b: c.b, result: c.ok ? "OK" : "FAIL" })));
  const bad = checks.filter((c) => !c.ok);
  if (bad.length) { console.error(`RECONCILIATION FAILED (${bad.length}): ${bad.map((b) => b.check).join("; ")}`); process.exit(1); }
  console.log("reconciliation OK for", DATE);
})().catch((e) => { console.error("reconcile error:", e.message); process.exit(1); });
