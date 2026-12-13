import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { JsonRpcProvider, Network, NonceManager, Wallet } from "ethers";

/** Test helper: start a throwaway Anvil chain. Shared by all tests that need an EVM. */
export const ANVIL_BIN = process.env.ANVIL_BIN ?? join(homedir(), ".foundry", "bin", "anvil");
export const HAS_ANVIL = existsSync(ANVIL_BIN);
/** Anvil's well-known public dev keys (never use outside a local chain). */
export const ANVIL_KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];

export interface Anvil {
  rpcUrl: string;
  provider: JsonRpcProvider;
  wallet(i?: number): Wallet;
  /** A NonceManager-wrapped signer: use for back-to-back transactions (ethers caches nonce reads). */
  signer(i?: number): NonceManager;
  stop(): void;
}

export async function startAnvil(): Promise<Anvil> {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const rpcUrl = `http://127.0.0.1:${port}`;
  const proc: ChildProcess = spawn(ANVIL_BIN, ["--port", String(port), "--silent"], { stdio: "ignore" });
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
      if (r.ok) break;
    } catch {
      if (i > 100) {
        proc.kill();
        throw new Error("anvil did not start");
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const provider = new JsonRpcProvider(rpcUrl, Network.from(31337), { staticNetwork: true, pollingInterval: 100 });
  return {
    rpcUrl,
    provider,
    wallet: (i = 0) => new Wallet(ANVIL_KEYS[i]!, provider),
    signer: (i = 0) => new NonceManager(new Wallet(ANVIL_KEYS[i]!, provider)),
    stop: () => {
      provider.destroy();
      proc.kill();
    },
  };
}
