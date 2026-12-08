import assert from "node:assert/strict";
import test from "node:test";
import { nextOutgoing } from "../src/wallet/messengerQueue.ts";

const outgoing = (id, request, kind = "message") => ({
  id, kind, to: null, request, text: id, created: 0, transactionId: null, failed: null,
});
const chats = [{ request: "one", chatId: "chat1" }, { request: "two", chatId: "chat2" }];

test("a message waiting on reserved coins leaves other chats free to send in order", () => {
  const first = outgoing("first", "one");
  const following = outgoing("next", "one");
  const other = outgoing("other", "two");
  const queue = [first, following, other];
  const pending = new Set(["original"]);
  const waits = new WeakMap([[first, { heldBy: new Set(pending), retryAt: 5500 }]]);
  assert.deepEqual(nextOutgoing(queue, chats, waits, pending, 1000), { item: other, retryAt: 5500 });
  assert.deepEqual(nextOutgoing([first, following], chats, waits, pending, 1000), { item: null, retryAt: 5500 });
  assert.equal(nextOutgoing(queue, chats, waits, new Set(["other original"]), 1000).item, first);
  assert.equal(nextOutgoing(queue, chats, waits, pending, 5500).item, first);
});

test("a reply still follows its accept when that chat is waiting for coins", () => {
  const accept = outgoing("accept", "one", "accept");
  const reply = outgoing("reply", "one");
  const other = outgoing("other", "two");
  const pending = new Set(["original"]);
  const waits = new WeakMap([[accept, { heldBy: new Set(pending), retryAt: 5500 }]]);
  const list = [{ request: "one", chatId: null }, chats[1]];
  assert.equal(nextOutgoing([accept, reply, other], list, waits, pending, 1000).item, other);
  assert.equal(nextOutgoing([{ ...accept, transactionId: "accepted" }, reply], list, waits, pending, 1000).item, reply);
});
