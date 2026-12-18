// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {IProofSystem} from "eez/src/interfaces/IProofSystem.sol";
import {ExecutionEntry, StaticExecutionEntry, RollupUpdate} from "eez/src/interfaces/IEEZ.sol";

interface IAztecVerifier {
    function verify(bytes calldata proof, bytes32[] calldata publicInputs) external view returns (bool);
}

/// An additional threshold member for a single Aztec rollup. Verifies a
/// genuine v6 root-rollup proof of its archive transition. A separate EEZ
/// attester is still required for the cross-VM execution correspondence.
/// The statement covers one immediate L2 entry or an Ethereum-driven
/// queue. Aztec verifies its own blob openings. EEZ blobs and block
/// context are outside this adapter's verification domain.
contract AztecEpochProofSystem is IProofSystem {
    // v6.0.0 out/HonkVerifier.sol from the local network deployment, not the coverage or development stub.
    bytes32 public constant VERIFIER_CODE_HASH =
        0xf02532541c25f9b058c375e5cf39d0532fa136a3c879393a622b3e1d4f219b59;

    address public immutable registry;
    IAztecVerifier public immutable verifier;
    uint64 public immutable rollupId;
    address public immutable poster;
    bytes32 public immutable domain;
    bytes32 public immutable verificationKey;

    constructor(address eez, address honk, address native, address submitter, uint64 id, bytes32 epochDomain) {
        require(eez.code.length != 0 && honk.codehash == VERIFIER_CODE_HASH, "wrong Aztec verifier");
        require(id != 0 && native != address(0) && submitter != address(0) && epochDomain != 0);
        registry = eez;
        verifier = IAztecVerifier(honk);
        rollupId = id;
        poster = submitter;
        domain = epochDomain;
        verificationKey = keccak256(abi.encode(
            block.chainid, eez, native, id, address(this), honk, VERIFIER_CODE_HASH, epochDomain, submitter));
    }

    function verify(bytes calldata envelope, bytes32 publicInputsHash) external view returns (bool) {
        if (msg.sender != registry || address(verifier).codehash != VERIFIER_CODE_HASH) return false;
        (ExecutionEntry[] memory entries, StaticExecutionEntry[] memory statics, bytes memory callData,
            bytes32[] memory fields, bytes memory proof) =
            abi.decode(envelope, (ExecutionEntry[], StaticExecutionEntry[], bytes, bytes32[], bytes));
        if (entries.length == 0 || fields.length != 113 || proof.length == 0) return false;
        // RootRollupPublicInputs: 5 roots, 32 header hashes, 32 fee pairs,
        // then chain id, version, VK tree root and protocol contracts hash.
        if (keccak256(abi.encode(fields[101], fields[102], fields[103], fields[104])) != domain) return false;
        bool immediate = entries[0].proxyEntryHash == 0;
        RollupUpdate[] memory updates;
        if (immediate) {
            if (entries.length != 1 || statics.length != 0) return false;
            updates = entries[0].rollupUpdates;
        } else {
            // JointSettlement binds this complete transition to the
            // prepared native anchors before posting the deferred entries.
            (updates,) = abi.decode(callData, (RollupUpdate[], bytes32));
            if (!matchesQueue(entries, updates)) return false;
        }
        bool selected;
        bytes32[] memory custom = new bytes32[](updates.length);
        for (uint256 i; i < custom.length; ++i) {
            RollupUpdate memory u = updates[i];
            if (u.etherDelta != 0) return false;
            custom[i] = keccak256(abi.encode(u.rollupId, bytes("")));
            if (u.rollupId == rollupId) {
                if (selected || u.currentRoot != fields[0] || u.newRoot != fields[1]) return false;
                selected = true;
            }
        }
        if (!selected || fields[0] == fields[1]) return false;
        bytes32[] memory hashes = new bytes32[](entries.length);
        bytes32[] memory staticHashes = new bytes32[](statics.length);
        for (uint256 i; i < hashes.length; ++i) hashes[i] = keccak256(abi.encode(entries[i]));
        for (uint256 i; i < staticHashes.length; ++i) staticHashes[i] = keccak256(abi.encode(statics[i]));
        bytes32 shared = keccak256(abi.encodePacked(abi.encode(hashes), abi.encode(staticHashes),
            abi.encode(new bytes32[](0)), keccak256(callData), abi.encode(custom), poster));
        bytes32 keys = keccak256(abi.encode(bytes32(0), rollupId, verificationKey));
        if (keccak256(abi.encodePacked(shared, keys)) != publicInputsHash) return false;
        return verifier.verify(proof, fields);
    }

    function matchesQueue(ExecutionEntry[] memory entries, RollupUpdate[] memory updates) private pure returns (bool) {
        bool reachesArchive;
        for (uint256 i; i < entries.length; ++i) {
            ExecutionEntry memory e = entries[i];
            if (e.proxyEntryHash == 0 || e.rollupUpdates.length != updates.length) return false;
            bool finalRoots = e.success;
            for (uint256 j; j < updates.length; ++j) {
                RollupUpdate memory u = e.rollupUpdates[j];
                if (u.rollupId != updates[j].rollupId || u.etherDelta != 0 ||
                    (i == 0 && u.currentRoot != updates[j].currentRoot)) return false;
                if (u.newRoot != updates[j].newRoot) finalRoots = false;
            }
            if (finalRoots) reachesArchive = true;
        }
        return reachesArchive;
    }
}
