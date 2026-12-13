// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {ModelRegistry} from "../src/ModelRegistry.sol";

/// forge script script/Deploy.s.sol --rpc-url <rpc> --broadcast --private-key <key>
contract Deploy is Script {
    function run() external returns (ModelRegistry registry) {
        vm.startBroadcast();
        registry = new ModelRegistry();
        vm.stopBroadcast();
        console.log("ModelRegistry", address(registry));
    }
}
