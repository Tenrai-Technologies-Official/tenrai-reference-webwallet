import type { PendingPayment, TransactionLifecycle, TransactionStatus } from "@tenrai/sdk";
import type { OpenTransfer } from "@tenrai/sdk/wallet";
import type { Sent } from "./session.tsx";

export interface Arriving {
  transactionId: string;
  atoms: bigint;
  lifecycle: TransactionLifecycle;
  finalizedHeight?: number;
  firstSeen: number;
  seenAt: number;
}

/** A pending response may list the same transaction for several wallet addresses. */
export function pendingAmounts(payments: readonly PendingPayment[]): Map<string, bigint> {
  const transactions = new Map<string, Map<number, bigint>>();
  for (const payment of payments) {
    const outputs = transactions.get(payment.transaction_id) ?? new Map<number, bigint>();
    for (const output of payment.outputs) {
      if (/^[1-9][0-9]{0,38}$/.test(output.amount)) outputs.set(output.output_index, BigInt(output.amount));
    }
    transactions.set(payment.transaction_id, outputs);
  }
  return new Map([...transactions].map(([id, outputs]) => [id, [...outputs.values()].reduce((sum, amount) => sum + amount, 0n)]));
}

export function arrivalStatus(entry: Arriving, status: TransactionStatus | undefined): Arriving {
  if (!status || (entry.lifecycle === "finalized" && status.lifecycle !== "finalized")) return entry;
  const finalizedHeight = status.lifecycle === "finalized" ? status.finalized_cut?.height : undefined;
  return { ...entry, lifecycle: status.lifecycle, ...(finalizedHeight === undefined ? {} : { finalizedHeight }) };
}

export function externalIncoming(entries: readonly Arriving[], indexedHeight: number | undefined, owns: (id: string) => boolean): Arriving[] {
  return entries.filter((entry) => !owns(entry.transactionId) && entry.lifecycle !== "failed" &&
    (entry.lifecycle !== "finalized" || (entry.finalizedHeight !== undefined &&
      (indexedHeight === undefined || entry.finalizedHeight > indexedHeight))));
}

/** The durable artifact survives a missing display-cache row or an unverified final status. */
export function retainedPublicRows(rows: readonly Sent[], retained: readonly OpenTransfer[]): Sent[] {
  const next = new Map(rows.map((entry) => [entry.transactionId, entry]));
  for (const transfer of retained) {
    const prior = next.get(transfer.transactionId);
    next.set(transfer.transactionId, { ...(prior ?? { transactionId: transfer.transactionId, label: "Retained public transaction", atoms: 0n, internal: true,
      sentAt: transfer.sentAt, amountUnknown: true }), validUntil: transfer.validUntil,
      needsReview: transfer.needsReview === true, resendPaused: transfer.resendPaused === true });
  }
  return [...next.values()].sort((a, b) => b.sentAt - a.sentAt);
}
