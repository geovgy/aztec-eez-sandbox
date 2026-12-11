// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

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
        bytes data;
        bytes result;
    }

    address private immutable table;
    uint256 public immutable STATIC_CHECK_GAS;
    uint256 transient private scope;
    uint256 transient private lastWrite;

    constructor(address programAddress, IEEZ registry) {
        table = programAddress;
        STATIC_CHECK_GAS = registry.STATIC_CHECK_GAS();
    }

    function replayAztecOrigin() external {
        children(0, program());
    }

    function executeCrossChainCall(address source, bytes calldata data) external returns (bytes memory) {
        Row[] memory rows = program();
        uint256 id = lookup(rows, source, data, false);
        lastWrite = id;
        children(id, rows);
        return rows[id - 1].result;
    }

    function staticCrossChainCall(address source, bytes calldata data) external view returns (bytes memory) {
        Row[] memory rows = program();
        uint256 id = lookup(rows, source, data, true);
        for (uint256 i = id; i < rows.length; ++i) {
            if (rows[i].parent == id) {
                require(rows[i].isStatic && !rows[i].fromEthereum, "nonstatic callback");
                this.receiveStatic(i + 1);
            }
        }
        return rows[id - 1].result;
    }

    function children(uint256 parent, Row[] memory rows) private {
        for (uint256 i = parent; i < rows.length; ++i) {
            if (rows[i].parent != parent) continue;
            require(!rows[i].fromEthereum, "wrong incoming direction");
            if (rows[i].isStatic) this.receiveStatic(i + 1);
            else this.receiveCall(i + 1);
        }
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

    function payload(Row memory row) private pure returns (bytes memory) {
        return abi.encodeCall(ICrossChainProxy.executeOnBehalf, (row.target, 0, row.data));
    }

    function lookup(Row[] memory rows, address source, bytes calldata data, bool isStatic)
        private view returns (uint256)
    {
        for (uint256 i; i < rows.length; ++i) {
            Row memory row = rows[i];
            if (row.fromEthereum && row.scope == scope && row.afterWrite == lastWrite &&
                row.proxy == msg.sender && row.source == source && row.isStatic == isStatic &&
                keccak256(row.data) == keccak256(data)) return i + 1;
        }
        revert("undiscovered EEZ call");
    }
}
