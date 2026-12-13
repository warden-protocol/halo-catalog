import { randomBytes } from "node:crypto";
import { writeFileAtomic } from "../../../src/atomic.js";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Wallet, type HDNodeWallet } from "ethers";

/**
 * The tester's local wallet. Created automatically on first run:
 *   keystore.json   — standard encrypted JSON keystore (scrypt), includes the mnemonic
 *   passphrase.bin  — a random passphrase, encrypted with Electron safeStorage (macOS keychain)
 * The passphrase never reaches the renderer. If safeStorage is unavailable (or in tests,
 * HALO_MODELS_PLAIN_PASSPHRASE=1) the passphrase is stored as plain text and the UI says so.
 */

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

const PLAIN_PREFIX = Buffer.from("plain:");

export class LocalWallet {
  private wallet: Wallet | HDNodeWallet | null = null;
  private unlocking: Promise<Wallet | HDNodeWallet> | null = null;
  private keychain = false;

  constructor(
    private readonly dir: string,
    private readonly safeStorage: SafeStorageLike,
  ) {}

  private get keystoreFile() {
    return join(this.dir, "keystore.json");
  }
  private get passFile() {
    return join(this.dir, "passphrase.bin");
  }

  private useKeychain(): boolean {
    return process.env.HALO_MODELS_PLAIN_PASSPHRASE !== "1" && this.safeStorage.isEncryptionAvailable();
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
    return this.keychain;
  }

  /** The passphrase that opens the keystore on disk. */
  private async passphrase(): Promise<string> {
    const sealed = await readFile(this.passFile);
    if (sealed.subarray(0, PLAIN_PREFIX.length).equals(PLAIN_PREFIX)) {
      this.keychain = false;
      return sealed.subarray(PLAIN_PREFIX.length).toString("utf8");
    }
    this.keychain = true;
    return this.safeStorage.decryptString(sealed);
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
    const passphrase = await this.passphrase();
    const json = await next.encrypt(passphrase);
    const kept = join(this.dir, `keystore.replaced-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    await copyFile(this.keystoreFile, kept);
    await writeAtomic(this.keystoreFile, json);
    this.wallet = next;
    return { from: current.address, to: next.address, kept };
  }

  private async loadOrCreate(): Promise<Wallet | HDNodeWallet> {
    const keystore = await readFile(this.keystoreFile, "utf8").catch(() => null);
    if (keystore) {
      this.wallet = await Wallet.fromEncryptedJson(keystore, await this.passphrase());
      return this.wallet;
    }
    const wallet = Wallet.createRandom();
    const passphrase = randomBytes(32).toString("base64url");
    this.keychain = this.useKeychain();
    const sealed = this.keychain
      ? this.safeStorage.encryptString(passphrase)
      : Buffer.concat([PLAIN_PREFIX, Buffer.from(passphrase, "utf8")]);
    const json = await wallet.encrypt(passphrase);
    await mkdir(this.dir, { recursive: true });
    // Passphrase first: a keystore without its passphrase would be unrecoverable.
    await writeAtomic(this.passFile, sealed);
    await writeAtomic(this.keystoreFile, json);
    this.wallet = wallet;
    return wallet;
  }

  async backup(): Promise<{ address: string; privateKey: string; mnemonic: string | null }> {
    const w = await this.signer();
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
