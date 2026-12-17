import { attachFinalityGuard, withFinalityProof } from "./finality-guard.js";
import { indexedDbPrivateInventoryStore } from "./private-inventory-store.js";
import { collectInventory, inventoryNotePage, inventoryQuery } from "./private-inventory-runtime.js";
import { answerPrivateScan } from "./private-scan-driver.js";
import { browserPrivateLocalScanStore } from "./private-local-store.js";
import { TenraiApiError, TenraiNetworkError, TenraiTimeoutError, TenraiWalletError } from "../errors.js";
import { privateTransfersUsable } from "../private.js";
import { PrivateSends } from "./private-sends.js";
import { privateSendEvidence, statementScan } from "./private-send-evidence.js";
import { PrivateConversions, conversionEndable, planExactEnter, planExactExit } from "./private-conversions.js";
import { PrivateStoreSession } from "./private-store-session.js";
import { registrationQuote, registrationRequest, sameRegistration } from "./private-registration.js";
import { behindFinality, registrationContext, registrationHead, registrationHeight } from "./private-registration-context.js";
// The WASM reports this when another wallet path has advanced finality.
const STALE_CONTEXT = "refresh this money context to the already verified wallet head";
const staleContext = (error) => String(error instanceof Error ? error.message : error).includes(STALE_CONTEXT) || behindFinality(error);
const PAGE = 512;
/**
 * Verify the finalized head and rebuild the note and nullifier roots in WASM.
 * Keep the verified scan state sealed under the account key for incremental refresh.
 */
