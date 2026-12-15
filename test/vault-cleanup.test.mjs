import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import test from "node:test";
import { open, save } from "../src/vault.ts";

function capture(t, failure) {
  const buffers = [];
  let row;
  const subtle = {
    importKey(format, bytes, ...args) {
      buffers.push(bytes);
      if (failure === "import") throw new Error("import failed");
      return webcrypto.subtle.importKey(format, bytes, ...args);
    },
    deriveKey: webcrypto.subtle.deriveKey.bind(webcrypto.subtle),
    encrypt(algorithm, key, bytes) {
      buffers.push(bytes);
      if (failure === "encrypt") throw new Error("encryption failed");
      return webcrypto.subtle.encrypt(algorithm, key, bytes);
    },
    async decrypt(...args) {
      const plain = await webcrypto.subtle.decrypt(...args);
      buffers.push(new Uint8Array(plain));
      return plain;
    },
  };
  for (const [name, value] of Object.entries({
    crypto: { subtle, getRandomValues: webcrypto.getRandomValues.bind(webcrypto) },
    localStorage: { setItem(_, value) { row = value; }, getItem() { return row; } },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  return buffers;
}

const secret = { mnemonic: "fixture only", passphrase: "test" };
const password = "public fixture only";

test("saving and reopening clears all temporary password and plaintext buffers", async (t) => {
  const buffers = capture(t);
  await save(secret, password, "development");
  assert.deepEqual(await open(password), { secret, network: "development" });
  assert.equal(buffers.length, 4);
  for (const bytes of buffers) assert.ok(bytes.length > 0 && bytes.every((byte) => byte === 0));
});

for (const failure of ["import", "encrypt"]) {
  test(`clears temporary buffers when ${failure} fails`, async (t) => {
    const buffers = capture(t, failure);
    await assert.rejects(save(secret, password, "development"), /failed/);
    assert.equal(buffers.length, failure === "import" ? 1 : 2);
    for (const bytes of buffers) assert.ok(bytes.every((byte) => byte === 0));
  });
}
