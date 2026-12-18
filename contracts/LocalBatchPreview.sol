// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {EEZ} from "eez/src/EEZ.sol";
import {ICrossChainProxy} from "eez/src/interfaces/ICrossChainProxy.sol";

interface IGasCheck {
    function checkDelivery(uint64 cap, uint256 payloadLength) external view;
}

contract LocalBatchPreview {
    struct Call {
        uint64 rollupId;
        address source;
        address target;
        bytes data;
        bool isStatic;
        uint32 deliveryGas;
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
            address proxy = EEZ(registry).getOrCreateCrossChainProxy(c.source, c.rollupId);
            bytes memory data = abi.encodeCall(ICrossChainProxy.executeOnBehalf, (c.target, c.deliveryGas, c.data));
            if (c.deliveryGas != 0) IGasCheck(registry).checkDelivery(c.deliveryGas, data.length);
            (bool success, bytes memory result) = c.isStatic ? proxy.staticcall(data) : proxy.call(data);
            if (!success) revert CallFailed(i, result);
            results[i] = result;
        }
    }
}
