import { getAddress, verifyMessage, type Signer } from "ethers";
import canonicalizeModule from "canonicalize";

const canonicalize = canonicalizeModule as unknown as (value: unknown) => string | undefined;

/**
 * Off-chain messages exchanged with indexers. Any indexer accepts them; they are signed
 * with EIP-191 by the seeder's wallet, so they can be gossiped between indexers too.
 */

/** "I am seeding these blob torrents at this BitTorrent endpoint." */
export interface SeedClaim {
  type: "halo-models/seed-claim";
  version: 1;
  address: string; // seeder wallet
  endpoint: string; // "host:port" where the seeder's torrent client accepts BitTorrent connections
  infohashes: string[]; // v1 infohashes (40 hex) of the blob torrents being seeded
  timestamp: number; // unix seconds; claims expire after SEED_CLAIM_TTL_SECONDS
}

export interface SignedSeedClaim {
  claim: SeedClaim;
  signature: string;
}

export const SEED_CLAIM_TTL_SECONDS = 15 * 60;
export const MAX_INFOHASHES_PER_CLAIM = 512;

export function seedClaimMessage(claim: SeedClaim): string {
  const json = canonicalize(claim);
  if (!json) throw new Error("claim cannot be canonicalized");
  return `halo-models seed claim\n${json}`;
}

export async function signSeedClaim(claim: SeedClaim, signer: Signer): Promise<SignedSeedClaim> {
  if (getAddress(claim.address) !== getAddress(await signer.getAddress())) throw new Error("claim address != signer");
  return { claim, signature: await signer.signMessage(seedClaimMessage(claim)) };
}

/** Validate structure, freshness and signature. Returns the checksummed seeder address. */
export function verifySeedClaim(s: SignedSeedClaim, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const c = s.claim;
  if (c?.type !== "halo-models/seed-claim" || c.version !== 1) throw new Error("not a seed claim");
  if (!/^[A-Za-z0-9.\-]+:\d{1,5}$/.test(c.endpoint) && !/^\[[0-9a-fA-F:]+\]:\d{1,5}$/.test(c.endpoint)) {
    throw new Error("bad endpoint");
  }
  if (!Array.isArray(c.infohashes) || c.infohashes.length === 0 || c.infohashes.length > MAX_INFOHASHES_PER_CLAIM) {
    throw new Error("bad infohash list");
  }
  for (const h of c.infohashes) if (!/^[0-9a-f]{40}$/.test(h)) throw new Error(`bad infohash ${h}`);
  if (Math.abs(nowSeconds - c.timestamp) > SEED_CLAIM_TTL_SECONDS) throw new Error("claim expired or from the future");
  const recovered = getAddress(verifyMessage(seedClaimMessage(c), s.signature));
  if (recovered !== getAddress(c.address)) throw new Error("bad signature");
  return recovered;
}
