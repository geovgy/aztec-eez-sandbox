// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {EEZ, ProofSystemBatchPerVerificationEntries} from "eez/src/EEZ.sol";
import {ExecutionEntry, RollupUpdate, L2ToL1Call} from "eez/src/interfaces/IEEZ.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {
    RollingHashBuilder,
    immediateSingleRollupBatch,
    noStaticEntries,
    crossChainCallHash
} from "eez/script/e2e/scenarios/shared/E2EHelpers.sol";

interface IAztecRollup {
    function archiveAt(uint256 checkpoint) external view returns (bytes32);
    function getPendingCheckpointNumber() external view returns (uint256);
}

interface ICounter {
    function increment() external returns (uint32);
}

contract LocalCounter is ICounter {
    uint32 public value = 7;

    function increment() external returns (uint32) {
        return ++value;
    }
}

contract LocalCaller {
    ICounter public immutable proxy;
    address public immutable poster;
    uint32 public stored;

    constructor(ICounter target) {
        proxy = target;
        poster = msg.sender;
    }

    function incrementAztecAndStore(bool failAfterReturn) external {
        require(msg.sender == poster, "poster only");
        stored = proxy.increment();
        require(!failAfterReturn, "caller reverted after return");
    }
}

contract LocalComposer {
    struct Operation {
        bytes32 id;
        bool fromEthereum;
        bool failAfterReturn;
        uint32 result;
        bytes32 aztecTx;
        uint256 checkpoint;
        bytes32 parentArchive;
        bytes32 archive;
        bytes32 previousEEZRoot;
    }
    EEZ public immutable registry;
    address public immutable verifier;
    IAztecRollup public immutable nativeRollup;
    uint64 public immutable rid;
    bytes32 public immutable vkey;
    address public immutable remote;
    address public immutable user;
    LocalCounter public immutable counter;
    LocalCaller public immutable caller;
    mapping(bytes32 => bool) public completed;
    bool private inCallback;
    bool private failCaller;
    event Settled(bytes32 indexed id, bytes32 indexed aztecTx, uint256 checkpoint, bytes32 archive, uint32 result);

    constructor(
        EEZ e,
        address proofSystem,
        IAztecRollup native,
        uint64 rollupId,
        bytes32 key,
        bytes32 noirApplication,
        address authorizedUser
    ) {
        registry = e;
        verifier = proofSystem;
        nativeRollup = native;
        rid = rollupId;
        vkey = key;
        user = authorizedUser;
        // EEZ encodes a 20-byte virtual address. Bind it to the complete Noir address.
        remote = address(uint160(uint256(keccak256(abi.encode(noirApplication)))));
        counter = new LocalCounter();
        caller = new LocalCaller(ICounter(e.createCrossChainProxy(remote, rollupId)));
    }

    function intentHash(bytes32 id, bool fail) public view returns (bytes32) {
        return
            keccak256(abi.encode(block.chainid, address(this), id, fail, LocalCaller.incrementAztecAndStore.selector));
    }

    function batchFor(Operation calldata op) internal view returns (ProofSystemBatchPerVerificationEntries memory b) {
        ExecutionEntry[] memory entries = new ExecutionEntry[](1);
        ExecutionEntry memory entry;
        entry.rollupUpdates = new RollupUpdate[](1);
        entry.rollupUpdates[0] =
            RollupUpdate({rollupId: rid, etherDelta: 0, currentRoot: op.previousEEZRoot, newRoot: op.archive});
        entry.destinationRollupId = rid;
        entry.success = true;
        bytes memory data = abi.encodeCall(ICounter.increment, ());
        bytes memory result = abi.encode(op.result);
        if (op.fromEthereum) {
            entry.proxyEntryHash = crossChainCallHash(false, address(caller), 0, remote, rid, 0, data);
            entry.rollingHash = RollingHashBuilder.entryBegin(entry.rollupUpdates, entry.proxyEntryHash);
            entry.returnData = result;
        } else {
            entry.l2ToL1Calls = new L2ToL1Call[](1);
            entry.l2ToL1Calls[0] = L2ToL1Call({
                gas: 0,
                revertNextNCalls: 0,
                isStatic: false,
                sourceAddress: remote,
                sourceRollupId: rid,
                targetAddress: address(counter),
                value: 0,
                data: data
            });
            bytes32 h = RollingHashBuilder.entryBegin(entry.rollupUpdates, 0);
            h = RollingHashBuilder.appendCallBegin(
                h, crossChainCallHash(false, remote, rid, address(counter), 0, 0, data)
            );
            entry.rollingHash = RollingHashBuilder.appendCallEnd(h, true, result);
        }
        entries[0] = entry;
        b = immediateSingleRollupBatch(verifier, rid, entries, noStaticEntries());
        b.callData = abi.encode(block.chainid, address(this), op);
        b.immediateEntryCount = 1;
        b.bindMsgSenderInPublicInput = true;
    }

    function proofDigest(Operation calldata op) external view returns (bytes32) {
        ProofSystemBatchPerVerificationEntries memory b = batchFor(op);
        bytes32[] memory entries = new bytes32[](1);
        entries[0] = keccak256(abi.encode(b.entries[0]));
        bytes32[] memory custom = new bytes32[](1);
        custom[0] = keccak256(abi.encode(rid, bytes("")));
        bytes memory emptyArray = abi.encode(new bytes32[](0));
        bytes32 shared = keccak256(
            abi.encodePacked(
                abi.encode(entries), emptyArray, emptyArray, keccak256(b.callData), abi.encode(custom), address(this)
            )
        );
        return keccak256(abi.encodePacked(shared, keccak256(abi.encode(bytes32(0), rid, vkey))));
    }

    function settle(Operation calldata op, bytes calldata proof, bytes calldata userSignature) external {
        require(!completed[op.id] && op.checkpoint > 0, "duplicate or invalid checkpoint");
        require(
            nativeRollup.getPendingCheckpointNumber() == op.checkpoint
                && nativeRollup.archiveAt(op.checkpoint) == op.archive
                && nativeRollup.archiveAt(op.checkpoint - 1) == op.parentArchive,
            "checkpoint mismatch"
        );
        if (op.fromEthereum) {
            require(ECDSA.recover(intentHash(op.id, op.failAfterReturn), userSignature) == user, "invalid intent");
        }
        completed[op.id] = true;
        ProofSystemBatchPerVerificationEntries memory b = batchFor(op);
        b.proofs[0] = proof;
        inCallback = op.fromEthereum;
        failCaller = op.failAfterReturn;
        registry.postAndVerifyBatch(b);
        (, bytes32 consumedRoot,) = registry.rollups(rid);
        require(!inCallback && consumedRoot == op.archive, "EEZ entry not consumed");
        emit Settled(op.id, op.aztecTx, op.checkpoint, op.archive, op.result);
    }

    function executeMetaCrossChainTransactions() external {
        require(msg.sender == address(registry) && inCallback, "unexpected callback");
        inCallback = false;
        caller.incrementAztecAndStore(failCaller);
    }
}
