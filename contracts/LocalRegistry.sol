// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {EEZ} from "eez/src/EEZ.sol";
import {ICrossChainProxy} from "eez/src/interfaces/ICrossChainProxy.sol";

import {LocalBatchPreview} from "./LocalBatchPreview.sol";

contract LocalRegistry is EEZ {
    LocalBatchPreview public immutable batchPreview = new LocalBatchPreview();

    // Only our immutable quoting contract can enter. Reverting the complete
    // delegate frame also discards every application write if sent as a real tx.
    fallback() external {
        address preview = address(batchPreview);
        require(msg.sender == preview);
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            calldatacopy(ptr, 0, calldatasize())
            let ok := delegatecall(gas(), preview, ptr, calldatasize(), 0, 0)
            mstore(ptr, ok)
            returndatacopy(add(ptr, 32), 0, returndatasize())
            revert(ptr, add(32, returndatasize()))
        }
    }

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
