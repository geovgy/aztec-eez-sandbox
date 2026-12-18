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

/// Two native blob transactions and one EEZ posting. The builder must
/// include all three in order or discard the whole candidate block.
contract JointSettlement {
    struct Anchor {
        uint64 rollupId;
        uint256 checkpoint;
        bytes32 aztecTx;
        bytes32 previous;
        bytes32 archive;
    }

    EEZ public immutable registry;
    address public immutable publisher;
    mapping(uint64 => ICheckpoint) public native;
    mapping(uint64 => AztecEpochProofSystem) public epochSystem;
    mapping(uint64 => address[]) private required;
    mapping(bytes32 => uint256) public prepared;
    mapping(bytes32 => bytes32) public completed;

    event Settled(bytes32 indexed id, bytes32 indexed commitment);

    constructor(
        EEZ e,
        address operator,
        uint64[2] memory ids,
        ICheckpoint[2] memory rollups,
        address[2] memory attesters,
        bytes32[2] memory domains
    ) {
        require(ids[0] != 0 && ids[0] < ids[1] && rollups[0] != rollups[1]);
        require(attesters[0] != attesters[1] && attesters[0].code.length != 0 && attesters[1].code.length != 0);
        require((domains[0] == 0) == (domains[1] == 0), "mixed proof modes");
        registry = e;
        publisher = operator;
        for (uint256 i; i < 2; ++i) {
            uint64 id = ids[i];
            native[id] = rollups[i];
            required[id].push(attesters[0]);
            if (i == 1) required[id].push(attesters[1]);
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
    function checkSelection(Batch calldata batch, uint256 i, uint64 id) private view {
        uint64[] calldata indices = batch.rollupIdsWithProofSystems[i].proofSystemIndexes;
        address[] storage systems = required[id];
        require(indices.length == systems.length, "incomplete joint proofs");
        for (uint256 j; j < systems.length; ++j) {
            bool included;
            for (uint256 k; k < indices.length; ++k) {
                if (batch.proofSystems[indices[k]] == systems[j]) included = true;
            }
            require(included, "wrong joint proof system");
        }
    }

    // Called inside the strict native propose + prove multicall. Also
    // checked again after both proposals and before the joint EEZ post.
    function prepare(bytes32 id, Anchor calldata a) external {
        require(id != 0 && completed[id] == 0);
        checkTip(a);
        prepared[keccak256(abi.encode(id, a))] = block.number;
    }

    function checkTip(Anchor calldata a) private view {
        ICheckpoint rollup = native[a.rollupId];
        require(rollup.getPendingCheckpointNumber() == a.checkpoint &&
            rollup.getProvenCheckpointNumber() == a.checkpoint &&
            rollup.archiveAt(a.checkpoint) == a.archive && a.previous != a.archive &&
            rollup.archiveAt(a.checkpoint - 1) == a.previous, "native archive mismatch");
    }

    function settle(bytes32 id, Anchor[2] calldata anchors, bytes32 commitment, Batch calldata batch) external {
        require(msg.sender == publisher && completed[id] == 0 && commitment != 0);
        require(anchors[0].rollupId < anchors[1].rollupId && batch.entries.length == 1 &&
            batch.entries[0].rollupUpdates.length == 2 && batch.entries[0].proxyEntryHash == 0 &&
            batch.immediateEntryCount == 1 && batch.staticEntries.length == 0 &&
            batch.bindMsgSenderInPublicInput && batch.rollupIdsWithProofSystems.length == 2);
        require(keccak256(batch.callData) == keccak256(abi.encode(
            block.chainid, address(registry), address(this), id, anchors, commitment)));
        for (uint256 i; i < 2; ++i) {
            Anchor calldata a = anchors[i];
            require(prepared[keccak256(abi.encode(id, a))] == block.number, "missing joint proposal");
            checkTip(a);
            checkSelection(batch, i, a.rollupId);
            RollupUpdate calldata u = batch.entries[0].rollupUpdates[i];
            require(u.rollupId == a.rollupId && u.etherDelta == 0 && u.currentRoot == a.previous &&
                u.newRoot == a.archive && batch.rollupIdsWithProofSystems[i].rollupId == a.rollupId);
        }
        completed[id] = commitment;
        registry.postAndVerifyBatch(batch);
        for (uint256 i; i < 2; ++i) {
            (, bytes32 root,) = registry.rollups(anchors[i].rollupId);
            require(root == anchors[i].archive, "EEZ root not consumed");
        }
        emit Settled(id, commitment);
    }
}
