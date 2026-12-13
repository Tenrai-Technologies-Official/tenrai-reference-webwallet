import type { PublicAmountCursor, PublicLargestCoinPage } from "./public-coin-store.ts";
import type { AddressHistoryPage } from "../types/address.ts";
import type { TransactionView } from "../types/transaction.ts";
export declare function unreadOutputs(page: (after: PublicAmountCursor) => Promise<PublicLargestCoinPage>, known: (id: string) => boolean, active: () => boolean): Promise<import("./public-coin-store.ts").PublicCoin[]>;
interface Source {
    addresses: string[];
    owns(address: string): boolean;
    known(id: string): boolean;
    checked(id: string): void;
    history(address: string, cursor?: string): Promise<AddressHistoryPage>;
    transaction(id: string): Promise<TransactionView>;
    coins?: () => Promise<{
        address: string;
        transactionId: string;
        amount: bigint;
        height: number;
    }[]>;
    active(): boolean;
    pause(): Promise<void>;
}
export declare function recoverFrames(source: Source): AsyncGenerator<{
    transaction: string;
    payload_hex: string;
    sent: boolean;
    inputs: string[];
    to: string;
    height: number;
    time: number | null;
}, void, unknown>;
export {};
