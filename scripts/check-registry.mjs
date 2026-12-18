// Run after "forge test" in contracts/. Only compare local artifacts, never contact a chain.
import { deepStrictEqual, strictEqual } from "node:assert";
import { readFileSync } from "node:fs";

const read = (file) => readFileSync(new URL("../" + file, import.meta.url), "utf8").trim();
const compiled = JSON.parse(read("contracts/out/ModelRegistry.sol/ModelRegistry.json"));
deepStrictEqual(compiled.abi, JSON.parse(read("src/ModelRegistry.abi.json")), "Bundled ModelRegistry ABI differs from the Foundry build");
strictEqual(compiled.bytecode.object, read("src/ModelRegistry.bytecode.txt"), "Bundled ModelRegistry creation bytecode differs from the Foundry build");
console.log("ModelRegistry ABI and creation bytecode match the Foundry build.");
