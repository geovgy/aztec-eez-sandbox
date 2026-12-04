// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {EEZ, ProofSystemBatchPerVerificationEntries} from "eez/src/EEZ.sol";
import {ExecutionEntry, RollupUpdate, L2ToL1Call, StaticExecutionEntry, ExpectedRootPerRollup} from "eez/src/interfaces/IEEZ.sol";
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
    struct StaticRead {
        bytes32 id;
        uint256 checkpoint;
        bytes32 archive;
    }

    struct BatchLeg {
        Route route;
        bool isStatic;
    }

    event BatchSettled(bytes32 indexed id, bytes32 indexed aztecTx, uint256 checkpoint, bytes32 archive, bytes[] results);
    event StaticBatchSettled(bytes32 indexed id, uint256 checkpoint, bytes32 archive, bytes[] results);

    // Present only while the registry's immediate execution hook is on the stack.
    bytes private batchCallbacks;
    event StaticReadSettled(bytes32 indexed id, uint256 checkpoint, bytes32 archive, bytes result);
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
            false,
            abi.encode(block.chainid, address(this), op)
        );
    }

    function customBatch(Operation calldata op, Route calldata route, bool isStatic)
        internal
        view
        returns (ProofSystemBatchPerVerificationEntries memory)
    {
        validateRoute(route);
        require(op.result == 0 && !op.failAfterReturn && op.archive != op.previousEEZRoot, "invalid custom operation");
        return buildBatch(
            op,
            virtualAddress(route.noirApp),
            route.evmApp,
            route.data,
            route.result,
            isStatic,
            abi.encode(block.chainid, address(this), op, route)
        );
    }

    function validateRoute(Route calldata route) internal view {
        require(registered[route.noirApp][route.evmApp], "pair not registered");
        require(route.data.length >= 4 && route.data.length <= 260 && route.result.length <= 256, "invalid EEZ payload");
    }

    function transition(bytes32 previous, bytes32 archive) internal view returns (ExecutionEntry memory entry) {
        entry.rollupUpdates = new RollupUpdate[](1);
        entry.rollupUpdates[0] = RollupUpdate({rollupId: rid, etherDelta: 0, currentRoot: previous, newRoot: archive});
        entry.destinationRollupId = rid;
        entry.success = true;
    }

    function buildBatch(
        Operation calldata op,
        address aztecPeer,
        address evmPeer,
        bytes memory data,
        bytes memory result,
        bool isStatic,
        bytes memory context
    ) internal view returns (ProofSystemBatchPerVerificationEntries memory b) {
        ExecutionEntry[] memory entries = new ExecutionEntry[](1);
        ExecutionEntry memory entry = transition(op.previousEEZRoot, op.archive);
        if (op.fromEthereum) {
            entry.proxyEntryHash = crossChainCallHash(false, evmPeer, 0, aztecPeer, rid, 0, data);
            entry.rollingHash = RollingHashBuilder.entryBegin(entry.rollupUpdates, entry.proxyEntryHash);
            entry.returnData = result;
        } else {
            entry.l2ToL1Calls = new L2ToL1Call[](1);
            entry.l2ToL1Calls[0] = L2ToL1Call({
                gas: 0,
                revertNextNCalls: 0,
                isStatic: isStatic,
                sourceAddress: aztecPeer,
                sourceRollupId: rid,
                targetAddress: evmPeer,
                value: 0,
                data: data
            });
            bytes32 h = RollingHashBuilder.entryBegin(entry.rollupUpdates, 0);
            h = RollingHashBuilder.appendCallBegin(h, crossChainCallHash(isStatic, aztecPeer, rid, evmPeer, 0, 0, data));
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
        return digest(customBatch(op, route, false));
    }

    function digest(ProofSystemBatchPerVerificationEntries memory b) internal view returns (bytes32) {
        bytes32[] memory entries = new bytes32[](b.entries.length);
        for (uint256 i; i < entries.length; ++i) entries[i] = keccak256(abi.encode(b.entries[i]));
        bytes32[] memory statics = new bytes32[](b.staticEntries.length);
        for (uint256 i; i < statics.length; ++i) statics[i] = keccak256(abi.encode(b.staticEntries[i]));
        bytes32[] memory custom = new bytes32[](1);
        custom[0] = keccak256(abi.encode(rid, bytes("")));
        bytes memory emptyArray = abi.encode(new bytes32[](0));
        bytes32 shared = keccak256(
            abi.encodePacked(
                abi.encode(entries), abi.encode(statics), emptyArray, keccak256(b.callData), abi.encode(custom), address(this)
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
        post(op, customBatch(op, route, false), proof);
        emit CustomSettled(op.id, op.aztecTx, op.checkpoint, op.archive, route.result);
    }

    // An Aztec-origin read is part of the caller's state transition. EEZ uses
    // STATICCALL on the Ethereum destination and verifies its actual return bytes.
    function staticCallProofDigest(Operation calldata op, Route calldata route) external view returns (bytes32) {
        require(!op.fromEthereum, "expected Aztec caller");
        return digest(customBatch(op, route, true));
    }

    function settleStaticCall(Operation calldata op, Route calldata route, bytes calldata proof) external {
        require(!op.fromEthereum, "expected Aztec caller");
        verifyCheckpoint(op);
        post(op, customBatch(op, route, true), proof);
        emit CustomSettled(op.id, op.aztecTx, op.checkpoint, op.archive, route.result);
    }

    // Advance EEZ with actual native checkpoints even when they contain only
    // ordinary Aztec transactions. A subsequent lookup can pin that exact state.
    function nativeBatch(uint256 checkpoint, bytes32 previousRoot, bytes32 archive)
        internal view returns (ProofSystemBatchPerVerificationEntries memory b)
    {
        ExecutionEntry[] memory entries = new ExecutionEntry[](1);
        entries[0] = transition(previousRoot, archive);
        entries[0].rollingHash = RollingHashBuilder.entryBegin(entries[0].rollupUpdates, bytes32(0));
        b = immediateSingleRollupBatch(verifier, rid, entries, noStaticEntries());
        b.callData = abi.encode(block.chainid, address(this), checkpoint, previousRoot, archive);
        b.bindMsgSenderInPublicInput = true;
    }

    function nativeProofDigest(uint256 checkpoint, bytes32 previousRoot, bytes32 archive) external view returns (bytes32) {
        return digest(nativeBatch(checkpoint, previousRoot, archive));
    }

    function syncNative(uint256 checkpoint, bytes32 previousRoot, bytes32 archive, bytes calldata proof) external {
        require(nativeRollup.getPendingCheckpointNumber() == checkpoint && checkpoint > 0
            && nativeRollup.archiveAt(checkpoint) == archive,
            "checkpoint mismatch");
        ProofSystemBatchPerVerificationEntries memory b = nativeBatch(checkpoint, previousRoot, archive);
        b.proofs[0] = proof;
        registry.postAndVerifyBatch(b);
    }

    function staticReadBatch(StaticRead calldata request, Route calldata route)
        internal view returns (ProofSystemBatchPerVerificationEntries memory b)
    {
        validateRoute(route);
        StaticExecutionEntry[] memory rows = new StaticExecutionEntry[](1);
        rows[0] = staticRow(request.archive, route);
        b = immediateSingleRollupBatch(verifier, rid, new ExecutionEntry[](0), rows);
        b.expectedRootPerRollup = rows[0].expectedRoots;
        b.callData = abi.encode(block.chainid, address(this), request, route);
        b.bindMsgSenderInPublicInput = true;
    }

    function staticRow(bytes32 root, Route calldata route) internal view returns (StaticExecutionEntry memory row) {
        row.expectedRoots = new ExpectedRootPerRollup[](1);
        row.expectedRoots[0] = ExpectedRootPerRollup(rid, root);
        row.proxyEntryHash = crossChainCallHash(true, route.evmApp, 0, virtualAddress(route.noirApp), rid, 0, route.data);
        row.destinationRollupId = rid;
        row.success = true;
        row.returnData = route.result;
    }

    function batchIntentHash(bytes32 id, bool fromEthereum, BatchLeg[] calldata calls) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), id, fromEthereum, calls));
    }

    function assemble(Operation calldata op, BatchLeg[] calldata calls)
        internal view returns (ProofSystemBatchPerVerificationEntries memory b, bytes32[] memory afterCall)
    {
        uint256 n = calls.length;
        require(n > 0, "empty batch");
        require(!op.fromEthereum || calls[0].route.callback.length >= 4, "missing batch callback");
        uint256 writes;
        for (uint256 i; i < n; i++) {
            validateRoute(calls[i].route);
            if (!calls[i].isStatic) ++writes;
        }
        uint256 count = op.fromEthereum ? writes : 1;
        ExecutionEntry[] memory entries = new ExecutionEntry[](count);
        StaticExecutionEntry[] memory statics = new StaticExecutionEntry[](op.fromEthereum ? n - writes : 0);
        afterCall = new bytes32[](n);
        bytes32 current = op.previousEEZRoot;
        if (op.fromEthereum) {
            uint256 w;
            uint256 r;
            for (uint256 i; i < n; i++) {
                Route calldata route = calls[i].route;
                if (calls[i].isStatic) {
                    StaticExecutionEntry memory row = staticRow(current, route);
                    for (uint256 j; j < r; ++j) {
                        if (statics[j].proxyEntryHash == row.proxyEntryHash && statics[j].expectedRoots[0].root == current) {
                            require(keccak256(statics[j].returnData) == keccak256(row.returnData), "ambiguous static result");
                        }
                    }
                    statics[r++] = row;
                } else {
                    // Inside one native transaction there is only one final archive. Bind
                    // intermediate EEZ states to the ordered, attested transaction prefix.
                    bytes32 next = w + 1 == writes ? op.archive :
                        keccak256(abi.encode(address(this), current, op.id, op.aztecTx, i, route));
                    ExecutionEntry memory e = transition(current, next);
                    e.proxyEntryHash = crossChainCallHash(false, route.evmApp, 0, virtualAddress(route.noirApp), rid, 0, route.data);
                    e.rollingHash = RollingHashBuilder.entryBegin(e.rollupUpdates, e.proxyEntryHash);
                    e.returnData = route.result;
                    entries[w++] = e;
                    current = next;
                }
                afterCall[i] = current;
            }
        } else {
            ExecutionEntry memory e = transition(current, op.archive);
            e.l2ToL1Calls = new L2ToL1Call[](n);
            bytes32 h = RollingHashBuilder.entryBegin(e.rollupUpdates, bytes32(0));
            for (uint256 i; i < n; i++) {
                Route calldata route = calls[i].route;
                address source = virtualAddress(route.noirApp);
                e.l2ToL1Calls[i] = L2ToL1Call({gas: 0, revertNextNCalls: 0, isStatic: calls[i].isStatic,
                    sourceAddress: source, sourceRollupId: rid, targetAddress: route.evmApp, value: 0, data: route.data});
                h = RollingHashBuilder.appendCallBegin(h, crossChainCallHash(calls[i].isStatic, source, rid, route.evmApp, 0, 0, route.data));
                h = RollingHashBuilder.appendCallEnd(h, true, route.result);
            }
            e.rollingHash = h;
            entries[0] = e;
        }
        b = immediateSingleRollupBatch(verifier, rid, entries, statics);
        b.immediateEntryCount = count;
        if (count > 0) b.immediateStaticEntryCount = statics.length;
        b.expectedRootPerRollup = new ExpectedRootPerRollup[](1);
        b.expectedRootPerRollup[0] = ExpectedRootPerRollup(rid, op.previousEEZRoot);
        b.callData = abi.encode(block.chainid, address(this), op, calls);
        b.bindMsgSenderInPublicInput = true;
    }

    function batchProofDigest(Operation calldata op, BatchLeg[] calldata calls) external view returns (bytes32) {
        (ProofSystemBatchPerVerificationEntries memory b,) = assemble(op, calls);
        return digest(b);
    }

    function settleBatch(Operation calldata op, BatchLeg[] calldata calls, bytes calldata proof, bytes calldata signature) external {
        (ProofSystemBatchPerVerificationEntries memory b, bytes32[] memory roots) = assemble(op, calls);
        bytes[] memory results = new bytes[](calls.length);
        for (uint256 i; i < calls.length; ++i) results[i] = calls[i].route.result;
        if (b.entries.length == 0) {
            require(msg.sender == user && !completed[op.id] && op.aztecTx == 0, "unauthorized or duplicate read");
            require(nativeRollup.getPendingCheckpointNumber() == op.checkpoint && nativeRollup.archiveAt(op.checkpoint) == op.archive
                && op.previousEEZRoot == op.archive, "stale read");
            completed[op.id] = true;
            b.proofs[0] = proof;
            registry.postAndVerifyBatch(b);
            for (uint256 i; i < calls.length; ++i) {
                if (calls[i].route.callback.length != 0) invokeApplication(calls[i].route.evmApp, calls[i].route.callback);
            }
            emit StaticBatchSettled(op.id, op.checkpoint, op.archive, results);
            return;
        }
        verifyCheckpoint(op);
        require(op.parentArchive == op.previousEEZRoot && op.archive != op.previousEEZRoot && op.aztecTx != 0, "invalid batch checkpoint");
        if (op.fromEthereum) {
            require(ECDSA.recover(batchIntentHash(op.id, true, calls), signature) == user, "invalid batch intent");
            batchCallbacks = abi.encode(calls, roots);
        }
        post(op, b, proof);
        emit BatchSettled(op.id, op.aztecTx, op.checkpoint, op.archive, results);
    }

    function staticReadProofDigest(StaticRead calldata request, Route calldata route) external view returns (bytes32) {
        return digest(staticReadBatch(request, route));
    }

    function settleStaticRead(StaticRead calldata request, Route calldata route, bytes calldata proof) external {
        require(msg.sender == user && !completed[request.id], "unauthorized or duplicate read");
        require(nativeRollup.getPendingCheckpointNumber() == request.checkpoint
            && nativeRollup.archiveAt(request.checkpoint) == request.archive, "stale read");
        completed[request.id] = true;
        ProofSystemBatchPerVerificationEntries memory b = staticReadBatch(request, route);
        b.proofs[0] = proof;
        registry.postAndVerifyBatch(b);
        // A static-only batch has no meta hook. Its pool becomes available
        // immediately after posting, within this same transaction and block.
        invokeApplication(route.evmApp, route.callback);
        emit StaticReadSettled(request.id, request.checkpoint, request.archive, route.result);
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
        if (batchCallbacks.length != 0) {
            (BatchLeg[] memory calls, bytes32[] memory roots) = abi.decode(batchCallbacks, (BatchLeg[], bytes32[]));
            delete batchCallbacks;
            for (uint256 i; i < calls.length; ++i) {
                if (calls[i].route.callback.length != 0) invokeApplication(calls[i].route.evmApp, calls[i].route.callback);
                // A single application callback may drive several consecutive proxy calls.
                if (i + 1 < calls.length && calls[i + 1].route.callback.length == 0) continue;
                (, bytes32 root,) = registry.rollups(rid);
                require(root == roots[i], "unexpected batch progress");
            }
        } else if (callbackTarget == address(0)) {
            caller.incrementAztecAndStore(failCaller);
        } else {
            address target = callbackTarget;
            bytes memory data = callbackData;
            delete callbackTarget;
            delete callbackData;
            invokeApplication(target, data);
        }
    }

    function invokeApplication(address target, bytes memory data) internal {
        (bool ok, bytes memory reason) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") { revert(add(reason, 32), mload(reason)) }
        }
    }
}
