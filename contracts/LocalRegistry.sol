// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {EEZ} from "eez/src/EEZ.sol";
import {ICrossChainProxy} from "eez/src/interfaces/ICrossChainProxy.sol";

contract LocalRegistry is EEZ {
    constructor(address operator) EEZ(operator) {}

    // eth_call preview through the identical proxy and EVM static frame used at settlement.
    function previewStatic(address source, address target, bytes calldata data) external view returns (bytes memory) {
        require(msg.sender == RECOVERY_ADDRESS);
        address proxy = computeCrossChainProxyAddress(source, 1);
        require(proxy.code.length != 0);
        (bool ok, bytes memory result) = proxy.staticcall(abi.encodeCall(ICrossChainProxy.executeOnBehalf, (target, 0, data)));
        if (!ok) {
            assembly ("memory-safe") { revert(add(result, 32), mload(result)) }
        }
        return result;
    }
}
