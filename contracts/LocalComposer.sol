// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {EEZ, ProofSystemBatchPerVerificationEntries} from "eez/src/EEZ.sol";
import {ExecutionEntry, StaticExecutionEntry, ExpectedRootPerRollup} from "eez/src/interfaces/IEEZ.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {
    RollingHashBuilder,
    immediateSingleRollupBatch,
    noStaticEntries
} from "eez/script/e2e/scenarios/shared/E2EHelpers.sol";

import {LocalBatchBuilder, LocalRoutes} from "./LocalBatchBuilder.sol";

interface IAztecRollup {
    function archiveAt(uint256 checkpoint) external view returns (bytes32);
    function getPendingCheckpointNumber() external view returns (uint256);
    function getProvenCheckpointNumber() external view returns (uint256);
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
    address public immutable owner;
    uint32 public stored;

    constructor(ICounter target, address authorizedPoster, address authorizedUser) {
        proxy = target;
        poster = authorizedPoster;
        owner = authorizedUser;
    }

    function incrementAztec() public {
        require(msg.sender == poster || msg.sender == owner, "caller not authorized");
        stored = proxy.increment();
    }

    function incrementAztecAndStore(bool failAfterReturn) external {
        incrementAztec();
        require(!failAfterReturn, "caller reverted after return");
    }
    function incrementAztecBefore(uint256 lastBlock) external {
        incrementAztec();
        require(block.number <= lastBlock, "expired after proxy call");
    }
}

