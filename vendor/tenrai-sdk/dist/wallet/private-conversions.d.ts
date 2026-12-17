import type { SendsSealer } from "./private-sends.ts";
/** A private step whose statement lapsed or failed is proven again at most this often. */
export declare const MAX_CONVERSION_ATTEMPTS = 3;
/** A step that could not be prepared or proven waits this long, times its failed attempts, before it tries again. */
export declare const CONVERSION_RETRY_MILLIS = 20000;
/** A transparent payment to this account that splits off exactly the amount and the ENTER fee. */
export interface SplitStep {
    kind: "split";
    state: "signed" | "sent" | "final";
    valueAtoms: string;
    feeAtoms: string;
    transactionId: string;
    outputIndex: number;
    address: string;
    validUntil: number;
}
interface PrivateStepBase {
    digest: string | null;
    attempts: number;
    amountAtoms: string;
    feeAtoms: string;
}
/** An ENTER of exactly `amountAtoms`: of `coins`, or of the output the split before it made when `coins` is empty. */
export interface EnterStep extends PrivateStepBase {
    kind: "enter";
    state: "ready" | "proving" | "sent" | "final";
    to: string | null;
    coins: string[];
}
/** A private payment to this account that splits off a note of exactly `amountAtoms`. */
export interface TransferStep extends PrivateStepBase {
    kind: "transfer";
    state: "ready" | "proving" | "sent" | "final" | "scanned";
    commitments: string[];
    note: number | null;
}
/** An EXIT of exactly `amountAtoms`: of `notes`, or of the note the transfer before it made when `notes` is empty. */
export interface ExitStep extends PrivateStepBase {
    kind: "exit";
    state: "ready" | "proving" | "sent" | "final";
    to: string;
    notes: number[];
}
export type ConversionStep = SplitStep | EnterStep | TransferStep | ExitStep;
export interface PrivateConversion {
    id: string;
    direction: "enter" | "exit";
    amountAtoms: string;
    to: string | null;
    created: number;
    steps: ConversionStep[];
    paused: boolean;
}
export type ConversionStopReason = "split_not_sent" | "split_expired" | "coin_gone" | "note_gone" | "amount_changed" | "failed" | "ended";
export interface ConversionRecord {
    id: string;
    direction: "enter" | "exit";
    amountAtoms: string;
    to: string | null;
    outcome: "done" | "stopped";
    reason: ConversionStopReason | null;
    detail: string | null;
    steps: number;
    finished: number;
    time: number;
}
/** What a conversion waits for when `advance` returns. */
export type ConversionWait = "final_cut" | "scan" | "wallet" | "proof" | "retry" | "paused" | "later" | null;
/** What a conversion reads and does; `PrivateNotes` builds this for its own conversions. */
export interface ConversionWorld {
    now?(): number;
    tip(): number;
    coin(key: string): Promise<{
        amount: bigint;
    } | null>;
    transactionPending(id: string): boolean;
    transactionKnown(id: string): boolean;
    statementState(digest: string): "pending" | "final" | "missing";
    statementStatus(digest: string, kind: string): Promise<"final" | "pooled" | "unknown">;
    notes(): Promise<{
        note: number;
        valueAtoms: bigint;
        noteCommitment: string;
    }[]>;
    refreshNotes?(): void;
    ready(): boolean;
    proving?(): boolean;
    feeAtoms(): bigint;
    ownPrivateAddress(): string;
    prove(kind: "enter" | "transfer" | "exit", params: {
        amountAtoms: bigint;
        to: string | null;
        coins: string[];
        notes: number[];
    }, onProven: (summary: {
        digest: string;
        own_note_commitments: string[];
    }) => Promise<void>): Promise<boolean>;
    settled?(row: ConversionRecord): void;
}
/** Whether a step made what the next one takes. */
export declare function stepFinished(step: ConversionStep): boolean;
/** A conversion: its steps run in order, each from what the one before it made. */
export declare function conversionValue(value: unknown): PrivateConversion;
/** The outputs a step spends: its coins, or the output of the split before it. */
export declare function stepCoins(conversion: PrivateConversion, index: number): string[];
export declare function stepNotes(conversion: PrivateConversion, index: number): number[];
/** Public outputs a conversion keeps from every other spend: an ENTER's coins until its statement holds them. */
export declare function conversionHeldKeys(conversion: PrivateConversion | null): string[];
/** Notes a conversion keeps from every other spend: a split note until its EXIT is on its way. */
export declare function conversionHeldNotes(conversion: PrivateConversion | null): number[];
export declare function currentConversionStep(conversion: PrivateConversion | null): number;
/** Whether a conversion may end now: nothing it sent is still on its way. */
export declare function conversionEndable(conversion: PrivateConversion | null): boolean;
export declare function conversionId(): string;
interface ConversionStore {
    read(name: "conversions"): Promise<Uint8Array | null | undefined>;
    write(name: "conversions", bytes: Uint8Array): Promise<void>;
}
/** Reads a sealed conversion record; null when there is none. */
export declare function readConversions(store: ConversionStore, sealer: Pick<SendsSealer, "openSends">): Promise<{
    active: PrivateConversion | null;
    history: ConversionRecord[];
} | null>;
/**
 * Exact conversions between public coins and private notes. An ENTER has no public change and an EXIT pays whole
 * notes, so an exact amount may need a step before: a public payment to this account that splits off exactly the
 * amount and the fee, or a private payment to itself that does the same with notes. Every step is written down
 * before it is sent, so a reload goes on where it stopped and nothing is sent twice: a split is signed once and its
 * pending copy is the wallet's, and the private steps spend only the exact output the step before made.
 */
