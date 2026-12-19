import { withFinalityProof } from "./finality-guard.js";
import { TenraiTimeoutError, TenraiWalletError } from "../errors.js";
import { registrationHead } from "./private-registration-context.js";
import { outcomeAnchor } from "./unknown-outcome.js";
import { validatePublicTransfer } from "./public-transfer-journal.js";
import { closedFinal } from "./wallet-public.js";
const PROOF_TIMEOUT_MILLIS = 12_000;
// A wallet opened after a while first walks the finality bridges up to the current head.
const RECONCILE_HEAD_MILLIS = 60_000;
// Each expired transfer gets its own budget, so one slow proof leaves the others their turn.
const RECONCILE_ENTRY_MILLIS = 12_000;
const MAX_PROOF_OUTPOINTS = 8;
function head(scan, context, chain) {
    const text = scan.registrationVerifiedHead();
    if (typeof text !== "string" || text.length > 2048)
        throw new TypeError("invalid verified public reconciliation head");
    const value = JSON.parse(text);
    if (value.chain_id !== chain || value.network !== context.network)
        throw new TypeError("public reconciliation belongs to another chain");
    return { chain_id: chain, network: context.network, finalized: outcomeAnchor(value.finalized) };
}
/** A signal that aborts after `millis` or with any of `lasting`; `clear` stops its clock. */
function budget(millis, lasting) {
    const timer = new AbortController();
    const clock = setTimeout(() => timer.abort(new DOMException("the public reconciliation step timed out", "TimeoutError")), millis);
    return { signal: AbortSignal.any([timer.signal, ...lasting]), clear: () => clearTimeout(clock) };
}
function isOpen(state) { try {
    state.assertOpen();
    return true;
}
catch {
    return false;
} }
function moved(scan, context, chain, before) {
    try {
        return JSON.stringify(head(scan, context, chain)) !== JSON.stringify(before);
    }
    catch {
        return true;
    }
}
function byOutpoint(left, right) {
    if (left.transaction_id !== right.transaction_id)
        return left.transaction_id < right.transaction_id ? -1 : 1;
    return left.output_index - right.output_index;
}
const nativeInputs = new WeakMap();
export function nativeInputFacts(input, owner) {
    owner.state.assertOpen();
    const checked = nativeInputs.get(input);
    if (!checked || checked.owner !== owner)
        throw new TypeError("The native input lacks this wallet's certified proof.");
    return checked.facts;
}
/** A separate public finality context works while private note recovery and its UI are inactive. */
export class PublicSendEvidence {
    #scan;
    #running;
    #background;
    #closing = false;
    #cursor = 0;
    /** Reported final with no output left to prove; these wait for their expiry. */
    #outputsGone = new WeakSet();
    #turn = Promise.resolve();
    #queued = 0;
    #stopped = new AbortController();
    state;
    context;
    constructor(state, context) { this.state = state; this.context = context; }
    reconcile(client) {
        if (this.#closing)
            return Promise.reject(new Error("the public reconciliation context is closed"));
        if (this.#running)
            return this.#running;
        const session = this.state.session();
        const background = new AbortController();
        this.#background = background;
        const work = () => this.#exclusive(() => this.#reconcile(client, background.signal));
        const run = session ? session.run(work) : work();
        this.#running = run;
        void run.finally(() => {
            if (this.#running === run) {
                this.#running = undefined;
                this.#background = undefined;
            }
        }).catch(() => { });
        return run;
    }
    ready(until) {
        return withFinalityProof(this.context.root(), this.context.network, this.context.genesis(), height => { if (height >= until)
            throw new Error("The certified signed validity window is closed."); });
    }
    atCertifiedHead(certified, until, sign) {
        return withFinalityProof(this.context.root(), this.context.network, this.context.genesis(), (height) => {
            this.state.assertOpen();
            if (height >= until)
                throw new TenraiWalletError("The certified signed validity window is closed.", "rejected");
            if (certified !== height)
                return undefined;
            return sign();
        });
    }
    #exclusive(work) {
        if (this.#closing || this.#queued >= 16)
            return Promise.reject(new Error("the public proof context is closed or busy"));
        this.#queued++;
        const run = this.#turn.then(() => { if (this.#closing)
            throw new Error("the public proof context is closed"); return work(); });
        this.#turn = run.then(() => { }, () => { });
        void run.finally(() => { this.#queued--; }).catch(() => { });
        return run;
    }
    #refreshHead(client, signal, priority) {
        const { wasm, network, account, root, genesis } = this.context;
        const scan = this.#scan ??= new wasm.PrivateScan(root(), network, genesis(), account, undefined, undefined);
        return registrationHead(wasm, root(), network, account, genesis(), client, { signal, priority }, scan);
    }
    /** Verifies each selected output against the certified head before signing. */
    verifyCoins(client, coins, chain, window) {
        if (coins.length)
            this.#background?.abort();
        return this.#exclusive(async () => {
            this.state.assertOpen();
            if (coins.length === 0)
                return;
            if (coins.length > 8)
                throw new TypeError("select one to eight public inputs");
            const ordered = [...coins].sort((a, b) => a.transactionId === b.transactionId ? a.outputIndex - b.outputIndex : a.transactionId < b.transactionId ? -1 : 1);
            const expected = ordered.map(coin => {
                if (coin.height === undefined || !Number.isSafeInteger(coin.height) || coin.height < 0)
                    throw new TypeError("selected input has no canonical creation height");
                return { outpoint: { transaction_id: coin.transactionId, output_index: coin.outputIndex },
                    address: coin.address, amount: coin.amount.toString(), created_finalized_height: coin.height };
            });
            if (new Set(expected.map(row => row.outpoint.transaction_id + ":" + row.outpoint.output_index)).size !== expected.length)
                throw new TypeError("selected public inputs repeat");
            const stopped = this.state.session()?.signal;
            const cancellation = AbortSignal.any([this.#stopped.signal, ...(stopped ? [stopped] : [])]);
            const outpoints = expected.map((row) => row.outpoint);
            for (let attempt = 0;; attempt += 1) {
                const timeout = AbortSignal.timeout(PROOF_TIMEOUT_MILLIS);
                const signal = AbortSignal.any([timeout, cancellation]);
                try {
                    const scan = await this.#refreshHead(client, signal, true);
                    signal.throwIfAborted();
                    this.state.assertOpen();
                    const before = head(scan, this.context, chain);
                    const height = BigInt(before.finalized.height);
                    if (window && (height < window.from || height >= window.until)) {
                        throw new TenraiWalletError("The certified head is outside the payment validity window; prepare it again.", "rejected");
                    }
                    const request = { api_version: 1, anchor: before.finalized, outpoints };
                    const answer = await client.proofs.utxoPresence(before.finalized, outpoints, { signal, priority: true, maxResponseBytes: 1024 * 1024 });
                    await withFinalityProof(this.context.root(), this.context.network, this.context.genesis(), () => {
                        signal.throwIfAborted();
                        this.state.assertOpen();
                        this.context.wasm.verifyFinalizedUtxoSelection(JSON.stringify(request), JSON.stringify(answer), JSON.stringify({ chain_id: chain, network: this.context.network, coins: expected }));
                    });
                    if (JSON.stringify(head(scan, this.context, chain)) !== JSON.stringify(before))
                        throw new TypeError("selected input proof head changed");
                    return height;
                }
                catch (error) {
                    if (attempt === 0 && !cancellation.aborted && (error === timeout.reason || error instanceof TenraiTimeoutError))
                        continue;
                    throw error;
                }
            }
        });
    }
    /** Conditional outputs use the same current-QC verifier and canonical Rust record decoder. */
    readNativeInput(client, address, outpoint, chain) {
        return this.#exclusive(async () => {
            this.state.assertOpen();
            const signal = AbortSignal.any([AbortSignal.timeout(12_000), this.#stopped.signal, ...(this.state.session() ? [this.state.session().signal] : [])]);
            const scan = await this.#refreshHead(client, signal, true);
            this.state.assertOpen();
            const before = head(scan, this.context, chain), request = { api_version: 1, anchor: before.finalized, outpoints: [outpoint] };
            const answer = await client.proofs.utxoPresence(before.finalized, [outpoint], { signal, maxResponseBytes: 1024 * 1024 });
            signal.throwIfAborted();
            this.state.assertOpen();
            const text = await withFinalityProof(this.context.root(), this.context.network, this.context.genesis(), () => this.context.wasm.readFinalizedUtxoSelection(JSON.stringify(request), JSON.stringify(answer), JSON.stringify({
                chain_id: chain, network: this.context.network, coins: [{ outpoint, address }]
            })));
            if (JSON.stringify(head(scan, this.context, chain)) !== JSON.stringify(before) || text.length > 4096)
                throw new TypeError("The certified native input head changed.");
            const rows = JSON.parse(text);
            const row = rows[0];
            if (rows.length !== 1 || !row || row.address !== address || row.outpoint.transaction_id !== outpoint.transaction_id || row.outpoint.output_index !== outpoint.output_index
                || !/^[1-9][0-9]{0,38}$/.test(row.amount) || BigInt(row.amount) > (1n << 128n) - 1n
                || !/^(0|[1-9][0-9]{0,19})$/.test(row.created_finalized_height) || BigInt(row.created_finalized_height) > BigInt(before.finalized.height))
                throw new TypeError("The canonical native input response is inconsistent.");
            const token = Object.freeze({});
            nativeInputs.set(token, { owner: this, facts: Object.freeze({ address, outpoint: Object.freeze({ ...outpoint }), amount: BigInt(row.amount),
                    createdHeight: BigInt(row.created_finalized_height), source: row.source, anchor: Object.freeze({ ...before.finalized }) }) });
            return token;
        });
    }
    async #reconcile(client, background) {
        const state = this.state;
        state.assertOpen();
        const journal = state.journal();
        if (!journal || state.open.size === 0)
            return [];
        const session = state.session();
        const lasting = [this.#stopped.signal, background, ...(session ? [session.signal] : [])];
        const headBudget = budget(RECONCILE_HEAD_MILLIS, lasting);
        let scan;
        try {
            headBudget.signal.throwIfAborted();
            scan = await this.#refreshHead(client, headBudget.signal, false);
        }
        finally {
            headBudget.clear();
        }
        state.assertOpen();
        const pass = { client, scan, before: head(scan, this.context, journal.chainId), journal, lasting, closed: [] };
        await this.#closeExpired(pass, await this.#closeFinal(pass));
        if (!pass.closed.length && pass.failure)
            throw pass.failure.error;
        return pass.closed;
    }
    #passFailed(pass, error) {
        // A stop, a failed restore, an uncertain write or a moved head ends the pass; any other failure leaves its transfer for the next one.
        if (pass.lasting.some((signal) => signal.aborted) || !isOpen(this.state) || this.#moved(pass))
            throw error;
        pass.failure ??= { error };
    }
    #moved({ scan, journal, before }) {
        return moved(scan, this.context, journal.chainId, before);
    }
    /** Only a transfer itself can have created its outputs, so one in the certified state proves it final. */
    async #closeFinal(pass) {
        const proven = new Map();
        const step = budget(RECONCILE_ENTRY_MILLIS, pass.lasting);
        try {
            const asked = await this.#finalCandidates(pass, step.signal);
            const rows = asked.flatMap((entry) => this.#signedOutputs(entry, pass));
            // The first output settles most transfers; the others are asked for the rest.
            for (const first of [true, false]) {
                const round = rows.filter(({ entry, outpoint }) => (outpoint.output_index === 0) === first && !proven.has(entry))
                    .sort((left, right) => byOutpoint(left.outpoint, right.outpoint));
                for (let start = 0; start < round.length; start += MAX_PROOF_OUTPOINTS) {
                    const found = await this.#provenOutputs(round.slice(start, start + MAX_PROOF_OUTPOINTS), pass, step.signal);
                    for (const [entry, created] of found)
                        this.#markFinal(entry, created, pass, proven);
                    await this.#settleProven(proven, pass);
                }
            }
            if (!pass.failure)
                for (const entry of asked)
                    if (!proven.has(entry))
                        this.#outputsGone.add(entry);
        }
        catch (error) {
            this.#passFailed(pass, error);
        }
        finally {
            step.clear();
        }
        return proven;
    }
    /** Expired transfers, and those reported final in a cut the wallet's coins include. */
    async #finalCandidates({ client, before }, signal) {
        const { height } = before.finalized;
        const read = Math.min(height, this.state.coinHeight() ?? -1);
        const open = [...this.state.open.values()];
        const waiting = open.filter((entry) => BigInt(height) <= entry.validUntil && !this.#outputsGone.has(entry));
        const reported = new Set();
        if (waiting.length && read >= 0) {
            const { statuses } = await client.transactions.statuses(waiting.map((entry) => entry.transactionId), { signal });
            for (const status of statuses) {
                if (status.lifecycle === "finalized" && status.finalized_cut && status.finalized_cut.height <= read)
                    reported.add(status.transaction_id);
            }
        }
        return open.filter((entry) => BigInt(height) > entry.validUntil || reported.has(entry.transactionId));
    }
    #signedOutputs(entry, { journal }) {
        const { wasm, network } = this.state;
        try {
            const { wireHex, manifest } = validatePublicTransfer(wasm, network, { ...entry, validUntil: entry.validUntil.toString() }, journal.chainId);
            const wire = Uint8Array.from(wireHex.match(/../g), (byte) => Number.parseInt(byte, 16));
            const { body } = JSON.parse(wasm.inspectTransaction(wire, manifest));
            return body.outputs.map(({ address, amount }, index) => ({ entry, address, amount: BigInt(amount), from: BigInt(body.valid_from_height),
                outpoint: { transaction_id: entry.transactionId, output_index: index } }));
        }
        catch {
            return [];
        }
    }
    async #provenOutputs(rows, pass, signal) {
        const { context, state } = this;
        const { finalized, chain_id, network } = pass.before;
        const outpoints = rows.map((row) => row.outpoint);
        const answer = await pass.client.proofs.utxoPresence(finalized, outpoints, { signal, maxResponseBytes: 1024 * 1024 });
        signal.throwIfAborted();
        state.assertOpen();
        if (answer.chain_id !== chain_id || answer.network !== network || answer.proofs.length !== rows.length)
            throw new TypeError("the output coverage changed");
        const found = [];
        await withFinalityProof(context.root(), context.network, context.genesis(), () => {
            for (const [index, row] of rows.entries()) {
                const proof = answer.proofs[index];
                if (proof.record === null)
                    continue;
                try {
                    found.push([row.entry, this.#createdCut(row, { api_version: 1, anchor: finalized, outpoints: [row.outpoint] }, { ...answer, proofs: [proof] })]);
                }
                catch (error) {
                    this.#passFailed(pass, error);
                }
            }
        });
        if (this.#moved(pass))
            throw new TypeError("the certified head changed");
        return found;
    }
    #createdCut({ entry, outpoint, address, amount, from }, request, answer) {
        const [record] = JSON.parse(this.state.wasm.readFinalizedUtxoSelection(JSON.stringify(request), JSON.stringify(answer), JSON.stringify({ chain_id: answer.chain_id, network: answer.network, coins: [{ outpoint, address }] })));
        const created = BigInt(record.created_finalized_height);
        if (BigInt(record.amount) !== amount || record.source !== "regular" || created < from || created > entry.validUntil) {
            throw new TypeError("a certified output differs from its signed transfer");
        }
        return Number(created);
    }
    /** A final transfer also proves the own transfers it spent from. */
    #markFinal(entry, height, pass, proven) {
        const final = [entry];
        for (const transfer of final) {
            if (proven.has(transfer))
                continue;
            proven.set(transfer, height);
            for (const { key } of transfer.spends) {
                const source = this.state.open.get(key.slice(0, key.indexOf(":")));
                if (source && this.#signedOutputs(source, pass).length)
                    final.push(source);
            }
        }
    }
    async #settleProven(proven, pass) {
        const { state } = this;
        const read = state.coinHeight() ?? -1;
        const final = [...proven].filter(([entry, height]) => height <= read && state.open.get(entry.transactionId) === entry).map(([entry]) => entry);
        if (final.length)
            await this.#close(final, pass, true);
    }
    async #close(entries, pass, final = false) {
        const { state } = this;
        for (const entry of entries) {
            state.open.delete(entry.transactionId);
            if (final)
                closedFinal.add(entry);
        }
        try {
            await state.save();
        }
        catch (cause) {
            for (const entry of entries) {
                state.open.set(entry.transactionId, entry);
                closedFinal.delete(entry);
            }
            state.failRestore();
            throw new TenraiWalletError("the payment closure write is uncertain; reopen its retained journal", "unconfirmed", { transactionId: entries[0].transactionId }, { cause });
        }
        for (const { transactionId, spends } of entries) {
            state.releaseOwned(transactionId, spends.map((spend) => spend.key));
            pass.closed.push(transactionId);
        }
    }
    async #closeExpired(pass, final) {
        const { state } = this;
        const { client, scan, before, journal, lasting } = pass;
        const expired = [...state.open.values()].filter((entry) => BigInt(before.finalized.height) > entry.validUntil && !final.has(entry));
        if (!expired.length)
            return;
        const start = this.#cursor % expired.length;
        const selected = [...expired.slice(start), ...expired.slice(0, start)].slice(0, 8);
        this.#cursor = (start + selected.length) % expired.length;
        for (const original of selected) {
            const step = budget(RECONCILE_ENTRY_MILLIS, lasting);
            const signal = step.signal;
            try {
                signal.throwIfAborted();
                state.assertOpen();
                const entry = validatePublicTransfer(state.wasm, state.network, { ...original, validUntil: original.validUntil.toString() }, journal.chainId);
                const outpoints = entry.spends.map(({ key }) => { const [transaction_id, index] = key.split(":"); return { transaction_id: transaction_id, output_index: Number(index) }; }).sort(byOutpoint);
                const request = { api_version: 1, anchor: before.finalized, outpoints };
                const answer = await client.proofs.utxoPresence(before.finalized, outpoints, { signal, maxResponseBytes: 1024 * 1024 });
                signal.throwIfAborted();
                state.assertOpen();
                await withFinalityProof(this.context.root(), this.context.network, this.context.genesis(), () => state.wasm.verifyFinalizedUtxoPresence(JSON.stringify(request), JSON.stringify(answer)));
                if (answer.chain_id !== before.chain_id || answer.network !== before.network || answer.proofs.length !== outpoints.length || JSON.stringify(head(scan, this.context, journal.chainId)) !== JSON.stringify(before) || state.open.get(entry.transactionId) !== original)
                    throw new TypeError("the source coverage or original artifact changed");
                if (answer.proofs.some((proof) => proof.record === null)) {
                    try {
                        await journal.retainUnknown(entry, before.finalized);
                    }
                    catch (error) {
                        state.failRestore();
                        throw error;
                    }
                }
                state.assertOpen();
                signal.throwIfAborted();
                if (JSON.stringify(head(scan, this.context, journal.chainId)) !== JSON.stringify(before) || state.open.get(entry.transactionId) !== original)
                    throw new TypeError("the source coverage changed during outcome persistence");
                await this.#close([original], pass);
            }
            catch (error) {
                this.#passFailed(pass, error);
            }
            finally {
                step.clear();
            }
        }
    }
    close() {
        if (!this.#closing) {
            this.#closing = true;
            this.#stopped.abort(new Error("the public reconciliation context closed"));
        }
        return Promise.allSettled([this.#running, this.#turn]).then(() => { this.#scan?.free(); this.#scan = undefined; });
    }
}
