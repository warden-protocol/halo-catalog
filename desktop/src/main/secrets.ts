import { mkdir, readFile, unlink } from "node:fs/promises";
import { writeFileAtomic } from "../../../src/atomic.js";
import { join } from "node:path";
import type { SafeStorageLike } from "./wallet.js";

/**
 * The Hugging Face token for gated models. Kept in hf-token.bin, encrypted with Electron
 * safeStorage (the macOS keychain) when available; never sent to the renderer, never logged,
 * and only ever sent to huggingface.co. HF_TOKEN in the environment works too.
 */
/** Keeps tests out of the login keychain (the wallet honours it too). Honoured only by an app that is not packaged. */
export const TEST_PLAIN_ENV = "HALO_MODELS_PLAIN_PASSPHRASE";

/** Should secrets skip the keychain? Only in a test or dev run that asks for it; a packaged app never does. */
export function plainSecretsForTests(isPackaged: boolean, value: string | undefined): boolean {
  return !isPackaged && value === "1";
}

export class TokenStore {
  private cached: string | null | undefined;
  private readonly file: string;

  /**
   * `opts.plain` (tests only, see plainSecretsForTests) keeps this store away from the keychain:
   * nothing is encrypted or decrypted with safeStorage, so no keychain item is read or created.
   */
  constructor(
    dir: string,
    private readonly safeStorage: SafeStorageLike,
    private readonly opts: { plain?: boolean } = {},
  ) {
    this.file = join(dir, "hf-token.bin");
  }

  async load(): Promise<void> {
    const raw = await readFile(this.file).catch(() => null);
    if (!raw) {
      this.cached = null;
      return;
    }
    try {
      const plain = raw.subarray(0, 6).toString() === "plain:";
      // In a test run a keychain-sealed token is left alone (unread), never decrypted.
      this.cached = plain ? raw.subarray(6).toString("utf8") : this.opts.plain ? null : this.safeStorage.decryptString(raw);
    } catch {
      this.cached = null;
    }
  }

  /** The saved token, else HF_TOKEN from the environment. */
  get(): string | undefined {
    return this.cached || process.env.HF_TOKEN?.trim() || undefined;
  }

  isSet(): boolean {
    return !!this.get();
  }

  async set(token: string | null): Promise<void> {
    const t = token?.trim() ?? "";
    if (t && !/^[\w-]{8,200}$/.test(t)) throw new Error("That doesn't look like a Hugging Face token (it usually starts with hf_).");
    if (!t) {
      await unlink(this.file).catch(() => undefined);
      this.cached = null;
      return;
    }
    const sealed = !this.opts.plain && this.safeStorage.isEncryptionAvailable() ? this.safeStorage.encryptString(t) : Buffer.concat([Buffer.from("plain:"), Buffer.from(t, "utf8")]);
    await mkdir(join(this.file, ".."), { recursive: true });
    await writeFileAtomic(this.file, sealed, { mode: 0o600 });
    this.cached = t;
  }
}
