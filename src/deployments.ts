/**
 * Known ModelRegistry deployments and the block each was created in. An indexer started without
 * --from-block begins there instead of at block 0, which no public RPC serves logs from.
 */
export interface Deployment {
  chainId: number;
  registry: string;
  deployBlock: number;
  name: string;
}

export const DEPLOYMENTS: Deployment[] = [{ chainId: 8453, registry: "0xdbe000832AEAB2c6Bb61ee40dfdB08262E641B1a", deployBlock: 69409160, name: "Base mainnet" }];

/** The block a known registry was deployed in, or undefined for one this build doesn't know. */
export function deployBlockFor(chainId: number, registry: string): number | undefined {
  if (!/^0x[0-9a-fA-F]{40}$/.test(registry)) return undefined;
  return DEPLOYMENTS.find((d) => d.chainId === chainId && d.registry.toLowerCase() === registry.toLowerCase())?.deployBlock;
}
