import { randomBytes } from "node:crypto";
import { writeFileAtomic } from "../../../src/atomic.js";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Wallet, type HDNodeWallet } from "ethers";
import { PLAIN_PREFIX, sealSecret, TEST_PLAINTEXT, type SecretStorage } from "./secrets.js";

/**
 * The local wallet. Created automatically on first run:
 *   keystore.json   — standard encrypted JSON keystore (scrypt), includes the mnemonic
 *   passphrase.bin  — a random passphrase, encrypted with Electron safeStorage (macOS keychain)
 * The passphrase never reaches the renderer. Older plaintext passphrases are sealed on unlock.
 */
export class LocalWallet {
  private wallet: Wallet | HDNodeWallet | null = null;
  private unlocking: Promise<Wallet | HDNodeWallet> | null = null;

  constructor(
    private readonly dir: string,
    private readonly safeStorage: SecretStorage,
  ) {}

  private get keystoreFile() {
    return join(this.dir, "keystore.json");
  }
  private get passFile() {
    return join(this.dir, "passphrase.bin");
  }

  /** Load the wallet, creating it on first run. Safe to call concurrently. */
  signer(): Promise<Wallet | HDNodeWallet> {
    if (this.wallet) return Promise.resolve(this.wallet);
    this.unlocking ??= this.loadOrCreate().finally(() => {
      this.unlocking = null;
    });
    return this.unlocking;
  }

  keychainProtected(): boolean {
    return !!this.wallet && this.safeStorage !== TEST_PLAINTEXT;
  }

  private async passphrase(): Promise<{ value: string; plain: boolean }> {
    const sealed = await readFile(this.passFile);
    if (sealed.subarray(0, PLAIN_PREFIX.length).equals(PLAIN_PREFIX)) {
      return { value: sealed.subarray(PLAIN_PREFIX.length).toString("utf8"), plain: true };
    }
    if (this.safeStorage === TEST_PLAINTEXT) throw new Error("A test run can't use a protected wallet.");
    return { value: this.safeStorage.decryptString(sealed), plain: false };
  }

  private async openExisting(keystore: string, backupOnly = false): Promise<Wallet | HDNodeWallet> {
    const { value, plain } = await this.passphrase();
    const wallet = await Wallet.fromEncryptedJson(keystore, value);
    if (plain && this.safeStorage !== TEST_PLAINTEXT && !backupOnly) {
      // Keep the same passphrase so it still opens every replaced wallet. Verify the keystore
      // and the new seal before touching the old file, and only then allow signing.
      try {
        await writeAtomic(this.passFile, sealSecret(this.safeStorage, value));
      } catch {
        throw new Error("The wallet passphrase is still unencrypted. Unlock secure storage and restart, or use Show backup in Settings to recover the wallet.");
      }
    }
    return wallet;
  }

  /**
   * Use a wallet the person already has, in place of this app's: its private key or its recovery
   * phrase. The new wallet is sealed with the same passphrase, so only the keystore file changes,
   * in one atomic step. The wallet it replaces is kept beside it (keystore.replaced-<time>.json,
   * opened by the same passphrase), never deleted. Returns the old and new addresses.
   */
  async replace(secret: string): Promise<{ from: string; to: string; kept: string | null }> {
    const next = walletFromSecret(secret);
    const current = await this.signer();
    if (current.address === next.address) return { from: current.address, to: next.address, kept: null };
    const { value, plain } = await this.passphrase();
    if (plain && this.safeStorage !== TEST_PLAINTEXT) throw new Error("Restart the app to protect the wallet before replacing it.");
    const json = await next.encrypt(value);
    const kept = join(this.dir, `keystore.replaced-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    await copyFile(this.keystoreFile, kept);
    await writeAtomic(this.keystoreFile, json);
    this.wallet = next;
    return { from: current.address, to: next.address, kept };
  }

  private async loadOrCreate(): Promise<Wallet | HDNodeWallet> {
    const keystore = await readFile(this.keystoreFile, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return null;
    });
    if (keystore !== null) {
      this.wallet = await this.openExisting(keystore);
      return this.wallet;
    }
    const passphrase = randomBytes(32).toString("base64url");
    const sealed = sealSecret(this.safeStorage, passphrase);
    const wallet = Wallet.createRandom();
    const json = await wallet.encrypt(passphrase);
    await mkdir(this.dir, { recursive: true });
    // Passphrase first: a keystore without its passphrase would be unrecoverable.
    await writeAtomic(this.passFile, sealed);
    await writeAtomic(this.keystoreFile, json);
    this.wallet = wallet;
    return wallet;
  }

  async backup(): Promise<{ address: string; privateKey: string; mnemonic: string | null }> {
    // Called after the person confirms. Allow recovery even if migration failed, without
    // caching an unprotected signer or creating a new wallet in place of a missing one.
    const w = this.wallet ?? (await this.openExisting(await readFile(this.keystoreFile, "utf8"), true));
    const mnemonic = "mnemonic" in w && w.mnemonic ? w.mnemonic.phrase : null;
    return { address: w.address, privateKey: w.privateKey, mnemonic };
  }
}

/**
 * A wallet from what a person pastes: a private key (64 hex characters, with or without 0x) or a
 * recovery phrase (12 to 24 words). Errors never repeat what was pasted.
 */
export function walletFromSecret(secret: string): Wallet | HDNodeWallet {
  const s = String(secret).trim();
  const hex = s.replace(/^0x/i, "");
  try {
    if (/^[0-9a-fA-F]{64}$/.test(hex)) return new Wallet(`0x${hex}`);
    const words = s.toLowerCase().split(/\s+/).filter(Boolean);
    if ([12, 15, 18, 21, 24].includes(words.length)) return Wallet.fromPhrase(words.join(" "));
  } catch {
    throw new Error("That private key or recovery phrase isn't valid. Check it for a missing or wrong word or character.");
  }
  throw new Error("Paste a private key (64 hex characters) or a recovery phrase (12 or 24 words).");
}

async function writeAtomic(file: string, data: string | Buffer) {
  await writeFileAtomic(file, data, { mode: 0o600 });
}
