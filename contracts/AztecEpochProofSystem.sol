// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {IProofSystem} from "eez/src/interfaces/IProofSystem.sol";
import {ExecutionEntry, RollupUpdate} from "eez/src/interfaces/IEEZ.sol";

interface IAztecVerifier {
    function verify(bytes calldata proof, bytes32[] calldata publicInputs) external view returns (bool);
}

/// An additional threshold member for a single Aztec rollup. Verifies a
/// genuine v6 root-rollup proof of its archive transition. A separate EEZ
/// attester is still required for the cross-VM execution correspondence.
/// Supports exactly one immediate L2 entry, no statics, block context or
/// EEZ blobs. The native blob openings are checked by Aztec itself.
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
        (ExecutionEntry memory entry, bytes memory callData, bytes32[] memory fields, bytes memory proof) =
            abi.decode(envelope, (ExecutionEntry, bytes, bytes32[], bytes));
        if (entry.proxyEntryHash != 0 || fields.length != 113 || proof.length == 0) return false;
        // RootRollupPublicInputs: 5 roots, 32 header hashes, 32 fee pairs,
        // then chain id, version, VK tree root and protocol contracts hash.
        if (keccak256(abi.encode(fields[101], fields[102], fields[103], fields[104])) != domain) return false;
        bool selected;
        bytes32[] memory custom = new bytes32[](entry.rollupUpdates.length);
        for (uint256 i; i < custom.length; ++i) {
            RollupUpdate memory u = entry.rollupUpdates[i];
            if (u.etherDelta != 0) return false;
            custom[i] = keccak256(abi.encode(u.rollupId, bytes("")));
            if (u.rollupId == rollupId) {
                if (selected || u.currentRoot != fields[0] || u.newRoot != fields[1]) return false;
                selected = true;
            }
        }
        if (!selected || fields[0] == fields[1]) return false;
        bytes32[] memory entries = new bytes32[](1);
        entries[0] = keccak256(abi.encode(entry));
        bytes memory empty = abi.encode(new bytes32[](0));
        bytes32 shared = keccak256(abi.encodePacked(
            abi.encode(entries), empty, empty, keccak256(callData), abi.encode(custom), poster));
        bytes32 keys = keccak256(abi.encode(bytes32(0), rollupId, verificationKey));
        if (keccak256(abi.encodePacked(shared, keys)) != publicInputsHash) return false;
        return verifier.verify(proof, fields);
    }
}
