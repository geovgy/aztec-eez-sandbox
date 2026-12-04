// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {EEZ} from "eez/src/EEZ.sol";
import {ICrossChainProxy} from "eez/src/interfaces/ICrossChainProxy.sol";

contract LocalBatchPreview {
    struct Call {
        address source;
        address target;
        bytes data;
        bool isStatic;
    }

    address private immutable registry = msg.sender;
    error CallFailed(uint256 index, bytes reason);

    // Simulate the entire list in a single EVM transaction, including transient
    // storage, the publisher's tx.origin, and calls from each real EEZ proxy.
    function quote(Call[] calldata calls) external returns (bytes[] memory) {
        (bool returned, bytes memory response) = registry.call(abi.encodeCall(this.execute, (calls)));
        require(!returned && response.length >= 32, "invalid simulation response");
        assembly ("memory-safe") {
            let data := add(response, 64)
            let size := sub(mload(response), 32)
            if iszero(mload(add(response, 32))) { revert(data, size) }
            return(data, size)
        }
    }

    function execute(Call[] calldata calls) external returns (bytes[] memory results) {
        require(address(this) == registry, "registry context required");
        results = new bytes[](calls.length);
        for (uint256 i; i < calls.length; ++i) {
            Call calldata c = calls[i];
            address proxy = EEZ(registry).computeCrossChainProxyAddress(c.source, 1);
            require(proxy.code.length != 0, "missing proxy");
            bytes memory data = abi.encodeCall(ICrossChainProxy.executeOnBehalf, (c.target, 0, c.data));
            (bool success, bytes memory result) = c.isStatic ? proxy.staticcall(data) : proxy.call(data);
            if (!success) revert CallFailed(i, result);
            results[i] = result;
        }
    }
}
