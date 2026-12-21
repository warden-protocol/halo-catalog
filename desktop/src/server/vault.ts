import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import type { SafeStorageLike } from "../main/secrets.js";

/**
 * Seals the server's secrets at rest (the wallet's passphrase, the Hugging Face token) with a key
 * derived from the admin password. It stands where the macOS keychain stands in the Mac app: the
 * files in the data folder are useless without the password the container was started with.
 *
 *   sealed = "hcv1" | salt (16) | nonce (12) | tag (16) | ciphertext        (AES-256-GCM, scrypt key)
 *
 * The derived key is kept per salt, so the password is stretched once per stored secret.
 */

const MAGIC = Buffer.from("hcv1");
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

export class PasswordVault implements SafeStorageLike {
  private keys = new Map<string, Buffer>();

  constructor(private readonly password: string) {
    if (!password) throw new Error("a password is required to seal secrets");
  }

  private key(salt: Buffer): Buffer {
    const id = salt.toString("hex");
    let k = this.keys.get(id);
    if (!k) {
      k = scryptSync(this.password, salt, 32, SCRYPT);
      this.keys.set(id, k);
    }
    return k;
  }

  isEncryptionAvailable(): boolean {
    return true;
  }

  encryptString(plain: string): Buffer {
    const salt = randomBytes(16);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(salt), nonce);
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return Buffer.concat([MAGIC, salt, nonce, cipher.getAuthTag(), body]);
  }

  decryptString(sealed: Buffer): string {
    if (sealed.length < MAGIC.length + 44 || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("this secret was not sealed by this server");
    const salt = sealed.subarray(4, 20);
    const nonce = sealed.subarray(20, 32);
    const tag = sealed.subarray(32, 48);
    const decipher = createDecipheriv("aes-256-gcm", this.key(salt), nonce);
    decipher.setAuthTag(tag);
    try {
      return Buffer.concat([decipher.update(sealed.subarray(48)), decipher.final()]).toString("utf8");
    } catch {
      throw new Error("the password doesn't open this data folder's secrets (it was sealed with another password)");
    }
  }
}
