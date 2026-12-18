// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {EEZ} from "eez/src/EEZ.sol";
import {EEZL2} from "eez/src/L2/EEZL2.sol";
import {ProofSystemBatchPerVerificationEntries as Batch} from "eez/src/interfaces/IEEZ.sol";
import {IMetaCrossChainReceiver} from "eez/src/interfaces/IMetaCrossChainReceiver.sol";

/// Caller for the upstream transient meta hook. Only the configured
/// operator can supply the actions performed under this caller's identity.
contract BatchExecutor is IMetaCrossChainReceiver {
    struct Action {
        address to;
        bytes data;
        bool isStatic;
        bool success;
        bytes result;
    }

    EEZ public immutable registry;
    address public immutable operator;
    Action[] private actions;
    bool private running;

    event MetaExecuted(uint256 count);

    constructor(EEZ e, address submitter) {
        registry = e;
        operator = submitter;
    }

    function post(Batch calldata batch, Action[] calldata hook) external {
        require(msg.sender == operator && !running);
        running = true;
        for (uint256 i; i < hook.length; ++i) actions.push(hook[i]);
        registry.postAndVerifyBatch(batch);
        require(actions.length == 0, "meta hook not called");
        running = false;
    }

    function executeMetaCrossChainTransactions() external {
        require(msg.sender == address(registry) && running);
        uint256 n = actions.length;
        for (uint256 i; i < n; ++i) {
            Action memory a = actions[i];
            (bool ok, bytes memory result) = a.isStatic ? a.to.staticcall(a.data) : a.to.call(a.data);
            require(ok == a.success && keccak256(result) == keccak256(a.result), "meta result mismatch");
        }
        delete actions;
        emit MetaExecuted(n);
    }
}
