// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ModelRegistry} from "../src/ModelRegistry.sol";

contract ModelRegistryTest is Test {
    ModelRegistry registry;

    event Published(bytes32 indexed filesId, bytes32 indexed manifestHash, address indexed sender, bytes manifest);
    event Attested(bytes32 indexed filesId, bytes32 indexed manifestHash, address indexed attester);

    function setUp() public {
        registry = new ModelRegistry();
    }

    function test_publishEmits() public {
        bytes memory m = bytes('{"body":{}}');
        vm.expectEmit(true, true, true, true);
        emit Published(bytes32(uint256(1)), bytes32(uint256(2)), address(this), m);
        registry.publish(bytes32(uint256(1)), bytes32(uint256(2)), m);
    }

    function test_attestEmits() public {
        vm.prank(address(0xBEEF));
        vm.expectEmit(true, true, true, true);
        emit Attested(bytes32(uint256(1)), bytes32(uint256(2)), address(0xBEEF));
        registry.attest(bytes32(uint256(1)), bytes32(uint256(2)));
    }

    function test_rejectsEmpty() public {
        vm.expectRevert(ModelRegistry.EmptyManifest.selector);
        registry.publish(bytes32(uint256(1)), bytes32(uint256(2)), "");
    }

    function test_rejectsZeroHash() public {
        vm.expectRevert(ModelRegistry.ZeroHash.selector);
        registry.publish(bytes32(0), bytes32(uint256(2)), "x");
        vm.expectRevert(ModelRegistry.ZeroHash.selector);
        registry.attest(bytes32(uint256(1)), bytes32(0));
    }

    function test_rejectsOversized() public {
        bytes memory big = new bytes(registry.MAX_MANIFEST_BYTES() + 1);
        vm.expectRevert(abi.encodeWithSelector(ModelRegistry.ManifestTooLarge.selector, big.length));
        registry.publish(bytes32(uint256(1)), bytes32(uint256(2)), big);
    }

    function test_hasNoOwnerOrStorage() public view {
        // Ownerless by construction: no storage slots are ever written.
        assertEq(vm.load(address(registry), bytes32(0)), bytes32(0));
    }
}
