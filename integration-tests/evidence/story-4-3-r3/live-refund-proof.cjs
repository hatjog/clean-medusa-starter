// Wyłącznie sesja główna na gp-test. Ten skrypt CZYTA Stripe i PG; refund wywołuje curl z runbooka.
const {Client} = require('pg');
const fs = require('node:fs');
const path = require('node:path');
const mode = process.argv[2];
const output = process.env.GP_REFUND_EVIDENCE;
const order = process.env.GP_SMOKE_ORDER_ID;
const entitlement = process.env.GP_SMOKE_ENTITLEMENT_ID;
const payment = process.env.GP_SMOKE_PAYMENT_ID;
const piId = process.env.GP_SMOKE_PI_ID;
const delay = () => new Promise(resolve => setTimeout(resolve, 1000));
function assert(ok, message) { if (!ok) throw Object.assign(new Error(message), {safeReason: message}); }
function minor(value) {
  assert(typeof value !== 'number' || Number.isSafeInteger(value), 'Unsafe minor amount');
  const match = /^(\d+)(?:\.0+)?$/.exec(String(value));
  assert(match, 'Non-integer minor amount');
  return BigInt(match[1]);
}

async function preflight(db) {
  const key = process.env.GP_SMOKE_STRIPE_TEST_KEY || '';
  assert(/^(sk|rk)_test_/.test(key), 'Stripe test key required');
  const Stripe = require('stripe');
  const pi = await new Stripe(key).paymentIntents.retrieve(piId);
  assert(!pi.livemode && pi.status === 'succeeded' && pi.amount_received > 0, 'Captured TEST payment required');
  const rows = (await db.query(`SELECT e.state, v.status,
    coalesce(o.metadata->'gp'->>'market_id', o.metadata->>'market_id',
      p.metadata->>'market_id', ps.metadata->>'market_id') AS market_id,
    coalesce(p.data->>'id', p.data->>'payment_intent',
      ps.data->>'id', ps.data->>'payment_intent') AS pi,
    p.captured_at, p.canceled_at,
    (SELECT count(*)::int FROM refund r WHERE r.payment_id=p.id AND r.deleted_at IS NULL) AS refunds,
    (SELECT count(*)::int FROM domain_event_outbox b
      WHERE b.envelope->'payload'->>'order_id'=o.id
      AND b.event_type='gp.payments.payment_refunded.v1') AS previous_envelopes
    FROM payment p
    JOIN order_payment_collection opc ON opc.payment_collection_id=p.payment_collection_id
      AND opc.deleted_at IS NULL
    JOIN "order" o ON o.id=opc.order_id AND o.deleted_at IS NULL
    JOIN entitlement_instance e ON e.order_id=o.id
    JOIN voucher v ON v.code=e.policy_snapshot->>'voucher_code'
    LEFT JOIN payment_session ps ON ps.id=p.payment_session_id AND ps.deleted_at IS NULL
    WHERE p.id=$1 AND o.id=$2 AND e.id=$3 AND p.deleted_at IS NULL
    AND e.market_id='bonbeauty' AND v.market_id='bonbeauty'`, [payment, order, entitlement])).rows;
  const row = rows[0];
  assert(rows.length === 1 && row.pi === piId && row.market_id === 'bonbeauty'
    && row.state === 'ACTIVE' && row.status === 'idle' && row.captured_at
    && !row.canceled_at && row.refunds === 0 && row.previous_envelopes === 0,
    'Fresh captured checkout with matching payment/order/entitlement required');
  fs.writeFileSync(path.join(output, 'preflight.json'), JSON.stringify({
    payment, order, entitlement, pi: piId, livemode: false, initial_state: row.state,
    initial_code_status: row.status, started_at: new Date().toISOString(),
    expected_refund_amount_minor: pi.amount_received, expected_currency: pi.currency.toUpperCase(),
  }, null, 2) + '\n');
  console.log('PASS: Stripe TEST + payment/order/entitlement bridge + initial state');
}

