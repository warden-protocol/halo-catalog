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
  /**
   * A secret for the indexer this is posted to (32 to 128 hex characters, at least 128 random
   * bits; src/proof.ts ProofTokens). The indexer presents it when it asks the endpoint for its
   * ownership proof, and the seeder answers nobody else. It is not part of the signed claim: it
   * is different for every indexer and must never be passed on or published.
   */
  proofToken?: string;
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

// ── Endpoint ownership proof ─────────────────────────────────────────────────

/**
 * A seed claim names an endpoint ("host:port"). Before an indexer counts it, or hands it to
 * downloaders, it dials that endpoint itself and asks, over the BitTorrent connection (a BEP 10
 * extension message), for a wallet signature over a fresh nonce. Only the program actually
 * listening there can answer, and it answers with its own wallet: claiming someone else's
 * address gets you their signature (or none), never yours.
 */
export const ENDPOINT_PROOF_EXTENSION = "halo_proof";

export interface EndpointProof {
  type: "halo-models/endpoint-proof";
  version: 1;
  address: string;
  infohash: string;
  nonce: string; // 32 random bytes, hex, chosen by the indexer
}

export const PROOF_NONCE = /^[0-9a-f]{64}$/;

export function endpointProofMessage(p: EndpointProof): string {
  const json = canonicalize(p);
  if (!json) throw new Error("proof cannot be canonicalized");
  return `halo-models endpoint proof\n${json}`;
}

/** What signs proofs: a wallet (ethers Signer or anything with the same two methods). */
export interface ProofSigner {
  getAddress(): Promise<string>;
  signMessage(message: string): Promise<string>;
}

export async function signEndpointProof(signer: ProofSigner, infohash: string, nonce: string): Promise<{ proof: EndpointProof; signature: string }> {
  if (!PROOF_NONCE.test(nonce)) throw new Error("bad nonce");
  if (!/^[0-9a-f]{40}$/.test(infohash)) throw new Error("bad infohash");
  const proof: EndpointProof = { type: "halo-models/endpoint-proof", version: 1, address: getAddress(await signer.getAddress()), infohash, nonce };
  return { proof, signature: await signer.signMessage(endpointProofMessage(proof)) };
}

/** Check a proof answers our nonce for our infohash and is signed by the address it names. Returns that address. */
export function verifyEndpointProof(p: { proof: EndpointProof; signature: string }, nonce: string, infohash: string): string {
  const x = p?.proof;
  if (x?.type !== "halo-models/endpoint-proof" || x.version !== 1) throw new Error("not an endpoint proof");
  if (x.nonce !== nonce || x.infohash !== infohash) throw new Error("proof answers a different request");
  if (typeof p.signature !== "string" || typeof x.address !== "string") throw new Error("malformed proof");
  const recovered = getAddress(verifyMessage(endpointProofMessage(x), p.signature));
  if (recovered !== getAddress(x.address)) throw new Error("bad proof signature");
  return recovered;
}
