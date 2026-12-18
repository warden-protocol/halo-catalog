import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Wallet } from "ethers";
import { TEST_PLAINTEXT, TEST_PLAIN_ENV, TokenStore } from "../src/main/secrets.js";
import { LocalWallet } from "../src/main/wallet.js";
import { PasswordVault } from "../src/server/vault.js";

export async function protectedStorageChecks(work: string, check: (name: string, fn: () => Promise<void>) => Promise<void>) {
  const unavailable = {
    isEncryptionAvailable: () => false,
    encryptString: (): never => assert.fail("unexpected encryption"),
    decryptString: (): never => assert.fail("unexpected decryption"),
  };
  await check("secrets: unavailable or unprotected storage prevents both new writes", async () => {
    const dir = join(work, "unavailable");
    const basic = { ...unavailable, isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "basic_text" };
    // Outside an unpackaged app the variable alone has no authority, including on the server.
    const previous = process.env[TEST_PLAIN_ENV];
    process.env[TEST_PLAIN_ENV] = "1";
    try {
      for (const storage of [unavailable, basic]) {
        await assert.rejects(new LocalWallet(dir, storage).signer(), /Secure storage/);
        await assert.rejects(new TokenStore(dir, storage).set("sample_token"), /Secure storage/);
        assert.equal(existsSync(dir), false);
      }
    } finally {
      if (previous === undefined) delete process.env[TEST_PLAIN_ENV];
      else process.env[TEST_PLAIN_ENV] = previous;
    }
  });

  await check("wallet: migration preserves the wallet, allows confirmed recovery on failure and retries safely", async () => {
    const dir = join(work, "legacy-wallet");
    const legacy = new LocalWallet(dir, TEST_PLAINTEXT);
    const address = (await legacy.signer()).address;
    const passFile = join(dir, "passphrase.bin");
    const keyFile = join(dir, "keystore.json");
    const passBefore = readFileSync(passFile);
    const keyBefore = readFileSync(keyFile);
    assert.equal(passBefore.subarray(0, 6).toString(), "plain:");
    assert.equal(legacy.keychainProtected(), false);
    const blocked = new LocalWallet(dir, unavailable);
    await assert.rejects(blocked.signer(), /Show backup/);
    assert.equal((await blocked.backup()).address, address);
    assert.equal(blocked.keychainProtected(), false);
    await assert.rejects(blocked.replace(Wallet.createRandom().privateKey), /Show backup/);
    assert.deepEqual(readFileSync(passFile), passBefore);
    const vault = new PasswordVault("fixture");
    const migrated = new LocalWallet(dir, vault);
    const [one, two] = await Promise.all([migrated.signer(), migrated.signer()]);
    assert.equal(one.address, address);
    assert.equal(two, one);
    assert.equal(migrated.keychainProtected(), true);
    assert.deepEqual(readFileSync(keyFile), keyBefore);
    assert.equal(vault.decryptString(readFileSync(passFile)), passBefore.subarray(6).toString());
    assert.equal((await new LocalWallet(dir, vault).signer()).address, address);
    await assert.rejects(new LocalWallet(dir, TEST_PLAINTEXT).signer(), /protected wallet/);
  });

  await check("wallet: an empty keystore is left alone", async () => {
    const dir = join(work, "empty-keystore");
    mkdirSync(dir);
    writeFileSync(join(dir, "keystore.json"), "");
    writeFileSync(join(dir, "passphrase.bin"), "plain:fixture");
    await assert.rejects(new LocalWallet(dir, new PasswordVault("fixture")).signer());
    assert.equal(readFileSync(join(dir, "keystore.json"), "utf8"), "");
    assert.equal(readFileSync(join(dir, "passphrase.bin"), "utf8"), "plain:fixture");
  });

  await check("token store: an old token is used only after its new seal opens, or can be removed", async () => {
    const dir = join(work, "legacy-token");
    const file = join(dir, "hf-token.bin");
    const token = "sample_token";
    await new TokenStore(dir, TEST_PLAINTEXT).set(token);
    const broken = { isEncryptionAvailable: () => true, encryptString: () => Buffer.from("sealed"), decryptString: () => "wrong" };
    const store = new TokenStore(dir, broken);
    await store.load();
    assert.throws(() => store.isSet(), /unencrypted/);
    assert.ok(store.get() === (process.env.HF_TOKEN?.trim() || undefined));
    await assert.rejects(store.set("new_token"), /Secure storage/);
    assert.equal(readFileSync(file, "utf8"), "plain:" + token);
    const vault = new PasswordVault("fixture");
    const migrated = new TokenStore(dir, vault);
    await migrated.load();
    assert.equal(migrated.get(), token);
    assert.equal(vault.decryptString(readFileSync(file)), token);
    const reopened = new TokenStore(dir, vault);
    await reopened.load();
    assert.equal(reopened.get(), token);
    await new TokenStore(dir, TEST_PLAINTEXT).set(token);
    await store.load();
    await store.set(null);
    assert.equal(existsSync(file), false);
    assert.doesNotThrow(() => store.isSet());
  });
}
