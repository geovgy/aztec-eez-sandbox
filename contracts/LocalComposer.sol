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

    struct Route {
        bytes32 noirApp;
        address evmApp;
        bytes data;
        bytes result;
        bytes callback;
    }
    address public immutable registrar;
    mapping(bytes32 => mapping(address => bool)) public registered;
    address private callbackTarget;
    bytes private callbackData;
    event CustomSettled(bytes32 indexed id, bytes32 indexed aztecTx, uint256 checkpoint, bytes32 archive, bytes result);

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
        registrar = msg.sender;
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

    function virtualAddress(bytes32 noirApp) public pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode(noirApp)))));
    }

    function registerPair(bytes32 noirApp, address evmApp) external returns (address proxy) {
        require(msg.sender == registrar && noirApp != bytes32(0) && evmApp.code.length != 0, "invalid registration");
        registered[noirApp][evmApp] = true;
        return registry.getOrCreateCrossChainProxy(virtualAddress(noirApp), rid);
    }

    function customIntentHash(bytes32 id, bool fromEthereum, Route calldata route) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), id, fromEthereum, route));
    }

    function batchFor(Operation calldata op) internal view returns (ProofSystemBatchPerVerificationEntries memory b) {
        return buildBatch(
            op,
            remote,
            op.fromEthereum ? address(caller) : address(counter),
            abi.encodeCall(ICounter.increment, ()),
            abi.encode(op.result),
            abi.encode(block.chainid, address(this), op)
        );
    }

    function customBatch(Operation calldata op, Route calldata route)
        internal
        view
        returns (ProofSystemBatchPerVerificationEntries memory)
    {
        require(registered[route.noirApp][route.evmApp], "pair not registered");
        require(route.data.length >= 4 && route.data.length <= 260 && route.result.length <= 256, "invalid EEZ payload");
        require(op.result == 0 && !op.failAfterReturn && op.archive != op.previousEEZRoot, "invalid custom operation");
        return buildBatch(
            op,
            virtualAddress(route.noirApp),
            route.evmApp,
            route.data,
            route.result,
            abi.encode(block.chainid, address(this), op, route)
        );
    }

    function buildBatch(
        Operation calldata op,
        address aztecPeer,
        address evmPeer,
        bytes memory data,
        bytes memory result,
        bytes memory context
    ) internal view returns (ProofSystemBatchPerVerificationEntries memory b) {
        ExecutionEntry[] memory entries = new ExecutionEntry[](1);
        ExecutionEntry memory entry;
        entry.rollupUpdates = new RollupUpdate[](1);
        entry.rollupUpdates[0] =
            RollupUpdate({rollupId: rid, etherDelta: 0, currentRoot: op.previousEEZRoot, newRoot: op.archive});
        entry.destinationRollupId = rid;
        entry.success = true;
        if (op.fromEthereum) {
            entry.proxyEntryHash = crossChainCallHash(false, evmPeer, 0, aztecPeer, rid, 0, data);
            entry.rollingHash = RollingHashBuilder.entryBegin(entry.rollupUpdates, entry.proxyEntryHash);
            entry.returnData = result;
        } else {
            entry.l2ToL1Calls = new L2ToL1Call[](1);
            entry.l2ToL1Calls[0] = L2ToL1Call({
                gas: 0,
                revertNextNCalls: 0,
                isStatic: false,
                sourceAddress: aztecPeer,
                sourceRollupId: rid,
                targetAddress: evmPeer,
                value: 0,
                data: data
            });
            bytes32 h = RollingHashBuilder.entryBegin(entry.rollupUpdates, 0);
            h = RollingHashBuilder.appendCallBegin(h, crossChainCallHash(false, aztecPeer, rid, evmPeer, 0, 0, data));
            entry.rollingHash = RollingHashBuilder.appendCallEnd(h, true, result);
        }
        entries[0] = entry;
        b = immediateSingleRollupBatch(verifier, rid, entries, noStaticEntries());
        b.callData = context;
        b.immediateEntryCount = 1;
        b.bindMsgSenderInPublicInput = true;
    }

    function proofDigest(Operation calldata op) external view returns (bytes32) {
        return digest(batchFor(op));
    }

    function customProofDigest(Operation calldata op, Route calldata route) external view returns (bytes32) {
        return digest(customBatch(op, route));
    }

    function digest(ProofSystemBatchPerVerificationEntries memory b) internal view returns (bytes32) {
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
        verifyCheckpoint(op);
        if (op.fromEthereum) {
            require(ECDSA.recover(intentHash(op.id, op.failAfterReturn), userSignature) == user, "invalid intent");
        }
        failCaller = op.failAfterReturn;
        post(op, batchFor(op), proof);
        emit Settled(op.id, op.aztecTx, op.checkpoint, op.archive, op.result);
    }

    function settleCustom(Operation calldata op, Route calldata route, bytes calldata proof, bytes calldata signature)
        external
    {
        verifyCheckpoint(op);
        if (op.fromEthereum) {
            require(ECDSA.recover(customIntentHash(op.id, true, route), signature) == user, "invalid intent");
            callbackTarget = route.evmApp;
            callbackData = route.callback;
        }
        post(op, customBatch(op, route), proof);
        emit CustomSettled(op.id, op.aztecTx, op.checkpoint, op.archive, route.result);
    }

    function verifyCheckpoint(Operation calldata op) internal view {
        require(!completed[op.id] && op.checkpoint > 0, "duplicate or invalid checkpoint");
        require(
            nativeRollup.getPendingCheckpointNumber() == op.checkpoint
                && nativeRollup.archiveAt(op.checkpoint) == op.archive
                && nativeRollup.archiveAt(op.checkpoint - 1) == op.parentArchive,
            "checkpoint mismatch"
        );
    }

    function post(Operation calldata op, ProofSystemBatchPerVerificationEntries memory b, bytes calldata proof)
        internal
    {
        completed[op.id] = true;
        b.proofs[0] = proof;
        inCallback = op.fromEthereum;
        registry.postAndVerifyBatch(b);
        (, bytes32 consumedRoot,) = registry.rollups(rid);
        require(!inCallback && consumedRoot == op.archive, "EEZ entry not consumed");
    }

    function executeMetaCrossChainTransactions() external {
        require(msg.sender == address(registry) && inCallback, "unexpected callback");
        inCallback = false;
        if (callbackTarget == address(0)) {
            caller.incrementAztecAndStore(failCaller);
        } else {
            address target = callbackTarget;
            bytes memory data = callbackData;
            delete callbackTarget;
            delete callbackData;
            (bool ok, bytes memory reason) = target.call(data);
            if (!ok) {
                assembly ("memory-safe") { revert(add(reason, 32), mload(reason)) }
            }
        }
    }
}
