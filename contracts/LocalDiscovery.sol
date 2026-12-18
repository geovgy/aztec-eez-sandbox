// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {IGasCheck} from "./LocalBatchPreview.sol";
import {IEEZ} from "eez/src/interfaces/IEEZ.sol";
import {ICrossChainProxy} from "eez/src/interfaces/ICrossChainProxy.sol";

// Installed only on an Anvil fork. Runs the Ethereum projection of a call
// tree against the original contracts, through real proxy runtime bytecode.
contract LocalDiscovery {
    struct Row {
        uint256 parent;
        uint256 scope;
        uint256 afterWrite;
        address proxy;
        address source;
        address target;
        bool fromEthereum;
        bool isStatic;
        bool success;
        bool ready;
        uint32 rollback;
        uint32 deliveryGas;
        bytes data;
        bytes result;
    }

    address private immutable table;
    IGasCheck private immutable preflight;
    uint256 public immutable STATIC_CHECK_GAS;
    uint256 transient private scope;
    uint256 transient private lastWrite;
    error RollbackComplete();

    constructor(address programAddress, IEEZ registry) {
        table = programAddress;
        preflight = IGasCheck(address(registry));
        STATIC_CHECK_GAS = registry.STATIC_CHECK_GAS();
    }

    function replayAztecOrigin() external {
        Row[] memory rows = program();
        children(0, rows, 0, rows.length, 0);
    }

    function executeCrossChainCall(address source, bytes calldata data) external returns (bytes memory) {
        return this.replayMutable(lookup(program(), source, data, false, 0));
    }

    // The traced self-call identifies the selected row even when its frame
    // reverts and the next attempt finds the same entry again.
    function replayMutable(uint256 id) external returns (bytes memory) {
        require(msg.sender == address(this), "only replay");
        Row[] memory rows = program();
        lastWrite = id;
        children(id, rows, id, rows.length, 0);
        if (!rows[id - 1].success) fail(rows[id - 1].result);
        return rows[id - 1].result;
    }

    function staticCrossChainCall(address source, bytes calldata data) external view returns (bytes memory) {
        Row[] memory rows = program();
        uint256 id;
        while ((id = lookup(rows, source, data, true, id)) != 0) {
            bool matches = true;
            for (uint256 i = id; i < rows.length; ++i) {
                Row memory callback = rows[i];
                if (callback.parent != id) continue;
                require(callback.isStatic && !callback.fromEthereum, "nonstatic callback");
                bool success;
                bytes memory result;
                try this.receiveStatic(i + 1) returns (bytes memory data_) {
                    success = true;
                    result = data_;
                } catch (bytes memory data_) { result = data_; }
                if (callback.ready && (callback.success != success ||
                    keccak256(callback.result) != keccak256(result))) matches = false;
            }
            if (matches) {
                if (!rows[id - 1].success) fail(rows[id - 1].result);
                return rows[id - 1].result;
            }
        }
        revert("undiscovered EEZ static outcome");
    }

    function children(uint256 parent, Row[] memory rows, uint256 first, uint256 end, uint32 active) private {
        for (uint256 i = first; i < end; ++i) {
            if (rows[i].parent != parent) continue;
            require(!rows[i].fromEthereum, "wrong incoming direction");
            uint32 pending = rows[i].rollback & ~active;
            if (pending != 0) {
                uint32 bit = pending & (~pending + 1);
                uint256 next = i + 1;
                while (next < end && (rows[next].parent != parent || (rows[next].rollback & bit) != 0)) ++next;
                try this.replayRollback(parent, i, next, active | bit) { revert("rollback did not revert"); }
                catch (bytes memory data) {
                    if (keccak256(data) != keccak256(abi.encodeWithSelector(RollbackComplete.selector))) fail(data);
                }
                i = next - 1;
                continue;
            }
            // A receiver is its own EVM frame. Its result (including a revert)
            // is observed by the trace and must not abort sibling deliveries.
            if (rows[i].isStatic) {
                uint256 oldScope = scope;
                uint256 oldWrite = lastWrite;
                scope = i + 1;
                lastWrite = 0;
                try this.receiveStatic(i + 1) {} catch {}
                scope = oldScope;
                lastWrite = oldWrite;
            } else {
                try this.receiveCall(i + 1) {} catch {}
            }
        }
    }

    function replayRollback(uint256 parent, uint256 first, uint256 end, uint32 active) external {
        require(msg.sender == address(this), "only replay");
        children(parent, program(), first, end, active);
        revert RollbackComplete();
    }

    // External self calls are trace markers. They also isolate the mutable
    // outgoing cursor of each successive local frame.
    function receiveCall(uint256 id) external returns (bytes memory) {
        require(msg.sender == address(this), "only replay");
        Row memory row = program()[id - 1];
        uint256 oldScope = scope;
        uint256 oldWrite = lastWrite;
        scope = id;
        lastWrite = 0;
        (bool ok, bytes memory out) = row.proxy.call(payload(row));
        if (!ok) fail(out);
        scope = oldScope;
        lastWrite = oldWrite;
        return out;
    }

    function receiveStatic(uint256 id) external view returns (bytes memory) {
        require(msg.sender == address(this), "only replay");
        Row memory row = program()[id - 1];
        (bool ok, bytes memory out) = row.proxy.staticcall(payload(row));
        if (!ok) fail(out);
        return out;
    }

    function fail(bytes memory reason) private pure {
        assembly ("memory-safe") { revert(add(reason, 32), mload(reason)) }
    }

    function program() private view returns (Row[] memory) {
        return abi.decode(table.code, (Row[]));
    }

    function payload(Row memory row) private view returns (bytes memory data) {
        data = abi.encodeCall(ICrossChainProxy.executeOnBehalf, (row.target, row.deliveryGas, row.data));
        if (row.deliveryGas != 0) preflight.checkDelivery(row.deliveryGas, data.length);
    }

    function lookup(Row[] memory rows, address source, bytes calldata data, bool isStatic, uint256 start)
        private view returns (uint256)
    {
        for (uint256 i = start; i < rows.length; ++i) {
            Row memory row = rows[i];
            if (row.fromEthereum && row.scope == scope && row.afterWrite == lastWrite &&
                row.proxy == msg.sender && row.source == source && row.isStatic == isStatic &&
                keccak256(row.data) == keccak256(data)) return i + 1;
        }
        if (!isStatic) revert("undiscovered EEZ call");
        return 0;
    }
}
