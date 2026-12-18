import { mkdir, readFile, unlink } from "node:fs/promises";
import { writeFileAtomic } from "../../../src/atomic.js";
import { join } from "node:path";

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/** Keeps the smoke test out of the login keychain. */
export const TEST_PLAIN_ENV = "HALO_MODELS_PLAIN_PASSPHRASE";

/** Should secrets skip the keychain? Only in a test or dev run that asks for it; a packaged app never does. */
export function plainSecretsForTests(isPackaged: boolean, value: string | undefined): boolean {
  return !isPackaged && value === "1";
}

// Only the desktop entrypoint can opt into this fixture. Failing to supply a provider
// must never select plaintext storage.
export const TEST_PLAINTEXT = Symbol("test-only plaintext storage");
export type SecretStorage = SafeStorageLike | typeof TEST_PLAINTEXT;

export const PLAIN_PREFIX = Buffer.from("plain:");

/** Check that a new seal opens before replacing the only copy of a secret on disk. */
export function sealSecret(storage: SecretStorage, value: string): Buffer {
  if (storage === TEST_PLAINTEXT) return Buffer.concat([PLAIN_PREFIX, Buffer.from(value)]);
  try {
    if (storage.isEncryptionAvailable() && storage.getSelectedStorageBackend?.() !== "basic_text") {
      const sealed = storage.encryptString(value);
      if (storage.decryptString(sealed) === value) return sealed;
    }
  } catch {
    // Keep details from the storage provider out of the UI and logs.
  }
  throw new Error("Secure storage is unavailable. Unlock it and try again.");
}

/** The Hugging Face token for gated models. Only the main process reads its value. */
export class TokenStore {
  private cached: string | null | undefined;
  private readonly file: string;
  private migrationPending = false;

  constructor(
    dir: string,
    private readonly safeStorage: SecretStorage,
  ) {
    this.file = join(dir, "hf-token.bin");
  }

  async load(): Promise<void> {
    const raw = await readFile(this.file).catch(() => null);
    this.cached = null;
    this.migrationPending = false;
    if (!raw) return;
    if (raw.subarray(0, PLAIN_PREFIX.length).equals(PLAIN_PREFIX)) {
      const token = raw.subarray(PLAIN_PREFIX.length).toString("utf8");
      if (this.safeStorage === TEST_PLAINTEXT) this.cached = token;
      else {
        try {
          await this.set(token);
        } catch {
          // Leave the original file alone. Settings can still remove it.
          this.migrationPending = true;
        }
      }
      return;
    }
    if (this.safeStorage === TEST_PLAINTEXT) return;
    try {
      this.cached = this.safeStorage.decryptString(raw);
    } catch {
      this.cached = null;
    }
  }

  /** The saved token, else HF_TOKEN from the environment. */
  get(): string | undefined {
    return this.cached || process.env.HF_TOKEN?.trim() || undefined;
  }

  isSet(): boolean {
    if (this.migrationPending) throw new Error("The old token is still unencrypted and won't be used. Unlock secure storage and restart, or remove it.");
    return !!this.get();
  }

  async set(token: string | null): Promise<void> {
    const t = token?.trim() ?? "";
    if (t && !/^[\w-]{8,200}$/.test(t)) throw new Error("That doesn't look like a Hugging Face token (it usually starts with hf_).");
    if (!t) {
      await unlink(this.file).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      });
      this.cached = null;
      this.migrationPending = false;
      return;
    }
    const sealed = sealSecret(this.safeStorage, t);
    await mkdir(join(this.file, ".."), { recursive: true });
    await writeFileAtomic(this.file, sealed, { mode: 0o600 });
    this.cached = t;
    this.migrationPending = false;
  }
}
