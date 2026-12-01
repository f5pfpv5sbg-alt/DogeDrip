import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const worker = await readFile(new URL("../worker.js", import.meta.url), "utf8");

function section(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

test("withdrawal creation authenticates, rate-limits, verifies CAPTCHA and validates amount and DOGE address", () => {
  const route = section(
    worker,
    'if (path === "/api/withdrawals" && method === "POST")',
    "// USER WITHDRAWAL HISTORY"
  );
  assert.match(route, /await authenticate\(request\)/);
  assert.match(route, /RATE_LIMIT_POLICIES\.withdrawalCreate/);
  assert.match(route, /verifyTurnstileToken\(body\.turnstileToken, request, env, "withdraw"\)/);
  assert.match(route, /Number\.isSafeInteger\(amount\)/);
  assert.match(route, /amount < MIN_WITHDRAWAL_KOINU/);
  assert.match(route, /await isValidDogeAddress\(wallet\)/);
  assert.match(route, /status = 'pending'/);
  assert.match(route, /balance_koinu = balance_koinu - \?/);
  assert.match(route, /'withdrawal'/);
  assert.match(route, /env\.DB\.batch\(\[/);
  assert.doesNotMatch(route, /body\.(?:balance|reward)_koinu/);
});

test("a user cannot open a second pending withdrawal and failed debits cannot create requests", () => {
  const route = section(
    worker,
    'if (path === "/api/withdrawals" && method === "POST")',
    "// USER WITHDRAWAL HISTORY"
  );
  assert.match(route, /WHERE uid = \?\s+AND status = 'pending'/);
  assert.match(route, /AND balance_koinu >= \?/);
  assert.match(route, /AND NOT EXISTS \([\s\S]*?status = 'pending'/);
  assert.match(route, /results\[0\]\.meta\.changes !== 1/);
  assert.match(route, /Withdrawal transaction could not be confirmed/);
});

test("automated FaucetPay payouts remain disabled unless explicitly enabled", () => {
  const route = section(
    worker,
    "const approveMatch = path.match(",
    "// ADMIN: RECONCILE AN UNCERTAIN FAUCETPAY RESULT"
  );
  assert.match(route, /requireAdmin\(user, env\)/);
  assert.match(route, /env\.FAUCETPAY_PAYOUTS_ENABLED !== "true"/);
  assert.match(route, /status = 'processing'[\s\S]*?WHERE id = \?[\s\S]*?AND status = 'pending'/);
  assert.match(route, /status = 'payment_unknown'/);
  assert.match(route, /Check FaucetPay payout history before any retry/);
  assert.match(route, /status = 'paid'[\s\S]*?faucetpay_payout_id = \?/);
});

test("uncertain payout reconciliation requires a verified numeric payout ID or an explicit not-paid resolution", () => {
  const route = section(
    worker,
    "const reconcileMatch = path.match(",
    "// ADMIN: REJECT WITHDRAWAL + REFUND + LEDGER"
  );
  assert.match(route, /resolution === "paid"/);
  assert.ok(route.includes("!/^\\d{1,32}$/.test(payoutId)"));
  assert.match(route, /status IN \('processing', 'payment_unknown'\)/);
  assert.ok(route.includes("status IN ('approved', 'paid')"));
  assert.ok(route.includes("faucetpay_payout_id IS NULL"));
  assert.match(route, /resolution === "not_paid"/);
  assert.match(route, /SET status = 'pending'/);
  assert.doesNotMatch(route, /balance_koinu = balance_koinu \+/);
});

test("admin can reconcile legacy approved withdrawals without payout IDs and stale processing requests", async () => {
  const app = await readFile(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /w\.status === 'approved' && !w\.faucetpayPayoutId/);
  assert.match(app, /w\.status === 'processing' && w\.timestamp !== null && Date\.now\(\) - w\.timestamp > 15 \* 60 \* 1000/);
  assert.match(app, /Legacy approval has no payout ID/);
  assert.match(app, /Legacy paid record has no payout ID/);
  assert.ok(app.includes("w.status === 'paid' && !w.faucetpayPayoutId"));
  assert.match(app, /Processing for over 15 minutes/);
  assert.match(app, /handleAdminReconcile\(w\.id, 'paid'\)/);
  assert.match(app, /handleAdminReconcile\(w\.id, 'not_paid'\)/);
});

test("rejecting a pending withdrawal refunds once and records a refund ledger entry", () => {
  const route = section(
    worker,
    "// ADMIN: REJECT WITHDRAWAL + REFUND + LEDGER",
    "return json({\n    success: false,\n    message: \"Endpoint not found\""
  );
  assert.match(route, /WHERE id = \?[\s\S]*?AND status = 'pending'/);
  assert.match(route, /status = 'rejected'/);
  assert.match(route, /balance_koinu = balance_koinu \+ \(/);
  assert.match(route, /'withdrawal_refund'/);
  assert.match(route, /'withdrawal_refund:' \|\| w\.id/);
  assert.match(route, /results\[0\]\.meta\.changes !== 1/);
});

test("finance audit treats pending, processing, payment_unknown and ambiguous legacy approvals as outstanding liabilities", () => {
  const route = section(
    worker,
    'if (path === "/api/admin/finance/audit" && method === "GET")',
    "\n  }\n\n  return json({\n    success: false,"
  );
  assert.match(route, /const outstandingStatuses = \["pending", "processing", "payment_unknown"\]/);
  assert.match(route, /legacyApprovedOutstanding/);
  assert.match(route, /legacyPaidOutstanding/);
  assert.match(route, /legacyApprovedOutstanding \+ legacyPaidOutstanding/);
  assert.match(route, /outstanding_withdrawals_koinu: outstanding/);
  assert.match(route, /status = 'paid'[\s\S]*faucetpay_payout_id IS NULL/);
  assert.match(route, /status = 'processing'[\s\S]*datetime\(COALESCE\(processed_at, created_at\)\)/);
  assert.match(route, /status = 'payment_unknown'/);
  assert.match(route, /GROUP BY faucetpay_payout_id[\s\S]*HAVING COUNT\(\*\) > 1/);
  assert.match(route, /paid_without_payout_id_count/);
  assert.match(route, /stale_processing_count/);
  assert.match(route, /payment_unknown_count/);
  assert.match(route, /duplicate_payout_id_groups/);
  assert.match(route, /without_debit_ledger_count/);
  assert.match(route, /rejected_without_refund_ledger_count/);
  assert.match(route, /faucet_available_koinu/);
  assert.match(route, /paid_spin_reserve_backed/);
  assert.match(route, /requireAdmin\(user, env\)/);
});

test("FaucetPay subscription callback validates provider transaction IDs as numeric values", () => {
  const callback = section(
    worker,
    "async function handleSubscriptionCallback",
    "// ==========================================\n// MAIN API ROUTES"
  );
  assert.ok(callback.includes("!/^\\d{1,32}$/.test(callbackTransactionId)"));
  assert.ok(callback.includes("!/^\\d{1,32}$/.test(transactionId)"));
});


test("claim history marks legacy claims without request IDs and ledger entries", () => {
  const route = section(
    worker,
    'if (path === "/api/claims" && method === "GET")',
    "// DAILY STREAKS"
  );
  assert.ok(route.includes("AS legacy_unverified"));
  assert.ok(route.includes("c.request_id IS NULL"));
  assert.ok(route.includes("lt.reference_id = CAST(c.id AS TEXT)"));
  assert.ok(route.includes("lt.amount_koinu = c.amount_koinu"));
});


test("FaucetPay admin status reports missing subscription settings without exposing values", () => {
  const route = section(
    worker,
    'if (path === "/api/admin/faucetpay/status" && method === "GET")',
    "// ADMIN: READ FAUCETPAY DOGE BALANCE"
  );
  assert.ok(route.includes("subscription_payments_ready"));
  assert.ok(route.includes("FAUCETPAY_MERCHANT_USERNAME"));
  assert.ok(route.includes("FAUCETPAY_PREMIUM_USDT"));
  assert.ok(route.includes("FAUCETPAY_VIP_USDT"));
  assert.ok(route.includes("subscription_settings"));
  assert.ok(route.includes("validMerchantAmount(premiumAmount)"));
  assert.ok(route.includes("validMerchantAmount(vipAmount)"));
  assert.doesNotMatch(route, /merchant_username:\\s*env\\./);
});


test("faucet claims require an enabled funded reserve and debit it atomically", () => {
  const route = section(
    worker,
    'if (path === "/api/claim" && method === "POST")',
    "// CLAIM HISTORY"
  );
  assert.ok(route.includes("SELECT available_koinu, payouts_enabled"));
  assert.ok(route.includes("Number(faucetReserve.payouts_enabled) !== 1"));
  assert.ok(route.includes("Faucet reserve is insufficient"));
  assert.ok(route.includes("UPDATE faucet_reserve"));
  assert.ok(route.includes("available_koinu = available_koinu - ?"));
  assert.ok(route.includes("AND changes() = 1"));
});

test("wheel paid spins are unavailable whenever wheel payouts are disabled", () => {
  const wheel = section(worker, "const canFreeSpin =", "const canBuy =");
  assert.match(wheel, /const canPaidSpin =\s+payoutsEnabled &&/);
});

test("historical DEMO withdrawals 1 and 2 are excluded from real financial audit mismatches and liabilities", () => {
  const route = section(
    worker,
    'if (path === "/api/admin/finance/audit" && method === "GET")',
    "\n  }\n\n  return json({\n    success: false,"
  );

  const debitStart = route.indexOf("SELECT COUNT(*) AS count, COALESCE(SUM(w.amount_koinu), 0) AS total_koinu");
  const debitCheck = route.slice(debitStart, debitStart + 700);
  const refundStart = route.indexOf("FROM withdrawals w\n        WHERE w.id NOT IN (1, 2)\n          AND w.status = 'rejected'");
  const refundCheck = route.slice(refundStart, refundStart + 500);
  const approvedStart = route.indexOf("WHERE id NOT IN (1, 2)\n          AND status = 'approved'");
  const approvedCheck = route.slice(approvedStart, approvedStart + 180);

  assert.ok(debitCheck.includes("w.id NOT IN (1, 2)"));
  assert.ok(refundCheck.includes("w.id NOT IN (1, 2)"));
  assert.ok(approvedCheck.includes("id NOT IN (1, 2)"));
});

test("launch plan keeps VIP free wheel spins aligned with the configured two-spin allowance", () => {
  const vip = worker.match(/VIP:\s*\{[\s\S]*?free_wheel_spins:\s*(\d+)/);
  assert.ok(vip, "VIP plan configuration must exist");
  assert.equal(Number(vip[1]), 2);
});