export class PrivateNotes {
    #scan;
    #client;
    #store;
    #wasm;
    #root;
    #network;
    #account;
    #coins;
    /** One verified public coin by `transactionId:outputIndex`, held or not; null when this wallet does not hold it. */
    #coin;
    #conversions;
    #sends;
    #resolved;
    #journal;
    #localPages;
    #ownsLocalPages;
    #inventoryPages;
    #ownsInventoryPages;
    #lastSaved;
    #ownsJournal;
    #genesis;
    #closed = false;
    #storageFailed = false;
    #closing;
    #stopped = new AbortController();
    #turn = Promise.resolve();
    /** Input reservations by statement digest while a proof is running. */
    #proving = new Map();
    /** Durable public holds captured at close, if the journal was readable. */
    #retainedInputs;
    #registrationQuotes = new Map();
    #registrationStatusScan;
    #registrationPlanScan;
    constructor(scan, client, store, context) {
        this.#scan = scan;
        this.#client = client;
        this.#store = store;
        this.#wasm = context.wasm;
        this.#root = context.root;
        this.#network = context.network;
        this.#account = context.account;
        this.#coins = context.coins;
        this.#coin = context.coin ?? (async () => null);
        this.#conversions = context.conversions ?? PrivateConversions.none();
        this.#sends = context.sends;
        this.#resolved = context.resolved;
        this.#journal = context.journal;
        this.#localPages = context.localPages;
        this.#ownsLocalPages = context.ownsLocalPages;
        this.#inventoryPages = context.inventoryPages;
        this.#ownsInventoryPages = context.ownsInventoryPages;
        this.#lastSaved = context.sealed;
        this.#ownsJournal = context.ownsJournal;
        this.#genesis = context.genesis;
        const evidence = privateSendEvidence(statementScan(scan), client, context.wasm, () => {
            if (!this.#registrationStatusScan)
                throw new Error("Refresh the public registration context first.");
            return statementScan(this.#registrationStatusScan);
        }, async (entry) => {
            scan.beginSources(JSON.stringify(entry.sources), true);
            await inventoryQuery(scan, this.#inventoryPages, () => this.#journal.assertOpen(), { signal: this.#journal.signal });
            return scan.statementSourcesUnspent(entry.frameHex, JSON.stringify(entry.sources));
        }, work => withFinalityProof(this.#root, this.#network, this.#genesis, work));
        this.#sends.useEvidence({ ...evidence, idle: () => this.#inTurn(async () => { }) });
    }
    /** @internal */
    static async open(wasm, root, network, account, client, options, coins = async () => [], resolved = () => { }, existingJournal, coin = async () => null) {
        attachFinalityGuard(root, options.finalityStore);
        const journal = existingJournal ?? await PrivateStoreSession.acquire(options.store);
        let scan;
        try {
            const sealed = (await journal.store.read("state")) ?? undefined;
            const mark = (await journal.store.read("mark")) ?? undefined;
            journal.assertOpen();
            scan = new wasm.PrivateScan(root, network, options.genesisManifest, account, sealed, mark);
            const sends = await PrivateSends.open(client, journal.store, scan, journal);
            journal.assertOpen();
            const conversions = await PrivateConversions.open(journal.store, scan);
            journal.assertOpen();
            const namespace = journal.store.id.length + ":" + journal.store.id + ":" + network + ":" + account + ":" + scan.privateAddress();
            const browser = typeof globalThis.indexedDB !== "undefined";
            const ownsInventoryPages = options.store.inventoryPages === undefined && browser;
            const inventoryPages = options.store.inventoryPages ?? (ownsInventoryPages ? indexedDbPrivateInventoryStore(namespace) : undefined);
            const ownsLocalPages = options.store.localPages === undefined && browser;
            const localPages = options.store.localPages ?? (ownsLocalPages
                ? browserPrivateLocalScanStore(namespace) : undefined);
            return new PrivateNotes(scan, client, journal.store, { wasm, root, network, account, coins, coin, conversions, sends, resolved, journal,
                ownsJournal: existingJournal === undefined, localPages, ownsLocalPages, inventoryPages, ownsInventoryPages, sealed, genesis: options.genesisManifest });
        }
        catch (error) {
            scan?.free();
            if (existingJournal === undefined) {
                journal.close();
                await journal.closed;
            }
            throw error;
        }
    }
    /** True after the scan releases its keys. Pending ENTER holds remain available. */
    get isClosed() { return this.#closed; }
    get address() {
        return this.#scan.privateAddress();
    }
    /** True when unreadable scan state was discarded for recovery. */
    get savedStateDamaged() {
        return this.#scan.damaged();
    }
    /** Rollback marker. Recovery verifies forward and requires a head at least this recent. */
    get rolledBackFrom() {
        const height = this.#scan.rolledBackFrom();
        return height === undefined ? undefined : Number(height);
    }
    /** Wait for the active refresh before using verified inventory. */
    #inTurn(work) {
        const run = this.#turn.then(() => {
            if (this.#closed || this.#storageFailed)
                throw new TenraiWalletError("reopen the private scan after a close or uncertain storage commit", "rejected");
            return this.#journal.run(work);
        });
        this.#turn = run.catch(() => { });
        return run;
    }
    /**
     * Verify and save new chain data. `rescan` replays the compact recovery log.
     * Publish the result only after verifying the finalized state.
     */
    refresh(options = {}) {
        return this.#inTurn(() => this.#refresh(options));
    }
    async #refresh(options) {
        const scan = this.#scan;
        if (this.#sends.pendingProof()) {
            const outcomes = await this.#sends.check(JSON.parse(scan.summary()).height);
            for (const outcome of outcomes)
                if (outcome.outcome === "final" || outcome.outcome === "expired" || outcome.outcome === "unknown")
                    this.#resolved(outcome.send.digest);
            if (this.#sends.pendingProof())
                throw new TenraiWalletError("statement finality history continues on the next check; the verified scan is retained", "rejected");
        }
        const call = { ...options, signal: options.signal ? AbortSignal.any([options.signal, this.#stopped.signal, this.#journal.signal]) : AbortSignal.any([this.#stopped.signal, this.#journal.signal]) };
        try {
            await withFinalityProof(this.#root, this.#network, this.#genesis, () => scan.start(options.rescan ?? false));
            // Restore provisional roots before collecting superseded data.
            if (options.rescan || !this.#lastSaved)
                await this.#save();
            if (this.#lastSaved)
                await collectInventory(scan, this.#inventoryPages, this.#lastSaved, () => this.#journal.assertOpen(), call);
            for (;;) {
                const request = JSON.parse(await withFinalityProof(this.#root, this.#network, this.#genesis, () => scan.next()));
                if (request.kind === "done")
                    break;
                await answerPrivateScan({ proof: work => withFinalityProof(this.#root, this.#network, this.#genesis, work), scan, client: this.#client, localPages: this.#localPages, inventoryPages: this.#inventoryPages,
                    assertOpen: () => this.#journal.assertOpen(), readRecords: (at) => this.#readRecords(at), save: () => this.#save() }, request, call);
            }
            const sealed = await this.#save();
            await this.#localPages?.clearExcept(null);
            await collectInventory(scan, this.#inventoryPages, sealed, () => this.#journal.assertOpen(), call);
            const summary = JSON.parse(scan.summary());
            const page = await inventoryNotePage(scan, this.#inventoryPages, undefined, 128, () => this.#journal.assertOpen(), call);
            const received = [];
            const cursor = await this.#sends.noteArrivalCursor(summary.note_cursor);
            if (cursor !== null) {
                let after = BigInt(cursor) === 0n ? undefined : (BigInt(cursor) - 1n).toString();
                for (;;) {
                    const rows = await inventoryNotePage(scan, this.#inventoryPages, after, 128, () => this.#journal.assertOpen(), call);
                    received.push(...await this.#sends.noteArrivals(summary.height, rows.notes));
                    if (received.length > 128)
                        received.splice(0, received.length - 128);
                    if (rows.nextNote === null)
                        break;
                    after = String(rows.nextNote);
                }
                await this.#sends.finishNoteArrivals(summary.note_cursor, summary.height);
            }
            let reservedAtoms = 0n;
            let reservedNoteCount = 0n;
            const held = this.#reservedNotes();
            if (held.length > 512)
                throw new TenraiWalletError("Too many local private source reservations.", "rejected");
            for (const leaf of new Set(held)) {
                const one = await inventoryNotePage(scan, this.#inventoryPages, leaf === 0 ? undefined : String(leaf - 1), 1, () => this.#journal.assertOpen(), call);
                if (one.notes[0]?.note === leaf) {
                    reservedAtoms += one.notes[0].valueAtoms;
                    reservedNoteCount++;
                }
            }
            if (reservedAtoms > BigInt(summary.balance_atoms))
                throw new TenraiWalletError("Private reservation accounting is invalid.", "invalid");
            return { height: summary.height, balanceAtoms: BigInt(summary.balance_atoms), reservedAtoms, reservedNoteCount, notes: page.notes,
                noteCount: BigInt(summary.note_count), noteCursor: BigInt(summary.note_cursor), nextNote: page.nextNote, received };
        }
        catch (error) {
            throw refusal(error);
        }
    }
    /** Read up to 128 verified notes from local storage. */
    page(options = {}) {
        return this.#inTurn(() => inventoryNotePage(this.#scan, this.#inventoryPages, options.after === undefined ? undefined : String(options.after), options.limit ?? 128, () => this.#journal.assertOpen(), options));
    }
    /** Verified recipient records used to check a statement's anchor. */
    async #readRecords(call, addresses = []) {
        this.#scan.beginRecords(JSON.stringify(addresses));
        call = { ...call, signal: call.signal ? AbortSignal.any([call.signal, this.#stopped.signal, this.#journal.signal]) : AbortSignal.any([this.#stopped.signal, this.#journal.signal]) };
        for (;;) {
            const from = this.#scan.recordsFrom();
            if (from === undefined)
                return;
            const page = await this.#client.privateTransfers.records({ ...call, from: Number(from), limit: PAGE });
            this.#scan.takeRecords(JSON.stringify(page));
        }
    }
    /** Check recipient registration at the last verified cut. Defaults to this account. */
    registered(address, options = {}) {
        return this.#inTurn(async () => {
            await this.#readRecords(options, address === undefined ? [] : [address]);
            return this.#scan.registered(address);
        });
    }
    /** Export owner authorization without funding or publishing a registration. */
    registrationAuthorization() {
        return this.#inTurn(async () => {
            await this.#advanceRegistrationHead();
            return this.#registrationStatusScan.registration();
        });
    }
    /** Check registration using a separate finality context. */
    registrationStatus(options = {}) {
        return this.#inTurn(async () => {
            const signal = AbortSignal.any([this.#stopped.signal, this.#journal.signal, ...(options.signal ? [options.signal] : [])]);
            const scan = this.#registrationStatusScan ??= new this.#wasm.PrivateScan(this.#root, this.#network, this.#genesis, this.#account, undefined, undefined);
            await registrationContext(this.#wasm, this.#root, this.#network, this.#account, this.#genesis, this.#client, undefined, { ...options, signal }, scan);
            return scan.registered(scan.privateAddress());
        });
    }
    /** Quote public inputs, fee, change and validity before sponsor signing. */
    planRegistration(request, options = {}) {
        return this.#inTurn(async () => {
            await this.#requireUsable();
            if (this.#registrationQuotes.size >= 8)
                throw new TenraiWalletError("cancel an unused registration quote before creating another", "rejected");
            const signal = AbortSignal.any([this.#stopped.signal, this.#journal.signal, ...(options.signal ? [options.signal] : [])]);
            const scan = this.#registrationPlanScan ??= new this.#wasm.PrivateScan(this.#root, this.#network, this.#genesis, this.#account, undefined, undefined);
            {
                // Input proofs can advance finality. Read the registration context after them.
                const held = this.#reservedInputs();
                const available = (await this.#coins()).filter((coin) => !held.has(`${coin.transactionId}:${coin.outputIndex}`));
                const requestText = registrationRequest(request, available, this.#account);
                const manifest = JSON.stringify(await this.#client.transactions.manifest({ ...options, signal }));
                let summary;
                for (let attempt = 0;; attempt += 1) {
                    try {
                        await registrationContext(this.#wasm, this.#root, this.#network, this.#account, this.#genesis, this.#client, request.ownerAuthorization, { ...options, signal }, scan);
                        this.#journal.assertOpen();
                        signal.throwIfAborted();
                        summary = scan.planRegistration(this.#root, manifest, requestText);
                        break;
                    }
                    catch (error) {
                        if (attempt >= 2 || !staleContext(error))
                            throw error;
                    }
                }
                const quote = registrationQuote(summary);
                const authorization = JSON.parse(summary).owner_authorization;
                const boundRequest = JSON.stringify({ ...JSON.parse(requestText), owner_authorization: authorization });
                this.#registrationQuotes.set(quote, { request: boundRequest, manifest, summary, scan });
                this.#registrationPlanScan = undefined;
                return quote;
            }
        });
    }
    /** Discard the quote and release its verification context. */
    cancelRegistration(quote) {
        const reviewed = this.#registrationQuotes.get(quote);
        if (reviewed) {
            this.#registrationQuotes.delete(quote);
            reviewed.scan.free();
        }
    }
    /** Sign the issued quote, commit its original frame and submit it. */
    register(quote) {
        this.#sends.requireOutcomeStore();
        return this.#inTurn(async () => {
            const reviewed = this.#registrationQuotes.get(quote);
            if (!reviewed)
                throw new TenraiWalletError("review a registration quote from this wallet before signing", "rejected");
            // Hold the context across signing even if the dialog closes.
            this.#registrationQuotes.delete(quote);
            try {
                if (this.#sends.list().some((send) => send.kind === "private_register" && send.to === quote.owner)) {
                    throw new TenraiWalletError("this owner's original registration is still reserved; reconcile or retry it", "rejected");
                }
                const held = this.#reservedInputs();
                const available = new Map((await this.#coins()).map((coin) => [`${coin.transactionId}:${coin.outputIndex}`, coin.amount]));
                this.#journal.assertOpen();
                this.#stopped.signal.throwIfAborted();
                if (quote.inputs.some((input) => held.has(`${input.transactionId}:${input.outputIndex}`)
                    || available.get(`${input.transactionId}:${input.outputIndex}`) !== input.amountAtoms)) {
                    throw new TenraiWalletError("a reviewed registration input is now unavailable or reserved", "rejected");
                }
                const { signed, prepared } = await this.#registrationAtNewestHead(reviewed, quote);
                try {
                    const summary = JSON.parse(signed);
                    const frameHex = toHex(prepared.frame());
                    const metadata = { input_amount_atoms: summary.input_amount_atoms, maximum_fee_atoms: summary.maximum_fee_atoms };
                    const inspected = JSON.parse(reviewed.scan.registrationFrameInfo(frameHex, JSON.stringify(metadata)));
                    // The signing head may be newer than the status context.
                    await this.#advanceRegistrationHead();
                    return await this.#sends.send({ digest: summary.digest, kind: "private_register", route: "registrations", amountAtoms: "0",
                        feeAtoms: summary.fee_atoms, validUntil: summary.valid_until_height, sources: [], ownNoteCommitments: [],
                        inputs: summary.inputs.map((input) => `${input.transaction_id}:${input.output_index}`), to: summary.owner,
                        stage: "sending", time: Date.now(), frameHex,
                        registration: { frameId: inspected.frame_id, inputAmountAtoms: summary.input_amount_atoms, maximumFeeAtoms: summary.maximum_fee_atoms } });
                }
                finally {
                    prepared.free();
                }
            }
            finally {
                reviewed.scan.free();
            }
        });
    }
    /** Refresh the scan and retry preparation if finality advances during the operation. */
    async #atNewestHead(prepare) {
        for (let attempt = 0;; attempt += 1) {
            try {
                return await prepare();
            }
            catch (error) {
                if (attempt >= 2 || !staleContext(error))
                    throw error;
            }
        }
    }
    /** Recheck the quote at the latest verified head before signing. */
    async #registrationAtNewestHead(reviewed, quote) {
        const ownerAuthorization = JSON.parse(reviewed.request).owner_authorization;
        const signal = AbortSignal.any([this.#stopped.signal, this.#journal.signal]);
        for (let attempt = 0;; attempt += 1) {
            try {
                await registrationContext(this.#wasm, this.#root, this.#network, this.#account, this.#genesis, this.#client, ownerAuthorization, { signal }, reviewed.scan);
                const signed = reviewed.scan.planRegistration(this.#root, reviewed.manifest, reviewed.request);
                if (!sameRegistration(registrationQuote(signed), quote))
                    throw new TenraiWalletError("the registration plan changed; review a new quote", "rejected");
                const prepared = reviewed.scan.prepareRegistration(this.#root, reviewed.manifest, reviewed.request);
                if (prepared.summary() !== signed) {
                    prepared.free();
                    throw new TenraiWalletError("the registration plan changed; review a new quote", "rejected");
                }
                return { signed, prepared };
            }
            catch (error) {
                if (attempt >= 2 || !staleContext(error))
                    throw error;
            }
        }
    }
    async #advanceRegistrationHead(options = {}) {
        const scan = this.#registrationStatusScan ??= new this.#wasm.PrivateScan(this.#root, this.#network, this.#genesis, this.#account, undefined, undefined);
        await registrationHead(this.#wasm, this.#root, this.#network, this.#account, this.#genesis, this.#client, { ...options, signal: AbortSignal.any([this.#stopped.signal, this.#journal.signal, ...(options.signal ? [options.signal] : [])]) }, scan);
        return registrationHeight(scan);
    }
    /** Check the node rules and security qualification for private spending. */
    async usability() {
        const status = await this.#client.privateTransfers.status({ signal: AbortSignal.any([this.#stopped.signal, this.#journal.signal]) });
        if (!status.active)
            return "inactive";
        const rules = JSON.parse(this.#wasm.privateRules());
        if (status.protocol.verifier_keys_digest !== rules.verifier_keys_digest || status.fees.schedule_digest !== rules.schedule_digest) {
            return "other-rules";
        }
        if (!status.protocol.fits_consensus_limits)
            return "no-fit";
        if (privateTransfersUsable(status) || this.#network !== "mainnet")
            return "ready";
        return "review-open";
    }
    async #requireUsable() {
        const reasons = {
            inactive: "private transfers are not active on this network",
            "other-rules": "the node runs other private rules than this wallet knows; update one of them",
            "no-fit": "the node reports that proofs do not fit its limits, so private transfers stay off",
            "review-open": "the security review of private transfers is open, so they stay off on mainnet",
        };
        const usability = await this.usability();
        if (usability !== "ready")
            throw new TenraiWalletError(reasons[usability], "rejected");
    }
    async #ready(address, options) {
        await this.#requireUsable();
        const call = options.signal ? { signal: options.signal } : {};
        for (let attempt = 0; attempt < 4; attempt++) {
            // Refresh notes after any other work that can advance finality.
            const fresh = await this.#advanceRegistrationHead(call);
            await this.#refresh(call);
            await this.#readRecords(call, address === undefined ? [] : [address]);
            const summary = JSON.parse(this.#scan.summary());
            const rules = JSON.parse(this.#wasm.privateRules());
            const head = JSON.parse(this.#scan.verifiedHead());
            const latest = JSON.parse(this.#registrationStatusScan.registrationVerifiedHead());
            const caught = BigInt(summary.height) >= this.#root.finalityHeight(this.#network, this.#genesis);
            if (caught && fresh - summary.height <= Math.floor(rules.validity_cuts / 4) && head.params_hash === latest.params_hash)
                break;
            if (attempt === 3)
                throw new TenraiWalletError("Private recovery could not catch the current verified head; retry before signing.", "rejected");
        }
        if (!this.#scan.registered()) {
            throw new TenraiWalletError("this wallet's private account is not published yet; call register first", "rejected");
        }
        if (address !== undefined && !this.#scan.registered(address)) {
            throw new TenraiWalletError("this address has no private account yet; its owner must publish it first", "rejected");
        }
    }
    /** Notes no new statement may spend: those on their way or in a proof, and a conversion's split note. */
    #reservedNotes() {
        return [...this.#sends.reservedNotes(), ...[...this.#proving.values()].flatMap((held) => held.notes), ...this.#conversions.heldNotes()];
    }
    /** Public outputs no other spend may take: those on their way or in a proof, and a conversion's split output. */
    #reservedInputs() {
        return new Set([...this.#sends.reservedInputs(), ...[...this.#proving.values()].flatMap((held) => held.inputs), ...this.#conversions.heldKeys()]);
    }
    /** Reserve inputs during proof creation, then transfer the hold to the retained statement. */
    #held(prepared) {
        const summary = JSON.parse(prepared.summary());
        const inputs = summary.inputs.map((input) => `${input.transaction_id}:${input.output_index}`);
        if (this.#proving.size >= 64) {
            prepared.free();
            throw new TenraiWalletError("Finish an active private proof before starting another.", "rejected");
        }
        this.#proving.set(summary.digest, { notes: summary.sources, inputs });
        return prepared;
    }
    /** Prove, verify, journal and submit the statement; `onProven` writes the digest down before it goes out. */
    async #proveAndSend(prepared, to, options, onProven) {
        const summary = JSON.parse(prepared.summary());
        try {
            const prove = {};
            prove.signal = options.signal ? AbortSignal.any([options.signal, this.#stopped.signal, this.#journal.signal]) : AbortSignal.any([this.#stopped.signal, this.#journal.signal]);
            if (options.onProgress)
                prove.onProgress = options.onProgress;
            prove.kind = summary.kind === "exit" ? "exit" : "large";
            const proof = await options.prover.prove(prepared.proverInput(), prove);
            if (this.#closed)
                throw new TenraiWalletError("the private scan closed before its proof could be submitted", "rejected");
            this.#journal.assertOpen();
            const frame = prepared.frame(proof);
            if (onProven)
                await onProven(summary);
            return await this.#sends.send({
                digest: summary.digest,
                kind: summary.kind,
                route: summary.route,
                amountAtoms: summary.amount_atoms,
                feeAtoms: summary.fee_atoms,
                validUntil: summary.valid_until_height,
                sources: summary.sources,
                inputs: summary.inputs.map((input) => `${input.transaction_id}:${input.output_index}`),
                to,
                stage: "sending",
                time: Date.now(),
                ownNoteCommitments: summary.own_note_commitments,
                frameHex: toHex(frame),
            });
        }
        finally {
            this.#proving.delete(summary.digest);
            prepared.free();
        }
    }
    /**
     * What an ENTER of `amount` would spend and what of it becomes private beyond the amount: an ENTER has no
     * public change, so the rest of its coins becomes a note of this account. Show the rest before `enter`.
     */
    planEnter(request) {
        const toItself = request.to === undefined || request.to === this.address;
        return this.#inTurn(async () => {
            const held = this.#reservedInputs();
            const coins = (await this.#coins()).filter((coin) => !held.has(`${coin.transactionId}:${coin.outputIndex}`));
            const plan = enterCoins(this.#wasm, coins, request.amount, toItself);
            return { spentAtoms: plan.inputs.reduce((sum, coin) => sum + coin.amount, 0n), restAtoms: plan.rest, feeAtoms: plan.fee };
        });
    }
    /**
     * Move public coins into notes. An ENTER has no public change: what its coins hold beyond the amount and the fee
     * becomes a note of this account. The smallest coin that covers the amount keeps larger coins public; pass the
     * `restAtoms` that `planEnter` showed, and the ENTER refuses coins that would make more private than that. With
     * `coins`, named `transactionId:outputIndex`, it spends exactly those, which must hold the amount and the fee.
     */
    async enter(request, options) {
        this.#sends.requireOutcomeStore();
        const toItself = request.to === undefined || request.to === this.address;
        const prepared = await this.#prepareEnter(request, options);
        return this.#proveAndSend(prepared, toItself ? null : request.to, options);
    }
    #prepareEnter(request, options) {
        const toItself = request.to === undefined || request.to === this.address;
        return this.#inTurn(async () => {
            // Refresh notes after the public input proofs advance finality.
            let inputs;
            if (request.coins !== undefined) {
                // Exact coins, such as the output a split made for this ENTER: only another statement may not hold them.
                const taken = new Set([...this.#sends.reservedInputs(), ...[...this.#proving.values()].flatMap((held) => held.inputs)]);
                inputs = [];
                for (const key of request.coins) {
                    if (taken.has(key))
                        throw new TenraiWalletError("a statement on its way spends this coin already", "rejected");
                    const coin = await this.#coin(key);
                    if (!coin)
                        throw new TenraiWalletError("a coin this ENTER spends is no longer available", "rejected");
                    inputs.push(coin);
                }
                const fee = BigInt(JSON.parse(this.#wasm.privateRules()).fee_atoms);
                if (inputs.reduce((sum, coin) => sum + coin.amount, 0n) !== request.amount + fee) {
                    throw new TenraiWalletError("these coins do not hold exactly the amount and the fee", "invalid");
                }
            }
            else {
                const held = this.#reservedInputs();
                const coins = (await this.#coins()).filter((coin) => !held.has(`${coin.transactionId}:${coin.outputIndex}`));
                const plan = enterCoins(this.#wasm, coins, request.amount, toItself);
                if (request.restAtoms !== undefined && plan.rest !== request.restAtoms) {
                    throw new TenraiWalletError("the coins changed since the review: plan the ENTER again", "rejected");
                }
                inputs = plan.inputs;
            }
            const manifest = JSON.stringify(await this.#client.transactions.manifest());
            const enter = JSON.stringify({
                amount: request.amount.toString(),
                coins: inputs.map((coin) => ({
                    transaction_id: coin.transactionId,
                    output_index: String(coin.outputIndex),
                    amount: coin.amount.toString(),
                    account: String(this.#account),
                    branch: coin.branch,
                    index: String(coin.index),
                })),
                ...(toItself ? {} : { to: request.to }),
            });
            return this.#atNewestHead(async () => {
                await this.#ready(toItself ? undefined : request.to, options);
                return this.#held(this.#scan.prepareEnter(this.#root, manifest, enter));
            });
        });
    }
    /** Send from two owned notes and return private change to this account. */
    async transfer(request, options) {
        this.#sends.requireOutcomeStore();
        const prepared = await this.#prepareTransfer(request, options);
        return this.#proveAndSend(prepared, request.to, options);
    }
    #prepareTransfer(request, options) {
        return this.#inTurn(() => this.#atNewestHead(async () => {
            await this.#ready(request.to, options);
            const reserved = this.#reservedNotes();
            this.#scan.beginSelection(request.amount.toString(), JSON.stringify(reserved));
            const plan = await inventoryQuery(this.#scan, this.#inventoryPages, () => this.#journal.assertOpen(), options);
            if (plan.problem !== undefined) {
                const reasons = {
                    not_enough: "the free notes do not cover the amount and the fee",
                    too_few_notes: "a transfer spends two notes and this wallet has fewer free; an ENTER adds one",
                    no_pair: "no two free notes cover this with a valid note left over",
                };
                throw new TenraiWalletError(reasons[plan.problem] ?? plan.problem, "insufficient");
            }
            if (!plan.sources || plan.sources.length !== 2)
                throw new TenraiWalletError("The local note selection is incomplete.", "invalid");
            this.#scan.beginSources(JSON.stringify(plan.sources), false);
            await inventoryQuery(this.#scan, this.#inventoryPages, () => this.#journal.assertOpen(), options);
            return this.#held(this.#scan.prepareTransfer(JSON.stringify({ to: request.to, amount: request.amount.toString(), reserved })));
        }));
    }
    /** Exit one or two notes to a public address after fees. */
    async exit(request, options) {
        this.#sends.requireOutcomeStore();
        const prepared = await this.#prepareExit(request, options, false);
        return this.#proveAndSend(prepared, request.to, options);
    }
    /** `ownSplit`: the conversion that keeps these notes for this EXIT spends them; other spends may not. */
    #prepareExit(request, options, ownSplit) {
        return this.#inTurn(() => this.#atNewestHead(async () => {
            await this.#ready(undefined, options);
            const reserved = ownSplit
                ? [...this.#sends.reservedNotes(), ...[...this.#proving.values()].flatMap((held) => held.notes)]
                : this.#reservedNotes();
            if (request.notes.some((note) => reserved.includes(note))) {
                throw new TenraiWalletError("a statement on its way spends this note already", "rejected");
            }
            this.#scan.beginSources(JSON.stringify(request.notes), false);
            await inventoryQuery(this.#scan, this.#inventoryPages, () => this.#journal.assertOpen(), options);
            return this.#held(this.#scan.prepareExit(JSON.stringify({ to: request.to, notes: request.notes })));
        }));
    }
    /** The running exact conversion, if one runs. */
    get conversion() { return this.#conversions.active; }
    /** Finished and stopped conversions, newest first. */
    get conversionHistory() { return this.#conversions.history; }
    /** Why the last attempt of a conversion step failed, while it waits to try again. */
    get conversionError() { return this.#conversions.lastError; }
    /**
     * What an exact ENTER of `amount` needs: coins that hold the amount and the fee exactly, or a split of `split`
     * atoms to this wallet first; see `Wallet.prepareSplit`.
     */
    planExactEnter(request) {
        const toItself = request.to === undefined || request.to === this.address;
        return this.#inTurn(async () => {
            const held = this.#reservedInputs();
            const coins = (await this.#coins()).filter((coin) => !held.has(`${coin.transactionId}:${coin.outputIndex}`));
            const fee = BigInt(JSON.parse(this.#wasm.privateRules()).fee_atoms);
            const plan = planExactEnter({
                coins, amountAtoms: request.amount, feeAtoms: fee,
                planner: (list) => JSON.parse(this.#wasm.planPrivateEnter(request.amount.toString(), toItself, JSON.stringify(list.map((coin) => coin.amount.toString())))),
            });
            if ("problem" in plan)
                throw new TenraiWalletError("the spendable coins do not cover the amount and the fee", "insufficient");
            if ("split" in plan)
                return { split: plan.split };
            return { coins: plan.coins.map((coin) => `${coin.transactionId}:${coin.outputIndex}`) };
        });
    }
    /**
     * What an exact EXIT of `amount` needs: notes that hold it and the fee exactly; or a private payment to this
     * account of `transfer` atoms that splits them off; or with one free note first an ENTER of `topup` atoms.
     */
    planExactExit(request) {
        return this.#inTurn(async () => {
            const rules = JSON.parse(this.#wasm.privateRules());
            const fee = BigInt(rules.fee_atoms);
            const reserved = new Set(this.#reservedNotes());
            const notes = (await this.#allNotes()).filter((note) => !reserved.has(note.note));
            const plan = planExactExit({ notes, amountAtoms: request.amount, exitFeeAtoms: fee, transferFeeAtoms: fee, minimumAtoms: BigInt(rules.minimum_note_atoms) });
            if ("problem" in plan) {
                throw new TenraiWalletError(`the free notes do not hold that much with all fees; at most ${plan.mostAtoms} atoms go out without a split`, "insufficient");
            }
            return plan;
        });
    }
    /**
     * Starts an exact conversion. With a split, `sendSplit` submits it after the conversion is written down, and
     * `splitPending` tells whether the wallet kept it although the answer was lost.
     */
    beginConversion(conversion, sendSplit, splitPending = () => false) {
        return this.#conversions.exclusive(async () => {
            await this.#conversions.begin(conversion);
            const split = conversion.steps[0];
            if (split?.kind !== "split")
                return;
            if (!sendSplit)
                throw new TenraiWalletError("a conversion with a split needs the split to send", "invalid");
            try {
                await sendSplit();
            }
            catch (error) {
                if (!splitPending(split.transactionId)) {
                    await this.#conversions.finish("stopped", "split_not_sent", error instanceof Error ? error.message : String(error));
                    throw error;
                }
            }
            await this.#conversions.editStep(0, (step) => { step.state = "sent"; });
        });
    }
    /** Moves the running conversion on: call it after each final cut and when the wallet comes back. */
    advanceConversion(publicSide, options) {
        return this.#conversions.advance(this.#conversionWorld(publicSide, options));
    }
    /** Lets a paused conversion go on. */
    resumeConversion() { return this.#conversions.exclusive(() => this.#conversions.setPaused(false)); }
    /** Ends a conversion between its steps; what its finished steps made stays where it is. */
    endConversion() {
        return this.#conversions.exclusive(async () => {
            if (!conversionEndable(this.#conversions.active) || this.#proving.size) {
                throw new TenraiWalletError("a step of the conversion is on its way; end it once that step is final", "rejected");
            }
            return this.#conversions.finish("stopped", "ended");
        });
    }
    async #allNotes() {
        const notes = [];
        let after;
        for (let pages = 0; pages < 64; pages += 1) {
            const page = await inventoryNotePage(this.#scan, this.#inventoryPages, after === undefined ? undefined : String(after), 128, () => this.#journal.assertOpen(), { signal: this.#journal.signal });
            notes.push(...page.notes);
            if (page.nextNote === null)
                break;
            after = page.nextNote;
        }
        return notes;
    }
    #conversionWorld(publicSide, options) {
        const fee = () => BigInt(JSON.parse(this.#wasm.privateRules()).fee_atoms);
        return {
            tip: () => publicSide.tip(),
            coin: (key) => this.#coin(key),
            transactionPending: (id) => publicSide.transactionPending(id),
            transactionKnown: (id) => publicSide.transactionKnown?.(id) ?? false,
            // The journal keeps a statement until a final cut runs it; after that the node says where it is.
            statementState: (digest) => (this.#sends.list().some((send) => send.digest === digest) ? "pending" : "missing"),
            statementStatus: async (digest) => {
                try {
                    const known = await this.#client.privateTransfers.statement(digest, { signal: this.#journal.signal, maxResponseBytes: 64 * 1024 });
                    return known.height === null ? "pooled" : "final";
                }
                catch (error) {
                    if (error instanceof TenraiApiError && error.status === 404)
                        return "unknown";
                    throw error;
                }
            },
            notes: () => this.#inTurn(async () => {
                const reserved = new Set(this.#sends.reservedNotes());
                return (await this.#allNotes()).filter((note) => !reserved.has(note.note));
            }),
            refreshNotes: () => { void this.refresh().catch(() => { }); },
            ready: () => !this.#closed,
            proving: () => this.#proving.size > 0,
            feeAtoms: fee,
            ownPrivateAddress: () => this.address,
            prove: async (kind, params, onProven) => {
                let prepared;
                try {
                    prepared = kind === "enter"
                        ? await this.#prepareEnter({ amount: params.amountAtoms, coins: params.coins, ...(params.to ? { to: params.to } : {}) }, options)
                        : kind === "transfer"
                            ? await this.#prepareTransfer({ to: params.to, amount: params.amountAtoms }, options)
                            : await this.#prepareExit({ to: params.to, notes: params.notes }, options, true);
                }
                catch (error) {
                    // Not ready yet, for example a lost line or a busy scan: the conversion tries again later.
                    if (error && typeof error === "object")
                        error.conversionPreparing = true;
                    throw error;
                }
                const summary = JSON.parse(prepared.summary());
                const spends = summary.inputs.map((input) => `${input.transaction_id}:${input.output_index}`);
                if (summary.amount_atoms !== params.amountAtoms.toString()
                    || (kind === "enter" && (spends.length !== params.coins.length || spends.some((key) => !params.coins.includes(key))))) {
                    this.#proving.delete(summary.digest);
                    prepared.free();
                    throw new TenraiWalletError("the prepared step does not match the reviewed amount", "invalid");
                }
                await this.#proveAndSend(prepared, kind === "transfer" ? params.to : params.to, options, onProven);
                return true;
            },
            settled: (row) => publicSide.settled?.(row),
        };
    }
    /** Retained statements and their input holds. */
    onTheWay() {
        return this.#sends.list();
    }
    /** Settled transactions and received payments, newest first. */
    recent() {
        return this.#sends.recent();
    }
    /** Reconcile retained statements at the latest verified cut and retry executable originals. */
    check(tip) {
        return this.#checkPending(tip, false);
    }
    /** Reconcile registration funding independently of note recovery. */
    checkRegistrations() {
        return this.#checkPending(0, true);
    }
    #checkPending(tip, registrationsOnly) {
        return this.#inTurn(async () => {
            if (this.#sends.list().some((send) => send.kind === "private_register"))
                await this.#advanceRegistrationHead();
            const outcomes = await this.#sends.check(tip, registrationsOnly);
            for (const outcome of outcomes) {
                if (outcome.outcome === "final" || outcome.outcome === "expired" || outcome.outcome === "unknown")
                    this.#resolved(outcome.send.digest);
            }
            return outcomes;
        });
    }
    /** Ambiguous outcomes remain queryable after their expired active holds are closed. */
    unknownOutcome(digest) { return this.#inTurn(() => this.#sends.unknown(digest)); }
    unknownOutcomes(options = {}) { return this.#inTurn(() => this.#sends.unknownPage(options.after, options.limit)); }
    /** Retries a reviewed statement with the original stored proof and digest. */
    retry(digest) {
        return this.#inTurn(async () => {
            if (this.#sends.list().some((send) => send.digest === digest && send.kind === "private_register"))
                await this.#advanceRegistrationHead();
            return this.#sends.retry(digest);
        });
    }
    async #save() {
        if (this.#closed)
            throw new TenraiWalletError("the private scan is closed", "rejected");
        const sealed = this.#scan.seal();
        try {
            await this.#store.write("state", sealed);
            if (this.#closed)
                throw new TenraiWalletError("the private scan is closed", "rejected");
            await this.#store.write("mark", this.#scan.mark());
            this.#lastSaved = sealed;
            return sealed;
        }
        catch (error) {
            this.#storageFailed = true;
            throw error;
        }
    }
    /** Whether a statement on its way spends this transparent output, named `transactionId:outputIndex`. */
    /** Bounded retained/proving public input IDs for indexed balance selection. */
    heldCoinKeys() { return this.#closed ? this.#retained() : this.#reservedInputs(); }
    holdsCoin(outpoint) {
        return (this.#closed ? this.#retained() : this.#reservedInputs()).has(outpoint);
    }
    #retained() {
        if (!this.#retainedInputs) {
            throw new TenraiWalletError("the private holds of this closed scan are unknown; reopen the private store before spending", "rejected");
        }
        return this.#retainedInputs;
    }
    /** Frees scan keys; executable pending ENTER frames retain their public outpoint holds. */
    close() {
        if (this.#closing)
            return this.#closing;
        try {
            this.#retainedInputs = new Set([...this.#sends.reservedInputs(), ...this.#conversions.heldKeys()]);
        }
        catch {
            this.#retainedInputs = undefined;
        }
        this.#conversions.close();
        let resolve;
        let reject;
        this.#closing = new Promise((yes, no) => { resolve = yes; reject = no; });
        void this.#closing.catch(() => { });
        this.#closed = true;
        this.#stopped.abort(new TenraiWalletError("the private scan closed", "rejected"));
        const sendsClosed = this.#sends.close();
        const freed = Promise.all([this.#turn, sendsClosed]).then(() => {
            for (const quote of this.#registrationQuotes.keys())
                this.cancelRegistration(quote);
            this.#registrationStatusScan?.free();
            this.#registrationStatusScan = undefined;
            this.#registrationPlanScan?.free();
            this.#registrationPlanScan = undefined;
            this.#scan.free();
            if (this.#ownsLocalPages)
                this.#localPages?.close?.();
            if (this.#ownsInventoryPages)
                this.#inventoryPages?.close?.();
        });
        if (this.#ownsJournal)
            this.#journal.close();
        void Promise.all([freed, this.#ownsJournal ? this.#journal.closed : this.#journal.drained()]).then(() => resolve(), reject);
        return this.#closing;
    }
}
/**
 * The coins an ENTER of `amount` spends and what is left of them: the smallest coin that covers the amount and the fee
 * alone, so that larger coins stay public; without one, the largest coins first, by the rule every wallet follows.
 */
function enterCoins(wasm, coins, amount, toItself) {
    const fee = BigInt(JSON.parse(wasm.privateRules()).fee_atoms);
    const plan = (list) => JSON.parse(wasm.planPrivateEnter(amount.toString(), toItself, JSON.stringify(list.map((coin) => coin.amount.toString()))));
    const covering = coins.filter((coin) => coin.amount >= amount + fee).sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0));
    for (const coin of covering) {
        const single = plan([coin]);
        if (single.problem === undefined && single.inputs !== undefined)
            return { inputs: [coin], rest: BigInt(single.rest_atoms ?? "0"), fee };
    }
    const all = plan(coins);
    if (all.problem !== undefined || all.inputs === undefined) {
        throw new TenraiWalletError(all.problem === "not_enough"
            ? "the spendable coins do not cover the amount and the fee"
            : "seven coins do not cover this with a valid note left over; compound them first", all.problem === "not_enough" ? "insufficient" : "compound-needed");
    }
    return { inputs: all.inputs.map((index) => coins[index]), rest: BigInt(all.rest_atoms ?? "0"), fee };
}
function toHex(bytes) {
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
/** What the scan says when this node does not hold what this wallet needs; a synchronized full or pruned node does. */
const HISTORY_NOT_HELD = /does not hold the notes|proves no spends/;
function refusal(error) {
    if (error instanceof TenraiApiError ||
        error instanceof TenraiNetworkError ||
        error instanceof TenraiTimeoutError ||
        error instanceof TenraiWalletError) {
        return error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return new TenraiWalletError(message, HISTORY_NOT_HELD.test(message) ? "history-not-held" : "invalid");
}
