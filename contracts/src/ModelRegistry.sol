// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title ModelRegistry
/// @notice Ownerless, event-only registry for signed open-weight model manifests.
/// @dev No storage, no owner, no admin, no upgrade path, no delete. The contract only
///      timestamps and broadcasts data; indexers verify the EIP-712 signature inside
///      each manifest and apply their own filters when reading. Anyone may relay a
///      manifest signed by someone else, so `sender` is not the publisher.
contract ModelRegistry {
    /// @notice Upper bound on manifest size so a single event stays cheap to index.
    uint256 public constant MAX_MANIFEST_BYTES = 64 * 1024;

    /// @param filesId      sha256 over the sorted (sha256,size) file list: the content identity.
    /// @param manifestHash sha256 over the canonical manifest body.
    /// @param manifest     UTF-8 JSON of the signed manifest.
    event Published(bytes32 indexed filesId, bytes32 indexed manifestHash, address indexed sender, bytes manifest);

    /// @notice `attester` vouches that the files identified by `filesId` match `manifestHash`.
    event Attested(bytes32 indexed filesId, bytes32 indexed manifestHash, address indexed attester);

    error EmptyManifest();
    error ManifestTooLarge(uint256 size);
    error ZeroHash();

    function publish(bytes32 filesId, bytes32 manifestHash, bytes calldata manifest) external {
        if (filesId == bytes32(0) || manifestHash == bytes32(0)) revert ZeroHash();
        if (manifest.length == 0) revert EmptyManifest();
        if (manifest.length > MAX_MANIFEST_BYTES) revert ManifestTooLarge(manifest.length);
        emit Published(filesId, manifestHash, msg.sender, manifest);
    }

    function attest(bytes32 filesId, bytes32 manifestHash) external {
        if (filesId == bytes32(0) || manifestHash == bytes32(0)) revert ZeroHash();
        emit Attested(filesId, manifestHash, msg.sender);
    }
}
