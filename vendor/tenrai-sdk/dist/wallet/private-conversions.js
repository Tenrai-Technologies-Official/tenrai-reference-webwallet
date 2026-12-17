import { TenraiWalletError } from "../errors.js";
const HASH = /^[0-9a-f]{96}$/;
const ID = /^[0-9a-f]{32}$/;
const OUTPOINT = /^([0-9a-f]{96}):(0|[1-9][0-9]{0,9})$/;
const MAX_BYTES = 256 * 1024;
const HISTORY_KEPT = 10;
/** A private step whose statement lapsed or failed is proven again at most this often. */
export const MAX_CONVERSION_ATTEMPTS = 3;
/** A signed split that no cut ran within its validity, and this many cuts more, ran nowhere. */
const SPLIT_GRACE_CUTS = 12;
/** A step that could not be prepared or proven waits this long, times its failed attempts, before it tries again. */
export const CONVERSION_RETRY_MILLIS = 20_000;
const STATES = {
    split: ["signed", "sent", "final"],
    enter: ["ready", "proving", "sent", "final"],
    transfer: ["ready", "proving", "sent", "final", "scanned"],
    exit: ["ready", "proving", "sent", "final"],
};
const STOP_REASONS = new Set(["split_not_sent", "split_expired", "coin_gone", "note_gone", "amount_changed", "failed", "ended"]);
function damaged() { throw new TenraiWalletError("the stored private conversion is damaged; restore an intact copy before spending", "invalid"); }
function object(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        damaged();
    return value;
}
function integer(value, minimum = 0) { if (!Number.isSafeInteger(value) || value < minimum)
    damaged(); return value; }
function amount(value) {
    if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,38})$/.test(value) || BigInt(value) >= 1n << 128n)
        damaged();
    return value;
}
function positive(value) { if (BigInt(amount(value)) <= 0n)
    damaged(); return value; }
function hash(value) { if (typeof value !== "string" || !HASH.test(value))
    damaged(); return value; }
function outpoint(value) {
    const match = typeof value === "string" ? OUTPOINT.exec(value) : null;
    if (!match || BigInt(match[2]) > 0xffffffffn)
        damaged();
    return value;
}
function address(value) { if (typeof value !== "string" || !value.length || value.length > 8192)
    damaged(); return value; }
