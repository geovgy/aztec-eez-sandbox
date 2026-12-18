// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {EEZ, ProofSystemBatchPerVerificationEntries} from "eez/src/EEZ.sol";
import {ExecutionEntry, RollupUpdate, L2ToL1Call, StaticExecutionEntry, ExpectedRootPerRollup, ExpectedL1ToL2Call} from "eez/src/interfaces/IEEZ.sol";
import {
    RollingHashBuilder,
    immediateSingleRollupBatch,
    noStaticEntries,
    crossChainCallHash,
    expectedL1toL2Hash
} from "eez/script/e2e/scenarios/shared/E2EHelpers.sol";

interface ILocalRoutes {
    function registered(bytes32 app, address peer) external view returns (bool);
    function noirForProxy(address proxy) external view returns (bytes32);
}

abstract contract LocalRoutes {
    // The selector is separate from the 16 x 31-byte AVM argument buffer.
    uint256 internal constant MAX_PAYLOAD = 16 * 31;
    uint64 public immutable rid;
    constructor(uint64 rollupId) { rid = rollupId; }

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

    // The EEZ wire type is uint64. This adapter accepts uint32 gas per
    // dimension, well above the local L1 block limit.
    struct DeliveryGas {
        uint32 ethereum;
        uint32 aztecL2;
        uint32 aztecDa;
    }

    struct Route {
        bytes32 noirApp;
        address evmApp;
        bytes data;
        bytes result;
        bytes callback;
        DeliveryGas gas;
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

    struct TreeCall {
        uint256 parent;
        bool fromEthereum;
        bytes32 noirApp;
        address evmApp;
        bytes data;
        bytes result;
        bool isStatic;
        bool success;
        uint32 rollback;
        DeliveryGas gas;
        // The signed AVM lookup identity. L1 lookups always use zero.
        uint64 callGas;
    }

    function virtualAddress(bytes32 noirApp) public pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode(noirApp)))));
    }

    function transition(bytes32 previous, bytes32 archive) internal view returns (ExecutionEntry memory entry) {
        entry.rollupUpdates = new RollupUpdate[](1);
        entry.rollupUpdates[0] = RollupUpdate({rollupId: rid, etherDelta: 0, currentRoot: previous, newRoot: archive});
        entry.destinationRollupId = rid;
        entry.success = true;
    }

    function staticRow(bytes32 root, Route calldata route) internal view returns (StaticExecutionEntry memory row) {
        row.expectedRoots = new ExpectedRootPerRollup[](1);
        row.expectedRoots[0] = ExpectedRootPerRollup(rid, root);
        row.proxyEntryHash = crossChainCallHash(true, route.evmApp, 0, virtualAddress(route.noirApp), rid, 0, route.data);
        row.destinationRollupId = rid;
        row.success = true;
        row.returnData = route.result;
    }
}