async function snapshot(db) {
  const preflight = JSON.parse(fs.readFileSync(path.join(output, 'preflight.json'), 'utf8'));
  let value;
  for (let attempt = 0; attempt < 30; attempt++) {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const ent = (await db.query(`SELECT id, state, market_id, xmin::text AS tx,
      policy_snapshot->>'voucher_code' AS voucher_code FROM entitlement_instance
      WHERE id=$1 AND order_id=$2`, [entitlement, order])).rows;
    const code = ent.length ? (await db.query(
      'SELECT status, xmin::text AS tx FROM voucher WHERE code=$1', [ent[0].voucher_code])).rows : [];
    const outbox = (await db.query(`SELECT outbox_id, event_type, instance_id, market_id,
      delivery_state, xmin::text AS tx, envelope FROM domain_event_outbox
      WHERE envelope->'payload'->>'order_id'=$1
      AND event_type='gp.payments.payment_refunded.v1' ORDER BY append_seq`, [order])).rows;
    const eventId = outbox[0]?.envelope?.causation_id?.replace(/^stripe:webhook:/, '');
    const audit = eventId ? (await db.query(`SELECT event_id,
      envelope->'revoked_entitlement_ids' AS revoked, xmin::text AS tx
      FROM webhook_event_processed WHERE provider='stripe' AND event_id=$1`, [eventId])).rows : [];
    const refunds = (await db.query(`SELECT id, amount::text AS amount_minor FROM refund
      WHERE payment_id=$1 AND deleted_at IS NULL`, [payment])).rows;
    await db.query('COMMIT');
    // Kod vouchera jest tokenem realizacji: użyty tylko w pamięci, bez evidence.
    value = {ent: ent.map(({voucher_code, ...safe}) => safe), code, outbox, audit, refunds};
    if (ent[0]?.state === 'REFUNDED' && outbox.length) break;
    await delay();
  }
  fs.writeFileSync(path.join(output, 'snapshot.json'), JSON.stringify(value, null, 2) + '\n');
  assert(value.ent[0]?.state === 'REFUNDED' && value.code[0]?.status === 'refunded'
    && value.outbox.length === 1 && value.audit.length === 1, 'Refund mutation/audit/outbox missing');
  const row = value.outbox[0];
  assert(row.instance_id === 'gp-test' && row.market_id === 'bonbeauty'
    && row.envelope.payload.revoked_entitlement_ids.includes(entitlement)
    && value.audit[0].revoked.includes(entitlement), 'Refund scope/revocation mismatch');
  assert(row.envelope.payload.payment_id === payment && row.envelope.payload.order_id === order
    && row.envelope.payload.provider_payment_id === piId
    && row.envelope.payload.currency === preflight.expected_currency, 'Refund payment/PI/order/currency mismatch');
  assert(value.refunds.length === 1
    && minor(row.envelope.payload.refund_amount_minor) > 0n
    && minor(row.envelope.payload.refund_amount_minor) === minor(value.refunds[0].amount_minor)
    && minor(value.refunds[0].amount_minor) === minor(preflight.expected_refund_amount_minor),
    'Refund envelope amount differs from native refund or Stripe captured amount');
  assert(['pending', 'delivered'].includes(row.delivery_state), 'Refund delivery failed');
  if (row.delivery_state === 'pending') {
    assert(new Set([value.ent[0].tx, value.code[0].tx, value.audit[0].tx, row.tx]).size === 1,
      'Refund writes do not share one transaction');
    console.log('PASS: same transaction + outbox pending');
  } else {
    console.log('Mutation PASS; pending/xmin NOT_MEASURED: relay already updated row');
  }
}

async function delivered(db) {
  const saved = JSON.parse(fs.readFileSync(path.join(output, 'snapshot.json'), 'utf8'));
  const expected = saved.outbox[0].outbox_id;
  let rows;
  for (let attempt = 0; attempt < 90; attempt++) {
    rows = (await db.query(`SELECT outbox_id, event_type, instance_id, market_id,
      delivery_state, delivered_at FROM domain_event_outbox WHERE outbox_id=$1`, [expected])).rows;
    if (rows[0]?.delivery_state === 'delivered' || rows[0]?.delivery_state === 'dead_lettered') break;
    await delay();
  }
  fs.writeFileSync(path.join(output, 'relay-delivered.json'), JSON.stringify(rows, null, 2) + '\n');
  assert(rows.length === 1 && rows[0].outbox_id === expected
    && rows[0].delivery_state === 'delivered' && rows[0].delivered_at,
    'Expected outbox row was not delivered within 90 seconds');
  console.log('PASS: expected outbox_id delivered');
}

(async () => {
  assert(['preflight', 'snapshot', 'delivered'].includes(mode), 'Unknown proof mode');
  assert(output && path.isAbsolute(output) && order && entitlement && payment && piId,
    'Explicit identifiers and absolute GP_REFUND_EVIDENCE required');
  assert(process.env.GP_INSTANCE_ID === 'gp-test'
    && new URL(process.env.DATABASE_URL).pathname === '/gp_mercur_test', 'gp-test live database required');
  const db = new Client({connectionString: process.env.DATABASE_URL});
  await db.connect();
  try { await ({preflight, snapshot, delivered}[mode])(db); }
  finally { await db.end(); }
})().catch(error => {
  // Nie wypisuj szczegółów SDK/bazy: mogą zawierać URI lub sekrety płatności.
  console.error(error.safeReason || 'Refund proof failed; inspect sanitized evidence and preconditions');
  process.exitCode = 1;
});