function optionalAddress(value) { return value === null ? null : address(value); }
function list(value, maximum, read) {
    if (!Array.isArray(value) || value.length > maximum)
        damaged();
    return value.map(read);
}
function state(kind, value) {
    if (typeof value !== "string" || !STATES[kind].includes(value))
        damaged();
    return value;
}
function stepRecord(value) {
    const item = object(value);
    const kind = item.kind;
    if (kind !== "split" && kind !== "enter" && kind !== "transfer" && kind !== "exit")
        damaged();
    if (kind === "split") {
        return { kind, state: state(kind, item.state), valueAtoms: positive(item.valueAtoms), feeAtoms: amount(item.feeAtoms),
            transactionId: hash(item.transactionId), outputIndex: integer(item.outputIndex), address: address(item.address), validUntil: integer(item.validUntil) };
    }
    const current = state(kind, item.state);
    const digest = item.digest === null ? null : hash(item.digest);
    if ((current === "ready" || current === "proving") !== (digest === null))
        damaged();
    const attempts = integer(item.attempts);
    if (attempts > MAX_CONVERSION_ATTEMPTS)
        damaged();
    const base = { digest, attempts, amountAtoms: positive(item.amountAtoms), feeAtoms: amount(item.feeAtoms) };
    if (kind === "enter") {
        const coins = list(item.coins, 8, outpoint);
        if (new Set(coins).size !== coins.length)
            damaged();
        return { kind, state: current, ...base, to: optionalAddress(item.to), coins };
    }
    if (kind === "transfer") {
        const commitments = list(item.commitments, 2, hash);
        if ((digest === null) !== (commitments.length === 0))
            damaged();
        const note = item.note === null ? null : integer(item.note);
        if ((current === "scanned") !== (note !== null))
            damaged();
        return { kind, state: current, ...base, commitments, note };
    }
    const notes = list(item.notes, 2, (leaf) => integer(leaf));
    if (new Set(notes).size !== notes.length)
        damaged();
    return { kind, state: current, ...base, to: address(item.to), notes };
}
/** Whether a step made what the next one takes. */
export function stepFinished(step) {
    return step.kind === "transfer" ? step.state === "scanned" : step.state === "final";
}
function stateBefore(step) { return step.kind === "split" ? "signed" : "ready"; }
/** A conversion: its steps run in order, each from what the one before it made. */
export function conversionValue(value) {
    const item = object(value);
    if (typeof item.id !== "string" || !ID.test(item.id) || (item.direction !== "enter" && item.direction !== "exit"))
        damaged();
    const steps = list(item.steps, 4, stepRecord);
    if (!steps.length)
        damaged();
    const kinds = steps.map((step) => step.kind).join(",");
    const shapes = item.direction === "enter" ? ["enter", "split,enter"] : ["exit", "transfer,exit", "enter,transfer,exit", "split,enter,transfer,exit"];
    if (!shapes.includes(kinds))
        damaged();
    for (let index = 1; index < steps.length; index += 1) {
        const step = steps[index];
        const before = steps[index - 1];
        if (step.kind === "enter" && before.kind === "split" && step.coins.length)
            damaged();
        if (step.kind === "exit" && before.kind === "transfer" && step.notes.length)
            damaged();
        if (!stepFinished(before) && step.state !== stateBefore(step))
            damaged();
    }
    const first = steps[0];
    if (first.kind === "enter" && !first.coins.length)
        damaged();
    if (first.kind === "exit" && !first.notes.length)
        damaged();
    if (item.paused !== undefined && typeof item.paused !== "boolean")
        damaged();
    return { id: item.id, direction: item.direction, amountAtoms: positive(item.amountAtoms), to: optionalAddress(item.to),
        created: integer(item.created), steps, paused: item.paused === true };
}
function historyValue(value) {
    const item = object(value);
    if (typeof item.id !== "string" || !ID.test(item.id) || (item.direction !== "enter" && item.direction !== "exit"))
        damaged();
    if (item.outcome !== "done" && item.outcome !== "stopped")
        damaged();
    if (item.reason !== null && (typeof item.reason !== "string" || !STOP_REASONS.has(item.reason)))
        damaged();
    if (item.detail !== null && (typeof item.detail !== "string" || item.detail.length > 512))
        damaged();
    return { id: item.id, direction: item.direction, amountAtoms: positive(item.amountAtoms), to: optionalAddress(item.to), outcome: item.outcome,
        reason: item.reason, detail: item.detail, steps: integer(item.steps, 1),
        finished: integer(item.finished), time: integer(item.time) };
}
function savedConversions(value) {
    const item = object(value);
    if (item.version !== 1)
        damaged();
    return { active: item.active === null ? null : conversionValue(item.active), history: list(item.history, HISTORY_KEPT, historyValue) };
}
/** The outputs a step spends: its coins, or the output of the split before it. */
export function stepCoins(conversion, index) {
    const step = conversion.steps[index];
    if (step.kind !== "enter")
        return [];
    if (step.coins.length)
        return [...step.coins];
    const split = conversion.steps[index - 1];
    return [`${split.transactionId}:${split.outputIndex}`];
}
export function stepNotes(conversion, index) {
    const step = conversion.steps[index];
    if (step.kind !== "exit")
        return [];
    if (step.notes.length)
        return [...step.notes];
    return [conversion.steps[index - 1].note];
}
/** Public outputs a conversion keeps from every other spend: an ENTER's coins until its statement holds them. */
export function conversionHeldKeys(conversion) {
    if (!conversion)
        return [];
    const held = [];
    conversion.steps.forEach((step, index) => {
        if (step.kind === "enter" && (step.state === "ready" || step.state === "proving"))
            held.push(...stepCoins(conversion, index));
    });
    return held;
}
/** Notes a conversion keeps from every other spend: a split note until its EXIT is on its way. */
export function conversionHeldNotes(conversion) {
    if (!conversion)
        return [];
    const held = [];
    conversion.steps.forEach((step, index) => {
        if (step.kind === "exit" && (step.state === "ready" || step.state === "proving") && !step.notes.length) {
            const note = conversion.steps[index - 1].note;
            if (note !== null)
                held.push(note);
        }
    });
    return held;
}
export function currentConversionStep(conversion) {
    return conversion ? conversion.steps.findIndex((step) => !stepFinished(step)) : -1;
}
/** Whether a conversion may end now: nothing it sent is still on its way. */
export function conversionEndable(conversion) {
    if (!conversion)
        return false;
    const index = currentConversionStep(conversion);
    if (index < 0)
        return false;
    const step = conversion.steps[index];
    if (step.kind === "split")
        return false;
    return step.state === "ready" || (step.kind === "transfer" && step.state === "final");
}
export function conversionId() {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
/** Reads a sealed conversion record; null when there is none. */
export async function readConversions(store, sealer) {
    const sealed = await store.read("conversions");
    if (sealed === null || sealed === undefined)
        return null;
    const plain = sealer.openSends(sealed);
    try {
        if (!(plain instanceof Uint8Array) || plain.byteLength > MAX_BYTES)
            damaged();
        let parsed;
        try {
            parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
        }
        catch {
            damaged();
        }
        return savedConversions(parsed);
    }
    finally {
        if (plain instanceof Uint8Array)
            plain.fill(0);
    }
}
/**
 * Exact conversions between public coins and private notes. An ENTER has no public change and an EXIT pays whole
 * notes, so an exact amount may need a step before: a public payment to this account that splits off exactly the
 * amount and the fee, or a private payment to itself that does the same with notes. Every step is written down
 * before it is sent, so a reload goes on where it stopped and nothing is sent twice: a split is signed once and its
 * pending copy is the wallet's, and the private steps spend only the exact output the step before made.
 */
export class PrivateConversions {
    #store;
    #sealer;
    #holds;
    #active = null;
    #history = [];
    #lock = Promise.resolve();
    #uncertain = false;
    #closed = false;
    #retryAt = 0;
    #lastError = null;
    constructor(store, sealer, holds) {
        this.#store = store;
        this.#sealer = sealer;
        this.#holds = holds;
    }
    static async open(store, sealer, holds = () => { }) {
        const conversions = new PrivateConversions(store, sealer, holds);
        const saved = await readConversions(store, sealer);
        if (saved) {
            conversions.#active = saved.active;
            conversions.#history = saved.history;
        }
        conversions.#publishHolds();
        return conversions;
    }
    /** No conversion and nothing to store it in, for private notes built without a store of their own. */
    static none() {
        const refuse = async () => { throw new TenraiWalletError("this private scan keeps no conversions", "rejected"); };
        return new PrivateConversions({ read: async () => null, write: refuse }, { sealSends: (bytes) => bytes.slice(), openSends: (bytes) => bytes.slice() }, () => { });
    }
    /** The running conversion, a copy. */
    get active() { return this.#active ? structuredClone(this.#active) : null; }
    /** Finished and stopped conversions, newest first. */
    get history() { return this.#history.map((row) => ({ ...row })); }
    /** Why the last attempt of a step failed, while it waits to try again. */
    get lastError() { return this.#lastError; }
    heldKeys() { return conversionHeldKeys(this.#active); }
    heldNotes() { return conversionHeldNotes(this.#active); }
    close() { this.#closed = true; }
    #assertOpen() {
        if (this.#uncertain)
            throw new TenraiWalletError("the private conversion write outcome is unknown; reopen the private store before spending", "rejected");
        if (this.#closed)
            throw new TenraiWalletError("the private conversions are closed", "rejected");
    }
    #publishHolds() {
        if (this.#active)
            this.#holds(`conversion-${this.#active.id}`, conversionHeldKeys(this.#active));
    }
    /** Runs `work` alone: every change of a conversion and every step that sends waits for the one before. */
    exclusive(work) {
        const run = this.#lock.then(() => { this.#assertOpen(); return work(); });
        this.#lock = run.then(() => { }, () => { });
        return run;
    }
    async #write(next) {
        this.#assertOpen();
        // Checked before it is written: a state this class would refuse to read again is never stored.
        const active = next.active === null ? null : conversionValue(structuredClone(next.active));
        const history = next.history.map(historyValue);
        const plain = new TextEncoder().encode(JSON.stringify({ version: 1, active, history }));
        let sealed;
        try {
            if (plain.byteLength > MAX_BYTES)
                throw new TenraiWalletError("the private conversion record exceeds its storage limit", "rejected");
            sealed = this.#sealer.sealSends(plain).slice();
        }
        finally {
            plain.fill(0);
        }
        this.#assertOpen();
        try {
            await this.#store.write("conversions", sealed);
        }
        catch (error) {
            this.#uncertain = true;
            throw error;
        }
        const before = this.#active;
        this.#active = active;
        this.#history = history;
        if (before && (!this.#active || this.#active.id !== before.id))
            this.#holds(`conversion-${before.id}`, []);
        this.#publishHolds();
    }
    /** Starts a conversion; one runs at a time. Call inside `exclusive`. */
    async begin(conversion) {
        const checked = conversionValue(structuredClone(conversion));
        if (this.#active)
            throw new TenraiWalletError("another private conversion is still running", "rejected");
        await this.#write({ active: checked, history: this.#history });
    }
    /** Changes one step durably. Call inside `exclusive`. */
    async editStep(index, edit) {
        if (!this.#active)
            throw new TenraiWalletError("no private conversion is running", "rejected");
        const draft = structuredClone(this.#active);
        edit(draft.steps[index], draft);
        await this.#write({ active: draft, history: this.#history });
    }
    async setPaused(paused) {
        if (!this.#active)
            return;
        if (!paused)
            this.#retryAt = 0;
        await this.#write({ active: { ...structuredClone(this.#active), paused }, history: this.#history });
    }
    /** Ends the conversion: done, or stopped with what its finished steps made kept. */
    async finish(outcome, reason = null, detail = null) {
        const conversion = this.#active;
        if (!conversion)
            return null;
        const row = {
            id: conversion.id, direction: conversion.direction, amountAtoms: conversion.amountAtoms, to: conversion.to,
            outcome, reason, detail: detail === null ? null : detail.slice(0, 512), steps: conversion.steps.length,
            finished: conversion.steps.filter(stepFinished).length, time: Date.now(),
        };
        await this.#write({ active: null, history: [row, ...this.#history].slice(0, HISTORY_KEPT) });
        return row;
    }
    /** Moves the running conversion on as far as the world allows; returns what it waits for. */
    advance(world) {
        return this.exclusive(() => this.#advanceOwned(world));
    }
    async #advanceOwned(world) {
        for (let rounds = 0; rounds < 8; rounds += 1) {
            const conversion = this.#active;
            if (!conversion)
                return { waiting: null };
            const index = currentConversionStep(conversion);
            if (index < 0) {
                const row = await this.finish("done");
                if (row)
                    world.settled?.(row);
                return row ? { waiting: null, done: row } : { waiting: null };
            }
            const result = await this.#advanceStep(world, conversion, index, conversion.steps[index]);
            if (result === "stopped")
                return { waiting: null, stopped: this.#history[0] };
            if (result !== "moved")
                return { waiting: result };
        }
        return { waiting: "later" };
    }
    async #stop(world, reason, detail = null) {
        const row = await this.finish("stopped", reason, detail);
        if (row)
            world.settled?.(row);
        return "stopped";
    }
    async #advanceStep(world, conversion, index, step) {
        if (step.kind === "split")
            return this.#advanceSplit(world, index, step);
        if (step.state === "proving") {
            // The digest is written before a statement goes out, so a step still proving sent nothing yet.
            if (world.proving?.())
                return "proof";
            await this.editStep(index, (draft) => { draft.state = "ready"; });
            return "moved";
        }
        if (step.state === "sent")
            return this.#advanceSent(world, index, step);
        if (step.kind === "transfer" && step.state === "final")
            return this.#findSplitNote(world, index, step);
        if (conversion.paused)
            return "paused";
        return this.#prove(world, conversion, index, step);
    }
    async #advanceSplit(world, index, step) {
        if (await world.coin(`${step.transactionId}:${step.outputIndex}`)) {
            await this.editStep(index, (draft) => { draft.state = "final"; });
            return "moved";
        }
        // The wallet keeps a sent split as pending until a final cut, and remembers it as its own after that.
        const pending = world.transactionPending(step.transactionId);
        const known = pending || world.transactionKnown(step.transactionId);
        if (step.state === "signed") {
            if (!known)
                return this.#stop(world, "split_not_sent");
            await this.editStep(index, (draft) => { draft.state = "sent"; });
            return "moved";
        }
        if (!pending && world.tip() > step.validUntil + SPLIT_GRACE_CUTS)
            return this.#stop(world, known ? "coin_gone" : "split_expired");
        return "final_cut";
    }
    async #advanceSent(world, index, step) {
        const digest = step.digest;
        const where = world.statementState(digest);
        if (where === "pending")
            return "final_cut";
        let final = where === "final";
        if (!final) {
            // Not in this account's journal: a node tells whether a cut ran it, still holds it, or never saw it.
            const status = await world.statementStatus(digest, step.kind).catch(() => undefined);
            if (status === undefined || status === "pooled")
                return "final_cut";
            final = status === "final";
        }
        if (final) {
            await this.editStep(index, (draft) => { draft.state = "final"; });
            if (step.kind === "transfer")
                world.refreshNotes?.();
            return "moved";
        }
        // The statement lapsed unused: what it would have spent is still there to prove it again.
        if (step.attempts + 1 >= MAX_CONVERSION_ATTEMPTS)
            return this.#stop(world, "failed", this.#lastError);
        await this.editStep(index, (draft) => {
            if (draft.kind === "split")
                return;
            draft.state = "ready";
            draft.digest = null;
            draft.attempts += 1;
            if (draft.kind === "transfer")
                draft.commitments = [];
        });
        return "moved";
    }
    async #findSplitNote(world, index, step) {
        const value = BigInt(step.amountAtoms);
        const found = (await world.notes()).find((note) => step.commitments.includes(note.noteCommitment) && note.valueAtoms === value);
        if (!found) {
            world.refreshNotes?.();
            return "scan";
        }
        await this.editStep(index, (draft) => { if (draft.kind === "transfer") {
            draft.state = "scanned";
            draft.note = found.note;
        } });
        return "moved";
    }
    async #prove(world, conversion, index, step) {
        if (!world.ready())
            return "wallet";
        if (world.proving?.())
            return "proof";
        if ((world.now?.() ?? Date.now()) < this.#retryAt)
            return "retry";
        const fee = world.feeAtoms();
        if (BigInt(step.feeAtoms) !== fee)
            return this.#stop(world, "amount_changed");
        if (step.kind === "enter") {
            let total = 0n;
            for (const key of stepCoins(conversion, index)) {
                const coin = await world.coin(key);
                if (!coin)
                    return this.#stop(world, "coin_gone");
                total += coin.amount;
            }
            if (total !== BigInt(step.amountAtoms) + fee)
                return this.#stop(world, "amount_changed");
        }
        if (step.kind === "exit") {
            const free = await world.notes();
            const values = stepNotes(conversion, index).map((leaf) => free.find((note) => note.note === leaf)?.valueAtoms);
            if (values.some((value) => value === undefined))
                return this.#stop(world, "note_gone");
            if (values.reduce((sum, value) => sum + value, 0n) !== BigInt(step.amountAtoms) + fee)
                return this.#stop(world, "amount_changed");
        }
        await this.editStep(index, (draft) => { draft.state = "proving"; });
        let sent;
        try {
            sent = await world.prove(step.kind, {
                amountAtoms: BigInt(step.amountAtoms),
                to: step.kind === "transfer" ? world.ownPrivateAddress() : step.to,
                coins: stepCoins(conversion, index),
                notes: stepNotes(conversion, index),
            }, (summary) => this.editStep(index, (draft) => {
                if (draft.kind === "split")
                    return;
                draft.state = "sent";
                draft.digest = summary.digest;
                if (draft.kind === "transfer")
                    draft.commitments = [...summary.own_note_commitments];
            }));
        }
        catch (error) {
            const latest = this.#active?.steps[index];
            // Written down as sent: the statement may have gone out, and the next advance reads where it is.
            if (latest?.state === "sent")
                throw error;
            this.#lastError = String(error instanceof Error ? error.message : error).slice(0, 512);
            // A wallet or a line that was not ready yet costs no attempt: the step waits and tries again.
            const counted = error?.conversionPreparing !== true;
            await this.editStep(index, (draft) => {
                if (draft.kind === "split")
                    return;
                draft.state = "ready";
                if (counted)
                    draft.attempts = Math.min(draft.attempts + 1, MAX_CONVERSION_ATTEMPTS);
            });
            const attempts = this.#active?.steps[index]?.attempts ?? 0;
            if (counted && attempts >= MAX_CONVERSION_ATTEMPTS)
                return this.#stop(world, "failed", this.#lastError);
            this.#retryAt = (world.now?.() ?? Date.now()) + CONVERSION_RETRY_MILLIS * Math.max(1, attempts);
            return "retry";
        }
        this.#lastError = null;
        this.#retryAt = 0;
        if (!sent && this.#active?.steps[index]?.state === "proving") {
            // Cancelled by the person: nothing goes on until they continue or end the conversion.
            await this.editStep(index, (draft) => { draft.state = "ready"; });
            await this.setPaused(true);
            return "paused";
        }
        return "moved";
    }
}
/** What an exact ENTER needs: the coins that hold the amount and the fee exactly, or a split of `split` atoms first. */
export function planExactEnter(request) {
    const needed = request.amountAtoms + request.feeAtoms;
    const exact = request.coins.find((coin) => coin.amount === needed);
    if (exact)
        return { coins: [exact] };
    const planned = request.planner(request.coins);
    if (planned.problem === undefined && planned.inputs && BigInt(planned.rest_atoms ?? "-1") === 0n) {
        return { coins: planned.inputs.map((index) => request.coins[index]) };
    }
    const available = request.coins.reduce((sum, coin) => sum + coin.amount, 0n);
    if (available < needed)
        return { problem: "not_enough", neededAtoms: needed };
    return { split: needed };
}
/**
 * What an exact EXIT needs: one or two notes that hold the amount and the fee exactly; or a private payment to this
 * account that splits it off, from two notes; or, with one note, first a small ENTER for the second note it needs.
 */
export function planExactExit(request) {
    const { notes } = request;
    const needed = request.amountAtoms + request.exitFeeAtoms;
    const single = notes.find((note) => note.valueAtoms === needed);
    if (single)
        return { notes: [single.note] };
    for (let first = 0; first < notes.length; first += 1) {
        for (let second = first + 1; second < notes.length; second += 1) {
            const a = notes[first];
            const b = notes[second];
            if (a.valueAtoms + b.valueAtoms === needed)
                return { notes: [a.note, b.note] };
        }
    }
    const transferNeeds = needed + request.transferFeeAtoms + request.minimumAtoms;
    const sorted = notes.map((note) => note.valueAtoms).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
    const [largest = 0n, next = 0n] = sorted;
    if (sorted.length >= 2 && largest + next >= transferNeeds)
        return { transfer: needed };
    if (sorted.length >= 1 && largest + request.minimumAtoms >= transferNeeds)
        return { topup: request.minimumAtoms, transfer: needed };
    const most = sorted.length >= 2 ? largest + next - request.exitFeeAtoms : sorted.length ? largest - request.exitFeeAtoms : 0n;
    return { problem: "not_enough", mostAtoms: most > 0n ? most : 0n };
}