contract LocalBatchBuilder is LocalRoutes {
    EEZ immutable registry;
    address immutable verifier;
    ILocalRoutes immutable composer;

    constructor(EEZ e, address proofSystem, uint64 rollupId) LocalRoutes(rollupId) {
        registry = e;
        verifier = proofSystem;
        composer = ILocalRoutes(msg.sender);
    }

    function assemble(Operation calldata op, BatchLeg[] calldata calls, bytes32 outer)
        external view returns (ProofSystemBatchPerVerificationEntries memory b, bytes32[] memory afterCall)
    {
        uint256 n = calls.length;
        require(n > 0, "empty batch");
        require(outer != bytes32(0) || !op.fromEthereum || calls[0].route.callback.length >= 4, "missing batch callback");
        uint256 writes;
        for (uint256 i; i < n; i++) {
            Route calldata route = calls[i].route;
            require(route.data.length >= 4 && route.data.length <= 4 + MAX_PAYLOAD && route.result.length <= MAX_PAYLOAD, "invalid EEZ payload");
            if (outer == bytes32(0)) require(composer.registered(route.noirApp, route.evmApp), "pair not registered");
            else {
                require(i == 0 || route.callback.length == 0, "invalid discovered call");
                if (op.fromEthereum) {
                    require(uint256(outer) <= type(uint160).max, "invalid Ethereum address");
                    address proxy = registry.computeCrossChainProxyAddress(virtualAddress(route.noirApp), rid);
                    require(composer.noirForProxy(proxy) == route.noirApp && route.noirApp != 0, "unknown proxy");
                } else {
                    require(route.evmApp.code.length != 0 && route.noirApp != 0, "invalid destination");
                }
            }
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
                        keccak256(abi.encode(address(composer), current, op.id, op.aztecTx, i, route));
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
                e.l2ToL1Calls[i] = L2ToL1Call({gas: route.gas.ethereum, revertNextNCalls: 0, isStatic: calls[i].isStatic,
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
        b.callData = outer == bytes32(0) ? abi.encode(block.chainid, address(composer), op, calls)
            : abi.encode(block.chainid, address(composer), op, outer, calls);
        b.bindMsgSenderInPublicInput = true;
    }

    struct Fold {
        bytes32 hash;
        uint256 count;
        ExpectedL1ToL2Call[] nested;
        uint64[] routes;
    }

    struct RollbackState {
        uint32 active;
        bytes32[31] checkpoint;
    }

    // Assign the state transition to the lookup key, not the occurrence.
    // A caught rollback restores the queue cursor and root. An identical
    // retry must therefore be able to consume the very same entry.
    function rootTransitions(bytes32 id, bytes32 binding, RollupUpdate memory update,
        TreeCall[] calldata calls, uint64[] memory routes)
        private view returns (bytes32[] memory before, bytes32[] memory after_)
    {
        before = new bytes32[](calls.length);
        after_ = new bytes32[](calls.length);
        bytes32 root = update.currentRoot;
        bytes32 finalLabel = root;
        RollbackState memory state;
        for (uint256 i; i < calls.length; ++i) {
            TreeCall calldata c = calls[i];
            if (c.parent != 0) continue;
            root = atScope(state, c.rollback, root);
            before[i] = root;
            if (!c.isStatic && c.success) {
                root = keccak256(abi.encode(address(composer), id, binding, root, identity(c, routeAt(routes, i))));
                if (c.rollback == 0) finalLabel = root;
            }
            after_[i] = root;
        }
        require(atScope(state, 0, root) == finalLabel, "unbalanced root rollback");
        if (finalLabel != update.currentRoot) {
            for (uint256 i; i < calls.length; ++i) {
                if (before[i] == finalLabel) before[i] = update.newRoot;
                if (after_[i] == finalLabel) after_[i] = update.newRoot;
            }
        }
    }

    // Mirror the rollback of the source VM's queue cursor, root or rolling
    // hash. Exiting an outer scope restores its state after any inner one.
    function atScope(RollbackState memory state, uint32 next, bytes32 value) private pure returns (bytes32) {
        if (state.active == next) return value;
        uint32 leaving = state.active & ~next;
        uint32 entering = next & ~state.active;
        for (uint256 i = 31; i != 0;) {
            --i;
            if ((leaving & uint32(1 << i)) != 0) value = state.checkpoint[i];
        }
        for (uint256 i; entering != 0; ++i) {
            uint32 bit = uint32(1 << i);
            if ((entering & bit) == 0) continue;
            state.checkpoint[i] = value;
            entering &= ~bit;
        }
        state.active = next;
        return value;
    }

    struct RootPath {
        bytes32[] before;
        bytes32[] after_;
    }

    // Project each participant's native transition onto the same ordered
    // sequence of top-level proxy calls. The intermediate labels are local
    // to one batch. Only the last committed write consumes the real archive.
    function inboundEntries(bytes32 id, bytes32 binding, RollupUpdate[] memory updates,
        TreeCall[] calldata calls, uint64[] memory routes)
        private view returns (ExecutionEntry[] memory entries, StaticExecutionEntry[] memory statics)
    {
        RootPath[] memory paths = new RootPath[](updates.length);
        for (uint256 j; j < updates.length; ++j) {
            (paths[j].before, paths[j].after_) = rootTransitions(id, binding, updates[j], calls, routes);
        }
        entries = new ExecutionEntry[](calls.length);
        statics = new StaticExecutionEntry[](calls.length);
        uint256 entryCount;
        uint256 staticCount;
        uint256 staticScope;
        for (uint256 i; i < calls.length; ++i) {
            TreeCall calldata c = calls[i];
            uint64 chain = routeAt(routes, i);
            if (c.parent == 0) {
                staticScope = c.isStatic ? i + 1 : 0;
                if (!c.isStatic) {
                    ExecutionEntry memory entry;
                    entry.rollupUpdates = new RollupUpdate[](updates.length);
                    for (uint256 j; j < updates.length; ++j) {
                        entry.rollupUpdates[j] = RollupUpdate(updates[j].rollupId, 0, paths[j].before[i], paths[j].after_[i]);
                    }
                    entry.destinationRollupId = chain;
                    entry.proxyEntryHash = identity(c, chain);
                    entry.success = c.success;
                    entry.returnData = c.result;
                    expandEntry(entry, calls, i + 1, routes);
                    bool reused;
                    for (uint256 j; j < entryCount; ++j) {
                        if (entries[j].proxyEntryHash != entry.proxyEntryHash) continue;
                        bool matches = true;
                        for (uint256 k; k < updates.length; ++k) {
                            if (entries[j].rollupUpdates[k].currentRoot != paths[k].before[i]) matches = false;
                        }
                        if (matches) {
                            require(keccak256(abi.encode(entries[j])) == keccak256(abi.encode(entry)),
                                "ambiguous EEZ mutable retry");
                            reused = true;
                            break;
                        }
                    }
                    if (!reused) entries[entryCount++] = entry;
                }
            }
            if (staticScope != 0 && c.fromEthereum) {
                StaticExecutionEntry memory row;
                row.expectedRoots = new ExpectedRootPerRollup[](updates.length);
                for (uint256 j; j < updates.length; ++j) {
                    row.expectedRoots[j] = ExpectedRootPerRollup(updates[j].rollupId, paths[j].before[staticScope - 1]);
                }
                row.proxyEntryHash = identity(c, chain);
                row.destinationRollupId = chain;
                row.success = c.success;
                row.returnData = c.result;
                (row.l2ToL1Calls, row.rollingHash) = staticChildren(calls, i + 1, routes);
                statics[staticCount++] = row;
            }
        }
        assembly ("memory-safe") {
            mstore(entries, entryCount)
            mstore(statics, staticCount)
        }
    }

    function assembleTree(Operation calldata op, TreeCall[] calldata calls, bytes32 outer)
        external view returns (ProofSystemBatchPerVerificationEntries memory b)
    {
        require(outer != bytes32(0) && calls.length != 0 && calls.length <= 16, "invalid EEZ tree size");
        uint256 parent;
        for (uint256 i; i < calls.length; ++i) {
            TreeCall calldata c = calls[i];
            while (parent != 0 && parent != c.parent) parent = calls[parent - 1].parent;
            require(parent == c.parent && c.noirApp != 0 && (c.fromEthereum || c.evmApp.code.length != 0) &&
                c.data.length >= 4 && c.data.length <= 4 + MAX_PAYLOAD && c.result.length <= MAX_PAYLOAD &&
                c.rollback < 1 << 31 && (!c.fromEthereum || c.callGas == 0), "invalid EEZ call row");
            if (parent == 0) {
                require(c.fromEthereum == op.fromEthereum, "incorrect root direction");
            } else {
                require(c.fromEthereum != calls[parent - 1].fromEthereum &&
                    (!calls[parent - 1].isStatic || c.isStatic), "invalid nested EEZ direction or mode");
            }
            if (c.fromEthereum) {
                address proxy = registry.computeCrossChainProxyAddress(virtualAddress(c.noirApp), rid);
                require(composer.noirForProxy(proxy) == c.noirApp, "unknown Aztec proxy");
            }
            parent = i + 1;
        }
        ExecutionEntry[] memory entries;
        StaticExecutionEntry[] memory statics;
        ExecutionEntry memory entry = transition(op.previousEEZRoot, op.archive);
        if (op.fromEthereum) {
            (entries, statics) = inboundEntries(op.id, op.aztecTx, entry.rollupUpdates, calls, new uint64[](0));
        } else {
            entries = new ExecutionEntry[](1);
            expandEntry(entry, calls, 0, new uint64[](0));
            entries[0] = entry;
            statics = noStaticEntries();
        }
        b = immediateSingleRollupBatch(verifier, rid, entries, statics);
        b.immediateEntryCount = op.fromEthereum ? 0 : 1;
        b.expectedRootPerRollup = new ExpectedRootPerRollup[](1);
        b.expectedRootPerRollup[0] = ExpectedRootPerRollup(rid, op.previousEEZRoot);
        b.bindMsgSenderInPublicInput = true;
        b.callData = abi.encode(block.chainid, address(composer), op, outer, calls);
    }

    // The EVM projection contains only edges that cross L1. A direct L2 to
    // L2 call updates both roots without inventing an L1 delivery.
    function jointEntry(RollupUpdate[] calldata updates, TreeCall[] calldata calls, uint64[] calldata routes)
        external view returns (ExecutionEntry memory entry)
    {
        checkJointRoutes(updates, calls, routes, false);
        entry.rollupUpdates = updates;
        entry.destinationRollupId = rid;
        entry.success = true;
        expandEntry(entry, calls, 0, routes);
    }

    function jointQueues(bytes32 id, bytes32 binding, RollupUpdate[] calldata updates,
        TreeCall[] calldata calls, uint64[] calldata routes)
        external view returns (ExecutionEntry[] memory entries, StaticExecutionEntry[] memory statics)
    {
        require(calls.length > 0);
        checkJointRoutes(updates, calls, routes, true);
        return inboundEntries(id, binding, updates, calls, routes);
    }

    function checkJointRoutes(RollupUpdate[] calldata updates, TreeCall[] calldata calls,
        uint64[] calldata routes, bool fromEthereum) private view
    {
        require(updates.length >= 2 && calls.length == routes.length && calls.length <= 16);
        uint64 previous;
        for (uint256 i; i < updates.length; ++i) {
            require(updates[i].rollupId > previous);
            previous = updates[i].rollupId;
        }
        require(includesRollup(updates, rid));
        for (uint256 i; i < calls.length; ++i) {
            TreeCall calldata c = calls[i];
            require(includesRollup(updates, routes[i]));
            require(c.parent <= i && (c.parent == 0 ? c.fromEthereum == fromEthereum : c.fromEthereum != calls[c.parent - 1].fromEthereum));
        }
    }

    function includesRollup(RollupUpdate[] calldata updates, uint64 id) private pure returns (bool) {
        for (uint256 i; i < updates.length; ++i) if (updates[i].rollupId == id) return true;
        return false;
    }

    function routeAt(uint64[] memory routes, uint256 index) private view returns (uint64) {
        return routes.length == 0 ? rid : routes[index];
    }

    function identity(TreeCall calldata c, uint64 chain) private pure returns (bytes32) {
        address alias_ = virtualAddress(c.noirApp);
        return c.fromEthereum
            ? crossChainCallHash(c.isStatic, c.evmApp, 0, alias_, chain, 0, c.data)
            : crossChainCallHash(c.isStatic, alias_, chain, c.evmApp, 0, 0, c.data);
    }

    function asL1Call(TreeCall calldata c, uint64 chain) private pure returns (L2ToL1Call memory) {
        return L2ToL1Call({gas: c.gas.ethereum, revertNextNCalls: 0, isStatic: c.isStatic, sourceAddress: virtualAddress(c.noirApp),
            sourceRollupId: chain, targetAddress: c.evmApp, value: 0, data: c.data});
    }

    function expandEntry(ExecutionEntry memory e, TreeCall[] calldata calls, uint256 parent, uint64[] memory routes) private view {
        Fold memory f = Fold(RollingHashBuilder.entryBegin(e.rollupUpdates, e.proxyEntryHash), 0,
            new ExpectedL1ToL2Call[](calls.length), routes);
        e.l2ToL1Calls = foldL1Children(f, calls, parent);
        e.rollingHash = f.hash;
        uint256 count = f.count;
        ExpectedL1ToL2Call[] memory nested = f.nested;
        assembly ("memory-safe") { mstore(nested, count) }
        e.expectedL1ToL2Calls = nested;
    }

    function foldL1Children(Fold memory f, TreeCall[] calldata calls, uint256 parent)
        private view returns (L2ToL1Call[] memory list)
    {
        list = new L2ToL1Call[](calls.length);
        uint32[] memory masks = new uint32[](calls.length);
        uint32 used;
        uint256 n;
        for (uint256 i = parent; i < calls.length; ++i) {
            TreeCall calldata c = calls[i];
            if (c.parent != parent) continue;
            masks[n] = c.rollback;
            used |= c.rollback;
            list[n++] = asL1Call(c, routeAt(f.routes, i));
            f.hash = RollingHashBuilder.appendCallBegin(f.hash, identity(c, routeAt(f.routes, i)));
            bytes32 before = f.hash;
            appendAztecCallbacks(f, calls, i + 1);
            // A natural EVM revert undoes callback hash writes just like
            // storage writes, but the outer manager still hashes its outcome.
            f.hash = RollingHashBuilder.appendCallEnd(c.success ? f.hash : before, c.success, c.result);
        }
        // The reference executes forced spans with a local revert and
        // carries the actual call outcomes and cursor out of that revert.
        // If an inner span shares its start, the outer suffix starts after it.
        for (uint256 bitIndex = 31; used != 0 && bitIndex != 0;) {
            uint32 bit = uint32(1 << --bitIndex);
            if ((used & bit) == 0) continue;
            used &= ~bit;
            uint256 start;
            while (start < n && (masks[start] & bit) == 0) ++start;
            uint256 end = start;
            while (end < n && (masks[end] & bit) != 0) ++end;
            for (uint256 k = end; k < n; ++k) require((masks[k] & bit) == 0, "disjoint rollback span");
            while (start < end && list[start].revertNextNCalls != 0) start += list[start].revertNextNCalls;
            if (start < end) list[start].revertNextNCalls = uint16(end - start);
        }
        assembly ("memory-safe") { mstore(list, n) }
    }

    function staticChildren(TreeCall[] calldata calls, uint256 parent, uint64[] memory routes)
        private view returns (L2ToL1Call[] memory list, bytes32 hash)
    {
        list = new L2ToL1Call[](calls.length);
        uint256 n;
        for (uint256 i = parent; i < calls.length; ++i) {
            if (calls[i].parent != parent) continue;
            list[n++] = asL1Call(calls[i], routeAt(routes, i));
            hash = keccak256(abi.encodePacked(hash, calls[i].success, calls[i].result));
        }
        assembly ("memory-safe") { mstore(list, n) }
    }

    function appendAztecCallbacks(Fold memory f, TreeCall[] calldata calls, uint256 parent) private view {
        RollbackState memory state;
        for (uint256 i = parent; i < calls.length; ++i) {
            TreeCall calldata c = calls[i];
            if (c.parent != parent) continue;
            f.hash = atScope(state, c.rollback, f.hash);
            bytes32 hash = identity(c, routeAt(f.routes, i));
            uint256 slot = f.count++;
            ExpectedL1ToL2Call memory row;
            row.expectedL1toL2Hash = expectedL1toL2Hash(hash, f.hash);
            row.success = c.success;
            row.returnData = c.result;
            if (c.isStatic) {
                (row.l2ToL1Calls, row.revertedOrStaticRollingHash) = staticChildren(calls, i + 1, f.routes);
                // Static callback verification has its own accumulator.
                // Further static reentries match the same live entry hash.
                for (uint256 k = i + 1; k < calls.length; ++k) {
                    if (calls[k].parent == i + 1) appendAztecCallbacks(f, calls, k + 1);
                }
            } else {
                bytes32 before = f.hash;
                f.hash = RollingHashBuilder.appendNestedBegin(f.hash, hash);
                row.l2ToL1Calls = foldL1Children(f, calls, i + 1);
                if (c.success) {
                    f.hash = RollingHashBuilder.appendNestedEnd(f.hash);
                } else {
                    row.revertedOrStaticRollingHash = f.hash;
                    f.hash = before;
                }
            }
            f.nested[slot] = row;
        }
        f.hash = atScope(state, 0, f.hash);
    }

    function buildBatch(
        Operation calldata op,
        address aztecPeer,
        address evmPeer,
        bytes memory data,
        bytes memory result,
        bool isStatic,
        uint32 deliveryGas,
        bytes memory context
    ) external view returns (ProofSystemBatchPerVerificationEntries memory b) {
        ExecutionEntry[] memory entries = new ExecutionEntry[](1);
        ExecutionEntry memory entry = transition(op.previousEEZRoot, op.archive);
        if (op.fromEthereum) {
            entry.proxyEntryHash = crossChainCallHash(false, evmPeer, 0, aztecPeer, rid, 0, data);
            entry.rollingHash = RollingHashBuilder.entryBegin(entry.rollupUpdates, entry.proxyEntryHash);
            entry.returnData = result;
        } else {
            entry.l2ToL1Calls = new L2ToL1Call[](1);
            entry.l2ToL1Calls[0] = L2ToL1Call({
                gas: deliveryGas,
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

}