export declare class PrivateConversions {
    #private;
    private constructor();
    static open(store: ConversionStore, sealer: SendsSealer, holds?: (id: string, keys: string[]) => void): Promise<PrivateConversions>;
    /** No conversion and nothing to store it in, for private notes built without a store of their own. */
    static none(): PrivateConversions;
    /** The running conversion, a copy. */
    get active(): PrivateConversion | null;
    /** Finished and stopped conversions, newest first. */
    get history(): ConversionRecord[];
    /** Why the last attempt of a step failed, while it waits to try again. */
    get lastError(): string | null;
    heldKeys(): string[];
    heldNotes(): number[];
    close(): void;
    /** Runs `work` alone: every change of a conversion and every step that sends waits for the one before. */
    exclusive<T>(work: () => Promise<T>): Promise<T>;
    /** Starts a conversion; one runs at a time. Call inside `exclusive`. */
    begin(conversion: PrivateConversion): Promise<void>;
    /** Changes one step durably. Call inside `exclusive`. */
    editStep(index: number, edit: (step: ConversionStep, conversion: PrivateConversion) => void): Promise<void>;
    setPaused(paused: boolean): Promise<void>;
    /** Ends the conversion: done, or stopped with what its finished steps made kept. */
    finish(outcome: "done" | "stopped", reason?: ConversionStopReason | null, detail?: string | null): Promise<ConversionRecord | null>;
    /** Moves the running conversion on as far as the world allows; returns what it waits for. */
    advance(world: ConversionWorld): Promise<{
        waiting: ConversionWait;
        done?: ConversionRecord;
        stopped?: ConversionRecord;
    }>;
}
/** What an exact ENTER needs: the coins that hold the amount and the fee exactly, or a split of `split` atoms first. */
export declare function planExactEnter<T extends {
    amount: bigint;
}>(request: {
    coins: T[];
    amountAtoms: bigint;
    feeAtoms: bigint;
    planner(coins: T[]): {
        inputs?: number[];
        rest_atoms?: string;
        problem?: string;
    };
}): {
    coins: T[];
} | {
    split: bigint;
} | {
    problem: "not_enough";
    neededAtoms: bigint;
};
/**
 * What an exact EXIT needs: one or two notes that hold the amount and the fee exactly; or a private payment to this
 * account that splits it off, from two notes; or, with one note, first a small ENTER for the second note it needs.
 */
export declare function planExactExit(request: {
    notes: {
        note: number;
        valueAtoms: bigint;
    }[];
    amountAtoms: bigint;
    exitFeeAtoms: bigint;
    transferFeeAtoms: bigint;
    minimumAtoms: bigint;
}): {
    notes: number[];
} | {
    transfer: bigint;
    topup?: bigint;
} | {
    problem: "not_enough";
    mostAtoms: bigint;
};
export {};
