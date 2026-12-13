// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {ProofSystemBatchPerVerificationEntries} from "eez/src/EEZ.sol";
import {LocalComposer, IAztecRollup} from "./LocalComposer.sol";
import {LocalRoutes, LocalBatchBuilder} from "./LocalBatchBuilder.sol";

/// Shared settlement path for call trees from either origin.
contract LocalBundlePoster {
    LocalComposer public immutable composer;
    LocalBatchBuilder private immutable builder;
    IAztecRollup private immutable nativeRollup;

    event BundlePosted(bytes32 indexed id, address sender, address target, bytes32 inputHash);
    event BatchSettled(bytes32 indexed id, bytes32 indexed aztecTx, uint256 checkpoint, bytes32 archive, bytes[] results);
    event StaticBatchSettled(bytes32 indexed id, uint256 checkpoint, bytes32 archive, bytes[] results);

    constructor(LocalComposer settlement) {
        composer = settlement;
        builder = settlement.builder();
        nativeRollup = settlement.nativeRollup();
    }

    function bundle(LocalRoutes.Operation calldata op, bytes32 sender, bytes32 target, bytes calldata outerData,
        LocalRoutes.TreeCall[] calldata calls) internal view returns (ProofSystemBatchPerVerificationEntries memory b)
    {
        require(sender != bytes32(0) && target != bytes32(0), "invalid composition sender or target");
        b = builder.assembleTree(op, calls, target);
        if (op.fromEthereum) {
            require(uint256(sender) <= type(uint160).max && uint256(target) <= type(uint160).max &&
                composer.canSendStatic(address(uint160(uint256(sender)))), "invalid Ethereum sender or target");
            // The wallet's independent application transaction drives the entries.
            b.immediateEntryCount = 0;
            b.immediateStaticEntryCount = 0;
        }
        b.callData = abi.encode(b.callData, sender, outerData);
    }

    function composedBundleDigest(LocalRoutes.Operation calldata op, bytes32 sender, bytes32 target,
        bytes calldata outerData, LocalRoutes.TreeCall[] calldata calls) external view returns (bytes32)
    {
        ProofSystemBatchPerVerificationEntries memory b = bundle(op, sender, target, outerData, calls);
        bytes32[] memory entries = new bytes32[](b.entries.length);
        for (uint256 i; i < entries.length; ++i) entries[i] = keccak256(abi.encode(b.entries[i]));
        bytes32[] memory statics = new bytes32[](b.staticEntries.length);
        for (uint256 i; i < statics.length; ++i) statics[i] = keccak256(abi.encode(b.staticEntries[i]));
        bytes32[] memory custom = new bytes32[](1);
        uint64 rid = b.expectedRootPerRollup[0].rollupId;
        custom[0] = keccak256(abi.encode(rid, bytes("")));
        bytes32 shared = keccak256(abi.encodePacked(abi.encode(entries), abi.encode(statics),
            abi.encode(new bytes32[](0)), keccak256(b.callData), abi.encode(custom), address(this)));
        return keccak256(abi.encodePacked(shared, keccak256(abi.encode(bytes32(0), rid, composer.vkey()))));
    }

    function postComposedBundle(LocalRoutes.Operation calldata op, bytes32 sender, bytes32 target, bytes calldata outerData,
        LocalRoutes.TreeCall[] calldata calls, bytes calldata proof) external
    {
        ProofSystemBatchPerVerificationEntries memory b = bundle(op, sender, target, outerData, calls);
        require(nativeRollup.getPendingCheckpointNumber() == op.checkpoint && nativeRollup.archiveAt(op.checkpoint) == op.archive,
            "checkpoint mismatch");
        bool advances = !op.fromEthereum;
        for (uint256 i; !advances && i < calls.length; ++i) {
            LocalRoutes.TreeCall calldata c = calls[i];
            advances = c.parent == 0 && !c.isStatic && c.success && c.rollback == 0;
        }
        if (!advances) {
            require(op.aztecTx == 0 && op.previousEEZRoot == op.archive, "stale lookup");
        } else {
            require(op.checkpoint > 0 && nativeRollup.archiveAt(op.checkpoint - 1) == op.parentArchive
                && op.parentArchive == op.previousEEZRoot && op.archive != op.previousEEZRoot && op.aztecTx != 0, "invalid batch checkpoint");
        }
        composer.recordBundle(op.id);
        b.proofs[0] = proof;
        composer.registry().postAndVerifyBatch(b);
        if (op.fromEthereum) {
            emit BundlePosted(op.id, address(uint160(uint256(sender))), address(uint160(uint256(target))), keccak256(outerData));
        } else {
            (,bytes32 root,) = composer.registry().rollups(b.expectedRootPerRollup[0].rollupId);
            require(root == op.archive, "Aztec entry did not execute");
        }
        bytes[] memory results = new bytes[](calls.length);
        uint256 count;
        for (uint256 i; i < calls.length; ++i) if (calls[i].parent == 0) results[count++] = calls[i].result;
        assembly ("memory-safe") { mstore(results, count) }
        if (!advances) emit StaticBatchSettled(op.id, op.checkpoint, op.archive, results);
        else emit BatchSettled(op.id, op.aztecTx, op.checkpoint, op.archive, results);
    }
}
