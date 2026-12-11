import assert from "node:assert/strict";
import test from "node:test";
import { orderActivity } from "../src/wallet/activity-order.ts";
import { arrivalStatus, externalIncoming, pendingAmounts, retainedPublicRows } from "../src/wallet/public-pending.ts";

const ID = "ab".repeat(48);
const retained = { transactionId: ID, wireHex: "0102", validUntil: 40n, sentAt: 7, spends: [], needsReview: true, resendPaused: false };

test("a retained artifact remains visible even when no display-cache payment row survived", () => {
  const rows = retainedPublicRows([], [retained]);
  assert.equal(rows.length, 1); assert.equal(rows[0].transactionId, ID);
  assert.equal(rows[0].amountUnknown, true); assert.equal(rows[0].needsReview, true);
  assert.equal(rows[0].validUntil, 40n); assert.equal(rows[0].label, "Retained public transaction");
});

test("display final/unknown metadata cannot overwrite the authoritative retained review phase", () => {
  const cached = { transactionId: ID, label: "Payment", atoms: -10n, internal: false, sentAt: 1,
    status: { transaction_id: ID, lifecycle: "finalized" }, needsReview: false };
  const rows = retainedPublicRows([cached], [{ ...retained, resendPaused: true }]);
  assert.equal(rows[0].needsReview, true); assert.equal(rows[0].resendPaused, true);
  assert.equal(rows[0].atoms, -10n); assert.equal(rows[0].amountUnknown, undefined);
  assert.equal(cached.needsReview, false, "the cache input was not mutated");
});

test("a committed direct-ACK phase stays distinct from uncertain retained frames", () => {
  const rows = retainedPublicRows([], [{ ...retained, needsReview: false }]);
  assert.equal(rows[0].needsReview, false); assert.equal(rows[0].transactionId, ID);
});

test("an older local compound follows newer activity", () => {
  const compound = { key: "pending-compound", time: 2_700 };
  const received = { key: "received", time: 2_800 };
  const incoming = { key: "incoming", time: 3_500 };
  assert.deepEqual(orderActivity([received], [compound, incoming]), [incoming, received, compound]);
});

test("untimed finalized rows keep their cut order until their time is known", () => {
  const newest = { key: "newest", time: null };
  const older = { key: "older", time: 2_000 };
  const local = [{ key: "pending-b", time: 3_000 }, { key: "pending-a", time: 3_000 }];
  assert.deepEqual(orderActivity([newest, older], local), [newest, local[1], local[0], older]);
  const timed = { ...newest, time: 2_500 };
  assert.deepEqual(orderActivity([timed, older], local), [local[1], local[0], timed, older]);
});

test("incoming amounts count external outpoints once and leave the total after the balance reaches their cut", () => {
  const payments = [
    { transaction_id: ID, address: "a", outputs: [{ output_index: 0, amount: "7" }] },
    { transaction_id: ID, address: "b", outputs: [{ output_index: 1, amount: "5" }] },
    { transaction_id: ID, address: "a", outputs: [{ output_index: 0, amount: "7" }] },
  ];
  assert.deepEqual([...pendingAmounts(payments)], [[ID, 12n]]);
  const entry = { transactionId: ID, atoms: 12n, firstSeen: 1, seenAt: 1, lifecycle: "registered" };
  const finalized = arrivalStatus(entry, { lifecycle: "finalized", finalized_cut: { height: 7 } });
  assert.deepEqual(externalIncoming([finalized], 6, () => false), [finalized]);
  assert.deepEqual(externalIncoming([finalized], 7, () => false), []);
  assert.deepEqual(externalIncoming([entry], 6, () => true), []);
  assert.equal(arrivalStatus(finalized, { lifecycle: "receiving" }).lifecycle, "finalized");
});
