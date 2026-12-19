// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {AztecEpochProofSystem} from "./AztecEpochProofSystem.sol";
import {EEZ} from "eez/src/EEZ.sol";
import {ProofSystemBatchPerVerificationEntries as Batch, RollupUpdate} from "eez/src/interfaces/IEEZ.sol";

interface ICheckpoint {
    function getEpochProofVerifier() external view returns (address);
    function archiveAt(uint256 number) external view returns (bytes32);
    function getPendingCheckpointNumber() external view returns (uint256);
    function getProvenCheckpointNumber() external view returns (uint256);
}

/// One native blob transaction per participating rollup, then one EEZ post.
/// The builder includes the entire ordered set or discards the candidate.
contract JointSettlement {
    struct Anchor {
        uint64 rollupId;
        uint256 checkpoint;
        bytes32 aztecTx;
        bytes32 previous;
        bytes32 archive;
    }

    struct Application {
        address sender;
        address target;
        bytes32 inputHash;
    }

    EEZ public immutable registry;
    address public immutable publisher;
    mapping(uint64 => ICheckpoint) public native;
    mapping(uint64 => AztecEpochProofSystem) public epochSystem;
    mapping(uint64 => address[]) private required;
    mapping(bytes32 => uint256) public prepared;
    mapping(bytes32 => bytes32) public completed;

    mapping(bytes32 => bytes32) private queued;

    event Queued(bytes32 indexed id, address sender, address target, bytes32 inputHash);
    event Settled(bytes32 indexed id, bytes32 indexed commitment);

    constructor(
        EEZ e,
        address operator,
        uint64[] memory ids,
        ICheckpoint[] memory rollups,
        address[] memory attesters,
        bytes32[] memory domains
    ) {
        require(ids.length >= 2 && ids.length == rollups.length &&
            attesters.length == ids.length && domains.length == ids.length, "invalid topology");
        registry = e;
        publisher = operator;
        for (uint256 i; i < ids.length; ++i) {
            uint64 id = ids[i];
            require(id != 0 && (i == 0 || ids[i - 1] < id), "unordered topology");
            require(address(rollups[i]).code.length != 0 && attesters[i].code.length != 0);
            require((domains[0] == 0) == (domains[i] == 0), "mixed proof modes");
            for (uint256 j; j < i; ++j) {
                require(rollups[j] != rollups[i] && attesters[j] != attesters[i], "duplicate topology member");
            }
            native[id] = rollups[i];
            required[id].push(attesters[0]);
            if (i != 0) required[id].push(attesters[i]);
            if (domains[i] != 0) {
                epochSystem[id] = new AztecEpochProofSystem(
                    address(e), rollups[i].getEpochProofVerifier(), address(rollups[i]), address(this), id, domains[i]
                );
                required[id].push(address(epochSystem[id]));
            }
        }
    }

    // Joint settlement has stricter requirements than standalone syncs.
    // The registry also checks ordering, membership, keys and threshold.
    function checkSelection(Batch calldata batch, uint256 i, uint64 id, bool lookupOnly) private view {
        uint64[] calldata indices = batch.rollupIdsWithProofSystems[i].proofSystemIndexes;
        address[] storage systems = required[id];
        // A pinned read has no new epoch. It still requires every local
        // attester and the current proven archive on each rollup.
        uint256 count = systems.length;
        if (lookupOnly && address(epochSystem[id]) != address(0)) --count;
        require(indices.length == count, "incomplete joint proofs");
        for (uint256 j; j < count; ++j) {
            bool included;
            for (uint256 k; k < indices.length; ++k) {
                if (batch.proofSystems[indices[k]] == systems[j]) included = true;
            }
            require(included, "wrong joint proof system");
        }
    }

    // Called inside the strict native propose + prove multicall. Also
    // checked again after all proposals and before the joint EEZ post.
    function prepare(bytes32 id, Anchor calldata a) external {
        require(id != 0 && a.aztecTx != 0 && completed[id] == 0);
        checkTip(a);
        prepared[keccak256(abi.encode(id, a))] = block.number;
    }

    function checkTip(Anchor calldata a) private view {
        ICheckpoint rollup = native[a.rollupId];
        require(address(rollup) != address(0), "unknown joint rollup");
        require(rollup.getPendingCheckpointNumber() == a.checkpoint &&
            rollup.getProvenCheckpointNumber() == a.checkpoint &&
            rollup.archiveAt(a.checkpoint) == a.archive && a.previous != a.archive &&
            rollup.archiveAt(a.checkpoint - 1) == a.previous, "native archive mismatch");
    }

    function validate(bytes32 id, Anchor[] calldata anchors, bytes32 commitment, Batch calldata batch,
        bool lookupOnly) private view
    {
        require(msg.sender == publisher && id != 0 && completed[id] == 0 && queued[id] == 0 && commitment != 0);
        require(anchors.length >= 2 && batch.rollupIdsWithProofSystems.length == anchors.length &&
            batch.bindMsgSenderInPublicInput && batch.immediateStaticEntryCount == 0);
        for (uint256 i; i < anchors.length; ++i) {
            Anchor calldata a = anchors[i];
            require(i == 0 || anchors[i - 1].rollupId < a.rollupId, "unordered joint rollups");
            require(batch.rollupIdsWithProofSystems[i].rollupId == a.rollupId);
            if (lookupOnly) {
                ICheckpoint rollup = native[a.rollupId];
                require(a.aztecTx == 0 && a.previous == a.archive &&
                    rollup.getPendingCheckpointNumber() == a.checkpoint &&
                    rollup.getProvenCheckpointNumber() == a.checkpoint &&
                    rollup.archiveAt(a.checkpoint) == a.archive, "stale joint lookup");
            } else {
                require(prepared[keccak256(abi.encode(id, a))] == block.number, "missing joint proposal");
                checkTip(a);
            }
            checkSelection(batch, i, a.rollupId, lookupOnly);
        }
    }

    function settle(bytes32 id, Anchor[] calldata anchors, bytes32 commitment, Batch calldata batch) external {
        validate(id, anchors, commitment, batch, false);
        require(batch.entries.length == 1 && batch.entries[0].rollupUpdates.length == anchors.length &&
            batch.entries[0].proxyEntryHash == 0 && batch.immediateEntryCount == 1 && batch.staticEntries.length == 0);
        require(keccak256(batch.callData) == keccak256(abi.encode(
            block.chainid, address(registry), address(this), id, anchors, commitment)));
        for (uint256 i; i < anchors.length; ++i) {
            Anchor calldata a = anchors[i];
            RollupUpdate calldata u = batch.entries[0].rollupUpdates[i];
            require(u.rollupId == a.rollupId && u.etherDelta == 0 && u.currentRoot == a.previous && u.newRoot == a.archive);
        }
        registry.postAndVerifyBatch(batch);
        complete(id, anchors, commitment);
    }

    // The user's own transaction must drive Ethereum-origin proxy entries.
    // Bind the whole transition as well as the intermediate queue labels.
    function enqueue(bytes32 id, Anchor[] calldata anchors, bytes32 commitment, Batch calldata batch,
        Application calldata app) external
    {
        validate(id, anchors, commitment, batch, anchors[0].aztecTx == 0);
        require(app.sender != address(0) && app.target.code.length > 0 &&
            batch.immediateEntryCount == 0 && batch.expectedRootPerRollup.length == anchors.length);
        RollupUpdate[] memory updates = new RollupUpdate[](anchors.length);
        for (uint256 i; i < anchors.length; ++i) {
            Anchor calldata a = anchors[i];
            require(batch.expectedRootPerRollup[i].rollupId == a.rollupId &&
                batch.expectedRootPerRollup[i].root == a.previous);
            updates[i] = RollupUpdate(a.rollupId, 0, a.previous, a.archive);
        }
        bytes32 binding = keccak256(abi.encode(block.chainid, address(registry), address(this), id, anchors, commitment, app));
        require(keccak256(batch.callData) == keccak256(abi.encode(updates, binding)), "invalid joint application");
        require(batch.entries.length + batch.staticEntries.length > 0);
        for (uint256 j; j < batch.entries.length; ++j) {
            require(batch.entries[j].proxyEntryHash != 0 && batch.entries[j].rollupUpdates.length == anchors.length);
            for (uint256 i; i < anchors.length; ++i) {
                RollupUpdate calldata u = batch.entries[j].rollupUpdates[i];
                require(u.rollupId == anchors[i].rollupId && u.etherDelta == 0 &&
                    (j > 0 || u.currentRoot == anchors[i].previous));
            }
        }
        queued[id] = keccak256(abi.encode(block.number, anchors, commitment));
        registry.postAndVerifyBatch(batch);
        emit Queued(id, app.sender, app.target, app.inputHash);
    }

    // Completion is a separate transaction in the same private block.
    // A missed or failed application leaves the whole block uncommittable.
    function confirm(bytes32 id, Anchor[] calldata anchors, bytes32 commitment) external {
        require(msg.sender == publisher && queued[id] == keccak256(abi.encode(block.number, anchors, commitment)));
        delete queued[id];
        complete(id, anchors, commitment);
    }

    function complete(bytes32 id, Anchor[] calldata anchors, bytes32 commitment) private {
        for (uint256 i; i < anchors.length; ++i) {
            Anchor calldata a = anchors[i];
            (, bytes32 root,) = registry.rollups(a.rollupId);
            require(root == a.archive && native[a.rollupId].getProvenCheckpointNumber() == a.checkpoint &&
                native[a.rollupId].getPendingCheckpointNumber() == a.checkpoint, "EEZ root not consumed");
        }
        completed[id] = commitment;
        emit Settled(id, commitment);
    }
}
