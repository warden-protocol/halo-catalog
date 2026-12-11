import { Wallet, type HDNodeWallet } from "ethers";
import { readFile } from "node:fs/promises";

/**
 * Load the publisher wallet. Either:
 *   HALO_SHARE_PRIVATE_KEY=0x...                      (dev / test mesh only), or
 *   --keystore <path> with HALO_SHARE_PASSPHRASE set (an encrypted JSON keystore, e.g. a Halo operator keystore).
 */
export async function loadSigner(keystorePath?: string): Promise<Wallet | HDNodeWallet> {
  if (keystorePath) {
    const passphrase = process.env.HALO_SHARE_PASSPHRASE;
    if (!passphrase) throw new Error("set HALO_SHARE_PASSPHRASE to unlock the keystore");
    return Wallet.fromEncryptedJson(await readFile(keystorePath, "utf8"), passphrase);
  }
  const key = process.env.HALO_SHARE_PRIVATE_KEY;
  if (!key) throw new Error("no wallet: pass --keystore <path> or set HALO_SHARE_PRIVATE_KEY");
  return new Wallet(key);
}
