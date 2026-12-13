import { randomBytes } from "node:crypto";
import { writeFileAtomic } from "../../../src/atomic.js";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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

  private async loadOrCreate(): Promise<Wallet | HDNodeWallet> {
    const keystore = await readFile(this.keystoreFile, "utf8").catch(() => null);
    if (keystore) {
      const sealed = await readFile(this.passFile);
      let passphrase: string;
      if (sealed.subarray(0, PLAIN_PREFIX.length).equals(PLAIN_PREFIX)) {
        passphrase = sealed.subarray(PLAIN_PREFIX.length).toString("utf8");
        this.keychain = false;
      } else {
        passphrase = this.safeStorage.decryptString(sealed);
        this.keychain = true;
      }
      this.wallet = await Wallet.fromEncryptedJson(keystore, passphrase);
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

async function writeAtomic(file: string, data: string | Buffer) {
  await writeFileAtomic(file, data, { mode: 0o600 });
}
