// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {EEZ} from "eez/src/EEZ.sol";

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

    // Delegate the preflight to the exact upstream implementation. The
    // external view frame makes the simulation slightly conservative.
    function checkDelivery(uint64 cap, uint256 payloadLength) external view {
        if (!_hasEnoughCallGas(cap, payloadLength, 0)) revert InsufficientCallGas(cap);
    }
}