contract LocalComposer is LocalRoutes {
    error InvalidRegistration();
    error InvalidRoute();
    error Unauthorized();
    error InvalidCheckpoint();
    error IncompleteExecution();

    LocalBatchBuilder public immutable builder;
    address private bundlePoster;
    event BatchSettled(bytes32 indexed id, bytes32 indexed aztecTx, uint256 checkpoint, bytes32 archive, bytes[] results);
    event StaticBatchSettled(bytes32 indexed id, uint256 checkpoint, bytes32 archive, bytes[] results);

    // Present only while the registry's immediate execution hook is on the stack.
    bytes private batchCallbacks;
    event StaticReadSettled(bytes32 indexed id, uint256 checkpoint, bytes32 archive, bytes result);
    address public immutable registrar;
    mapping(bytes32 => mapping(address => bool)) public registered;
    mapping(address => bytes32) public noirForProxy;
    address private callbackTarget;
    bytes private callbackData;
    event CustomSettled(bytes32 indexed id, bytes32 indexed aztecTx, uint256 checkpoint, bytes32 archive, bytes result);

    EEZ public immutable registry;
    address public immutable verifier;
    IAztecRollup public immutable nativeRollup;
    bytes32 public immutable vkey;
    address public immutable remote;
    address public immutable user;
    mapping(address => bool) public canSendStatic;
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
        address authorizedUser,
        address[] memory staticUsers
    ) LocalRoutes(rollupId) {
        registrar = msg.sender;
        registry = e;
        verifier = proofSystem;
        nativeRollup = native;
        builder = new LocalBatchBuilder(e, proofSystem, rollupId);
        vkey = key;
        user = authorizedUser;
        canSendStatic[authorizedUser] = true;
        for (uint256 i; i < staticUsers.length; ++i) canSendStatic[staticUsers[i]] = true;
        // EEZ encodes a 20-byte virtual address. Bind it to the complete Noir address.
        remote = address(uint160(uint256(keccak256(abi.encode(noirApplication)))));
        counter = new LocalCounter();
        caller = new LocalCaller(ICounter(e.createCrossChainProxy(remote, rollupId)), address(this), authorizedUser);
    }

    function setBundlePoster(address poster) external {
        require(msg.sender == registrar && bundlePoster == address(0) && poster.code.length != 0);
        bundlePoster = poster;
    }

    function recordBundle(bytes32 id) external {
        require(msg.sender == bundlePoster && !completed[id]);
        completed[id] = true;
    }

    function intentHash(bytes32 id, bool fail) public view returns (bytes32) {
        return
            keccak256(abi.encode(block.chainid, address(this), id, fail, LocalCaller.incrementAztecAndStore.selector));
    }

    function registerPair(bytes32 noirApp, address evmApp) external returns (address proxy) {
        require(msg.sender == registrar && noirApp != bytes32(0) && evmApp.code.length != 0, InvalidRegistration());
        registered[noirApp][evmApp] = true;
        return registerProxy(noirApp);
    }

    function registerProxy(bytes32 noirApp) public returns (address proxy) {
        require(noirApp != 0, InvalidRegistration());
        proxy = registry.getOrCreateCrossChainProxy(virtualAddress(noirApp), rid);
        require(noirForProxy[proxy] == 0 || noirForProxy[proxy] == noirApp, InvalidRegistration());
        noirForProxy[proxy] = noirApp;
    }

    function customIntentHash(bytes32 id, bool fromEthereum, Route calldata route) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), id, fromEthereum, route));
    }

    function batchFor(Operation calldata op) internal view returns (ProofSystemBatchPerVerificationEntries memory b) {
        return builder.buildBatch(
            op,
            remote,
            op.fromEthereum ? address(caller) : address(counter),
            abi.encodeCall(ICounter.increment, ()),
            abi.encode(op.result),
            false,
            0,
            abi.encode(block.chainid, address(this), op)
        );
    }

    function customBatch(Operation calldata op, Route calldata route, bool isStatic)
        internal
        view
        returns (ProofSystemBatchPerVerificationEntries memory)
    {
        validateRoute(route);
        require(op.result == 0 && !op.failAfterReturn && op.archive != op.previousEEZRoot, InvalidRoute());
        return builder.buildBatch(
            op,
            virtualAddress(route.noirApp),
            route.evmApp,
            route.data,
            route.result,
            isStatic,
            route.gas.ethereum,
            abi.encode(block.chainid, address(this), op, route)
        );
    }

    function validateRoute(Route calldata route) internal view {
        require(registered[route.noirApp][route.evmApp], InvalidRegistration());
        require(route.data.length >= 4 && route.data.length <= 4 + MAX_PAYLOAD && route.result.length <= MAX_PAYLOAD, InvalidRoute());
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
            require(ECDSA.recover(intentHash(op.id, op.failAfterReturn), userSignature) == user, Unauthorized());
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
            require(ECDSA.recover(customIntentHash(op.id, true, route), signature) == user, Unauthorized());
            callbackTarget = route.evmApp;
            callbackData = route.callback;
        }
        post(op, customBatch(op, route, false), proof);
        emit CustomSettled(op.id, op.aztecTx, op.checkpoint, op.archive, route.result);
    }

    // An Aztec-origin read is part of the caller's state transition. EEZ uses
    // STATICCALL on the Ethereum destination and verifies its actual return bytes.
    function staticCallProofDigest(Operation calldata op, Route calldata route) external view returns (bytes32) {
        require(!op.fromEthereum, InvalidRoute());
        return digest(customBatch(op, route, true));
    }

    function settleStaticCall(Operation calldata op, Route calldata route, bytes calldata proof) external {
        require(!op.fromEthereum, InvalidRoute());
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
        require(checkpoint > 0, InvalidCheckpoint());
        checkTip(checkpoint, archive);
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

    function batchIntentHash(bytes32 id, bool fromEthereum, BatchLeg[] calldata calls) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), id, fromEthereum, calls));
    }

    function batchProofDigest(Operation calldata op, BatchLeg[] calldata calls) external view returns (bytes32) {
        (ProofSystemBatchPerVerificationEntries memory b,) = builder.assemble(op, calls, bytes32(0));
        return digest(b);
    }

    function settleBatch(Operation calldata op, BatchLeg[] calldata calls, bytes calldata proof, bytes calldata signature) external {
        settleApplicationBatch(op, calls, bytes32(0), proof, signature);
    }

    function composedProofDigest(Operation calldata op, bytes32 outer, BatchLeg[] calldata calls) external view returns (bytes32) {
        (ProofSystemBatchPerVerificationEntries memory b,) = builder.assemble(op, calls, outer);
        return digest(b);
    }

    function settleComposed(Operation calldata op, bytes32 outer, BatchLeg[] calldata calls, bytes calldata proof, bytes calldata signature) external {
        require(!op.fromEthereum && outer != bytes32(0));
        settleApplicationBatch(op, calls, outer, proof, signature);
    }

    function settleApplicationBatch(Operation calldata op, BatchLeg[] calldata calls, bytes32 outer, bytes calldata proof, bytes calldata signature) internal {
        (ProofSystemBatchPerVerificationEntries memory b, bytes32[] memory roots) = builder.assemble(op, calls, outer);
        bytes[] memory results = new bytes[](calls.length);
        for (uint256 i; i < calls.length; ++i) results[i] = calls[i].route.result;
        if (b.entries.length == 0) {
            require(canSendStatic[msg.sender] && !completed[op.id] && op.aztecTx == 0, Unauthorized());
            checkTip(op.checkpoint, op.archive);
            require(op.previousEEZRoot == op.archive, InvalidCheckpoint());
            completed[op.id] = true;
            b.proofs[0] = proof;
            registry.postAndVerifyBatch(b);
            for (uint256 i; i < calls.length; ++i) {
                if ((outer != bytes32(0) && i == 0) || calls[i].route.callback.length != 0) {
                    invokeApplication(outer == bytes32(0) ? calls[i].route.evmApp : address(uint160(uint256(outer))), calls[i].route.callback);
                }
            }
            emit StaticBatchSettled(op.id, op.checkpoint, op.archive, results);
            return;
        }
        verifyCheckpoint(op);
        require(op.parentArchive == op.previousEEZRoot && op.archive != op.previousEEZRoot && op.aztecTx != 0, InvalidCheckpoint());
        if (op.fromEthereum) {
            require(ECDSA.recover(batchIntentHash(op.id, true, calls), signature) == user, Unauthorized());
            batchCallbacks = abi.encode(calls, roots, address(uint160(uint256(outer))));
        }
        post(op, b, proof);
        emit BatchSettled(op.id, op.aztecTx, op.checkpoint, op.archive, results);
    }

    function staticReadProofDigest(StaticRead calldata request, Route calldata route) external view returns (bytes32) {
        return digest(staticReadBatch(request, route));
    }

    function settleStaticRead(StaticRead calldata request, Route calldata route, bytes calldata proof) external {
        require(canSendStatic[msg.sender] && !completed[request.id], Unauthorized());
        checkTip(request.checkpoint, request.archive);
        completed[request.id] = true;
        ProofSystemBatchPerVerificationEntries memory b = staticReadBatch(request, route);
        b.proofs[0] = proof;
        registry.postAndVerifyBatch(b);
        // A static-only batch has no meta hook. Its pool becomes available
        // immediately after posting, within this same transaction and block.
        invokeApplication(route.evmApp, route.callback);
        emit StaticReadSettled(request.id, request.checkpoint, request.archive, route.result);
    }

    // Enforce proof acceptance here even if someone calls the settlement
    // directly, outside the publisher's mandatory propose + prove multicall.
    function checkTip(uint256 checkpoint, bytes32 archive) public view {
        require(nativeRollup.getPendingCheckpointNumber() == checkpoint
            && nativeRollup.getProvenCheckpointNumber() == checkpoint
            && nativeRollup.archiveAt(checkpoint) == archive, InvalidCheckpoint());
    }

    function verifyCheckpoint(Operation calldata op) internal view {
        checkTip(op.checkpoint, op.archive);
        require(!completed[op.id] && op.checkpoint > 0 &&
            nativeRollup.archiveAt(op.checkpoint - 1) == op.parentArchive, InvalidCheckpoint());
    }

    function post(Operation calldata op, ProofSystemBatchPerVerificationEntries memory b, bytes calldata proof)
        internal
    {
        completed[op.id] = true;
        b.proofs[0] = proof;
        inCallback = op.fromEthereum;
        registry.postAndVerifyBatch(b);
        (, bytes32 consumedRoot,) = registry.rollups(rid);
        require(!inCallback && consumedRoot == op.archive, IncompleteExecution());
    }

    function executeMetaCrossChainTransactions() external {
        require(msg.sender == address(registry) && inCallback, Unauthorized());
        inCallback = false;
        if (batchCallbacks.length != 0) {
            (BatchLeg[] memory calls, bytes32[] memory roots, address outer) = abi.decode(batchCallbacks, (BatchLeg[], bytes32[], address));
            delete batchCallbacks;
            for (uint256 i; i < calls.length; ++i) {
                if ((outer != address(0) && i == 0) || calls[i].route.callback.length != 0) {
                    invokeApplication(outer == address(0) ? calls[i].route.evmApp : outer, calls[i].route.callback);
                }
                // A single application callback may drive several consecutive proxy calls.
                if (i + 1 < calls.length && calls[i + 1].route.callback.length == 0) continue;
                (, bytes32 root,) = registry.rollups(rid);
                require(root == roots[i], IncompleteExecution());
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
