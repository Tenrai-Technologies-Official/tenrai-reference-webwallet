import assert from "node:assert/strict";
import { test } from "node:test";
import { History } from "../src/wallet/history.ts";

test("encrypted messenger frames reopen independently of the activity record", async (t) => {
  const saved = new Map();
  const written = Promise.withResolvers();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key) => saved.get(key) ?? null,
    setItem(key, value) { saved.set(key, value); written.resolve(key); },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  const secret = { mnemonic: "local test wallet", passphrase: "offline" };
  const history = await History.open(secret, "development");
  const frame = {
    transactionId: "a7".repeat(48), payloadHex: "0054524d0101" + "cc".repeat(800),
    sent: false, inputs: ["dtrai1qqqqqqqq"], to: "dtrai1pppppppp", height: 23, time: null,
  };
  assert.equal(await history.setFrames([frame]), true);
  const key = await written.promise;
  assert.equal(saved.size, 1);
  assert.ok(!saved.get(key).includes(frame.payloadHex));
  const reopened = await History.open(secret, "development");
  assert.deepEqual(reopened.frames, [frame]);
  const other = await History.open({ ...secret, passphrase: "other" }, "development");
  assert.deepEqual(other.frames, []);
  const row = JSON.parse(saved.get(key));
  row.data = (row.data[0] === "A" ? "B" : "A") + row.data.slice(1);
  const tampered = JSON.stringify(row);
  saved.set(key, tampered);
  const damaged = await History.open(secret, "development");
  assert.deepEqual(damaged.frames, []);
  assert.equal(await damaged.setFrames([frame]), false);
  assert.equal(saved.get(key), tampered);
  const write = localStorage.setItem;
  localStorage.setItem = () => { throw Error("full"); };
  assert.equal(await other.setFrames([frame]), false);
  localStorage.setItem = write;
  assert.equal(await other.setFrames([frame]), true);
  assert.equal(saved.size, 2);
});
