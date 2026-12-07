// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {IEEZ} from "eez/src/interfaces/IEEZ.sol";

// Installed only on the disposable discovery fork. Real CrossChainProxy runtime
// still classifies CALL vs STATICCALL and passes its original caller and calldata.
contract LocalDiscovery {
    struct Answer {
        address proxy;
        address source;
        bytes data;
        bool isStatic;
        bytes result;
    }

    address private immutable table;
    uint256 public immutable STATIC_CHECK_GAS;
    uint256 transient private writes;

    constructor(address answers, IEEZ registry) {
        table = answers;
        STATIC_CHECK_GAS = registry.STATIC_CHECK_GAS();
    }

    function executeCrossChainCall(address source, bytes calldata data) external returns (bytes memory result) {
        result = lookup(source, data, false);
        ++writes;
    }

    function staticCrossChainCall(address source, bytes calldata data) external view returns (bytes memory) {
        return lookup(source, data, true);
    }

    function lookup(address source, bytes calldata data, bool isStatic) private view returns (bytes memory) {
        Answer[] memory answers = abi.decode(table.code, (Answer[]));
        uint256 priorWrites;
        for (uint256 i; i < answers.length; ++i) {
            Answer memory a = answers[i];
            if (priorWrites == writes && a.proxy == msg.sender && a.source == source &&
                a.isStatic == isStatic && keccak256(a.data) == keccak256(data)) return a.result;
            if (!a.isStatic) ++priorWrites;
        }
        revert("undiscovered EEZ call");
    }
}
