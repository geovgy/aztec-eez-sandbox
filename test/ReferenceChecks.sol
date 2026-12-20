// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {LocalBatchBuilder, LocalRoutes} from "../contracts/LocalBatchBuilder.sol";
import {CallPatternActor as Actor} from "eez/test/mocks/CallPatternContracts.sol";
import {Bridge} from "eez/src/periphery/Bridge.sol";
import {TransparentUpgradeableProxy} from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";
import {GasSensitiveStaticRead} from "eez/test/EEZExpressiveness.t.sol";
import {GasBurner} from "eez/script/e2e/scenarios/multi_call/L1_to_L2/gas-burn-multi/E2EGasBurnMulti.s.sol";
import {StaticReadThenRollbackWriteL2Actions} from "eez/script/e2e/scenarios/static/L2_to_L1/staticReadThenRollbackWriteL2/E2EStaticReadThenRollbackWriteL2.s.sol";
import {RollbackGroupWithStaticReadThenWriteL2Actions} from "eez/script/e2e/scenarios/revert/L2_to_L1/rollbackGroupWithStaticReadThenWriteL2/E2ERollbackGroupWithStaticReadThenWriteL2.s.sol";
import {NestedRollbackGroupsRestoreStateBeforeContinuationL2Actions} from "eez/script/e2e/scenarios/revert/L2_to_L1/nestedRollbackGroupsRestoreStateBeforeContinuationL2/E2ENestedRollbackGroupsRestoreStateBeforeContinuationL2.s.sol";
import {CatchRemoteRevertAfterCallbackL2Actions} from "eez/script/e2e/scenarios/revert/L2_to_L1/catchRemoteRevertAfterCallbackL2/E2ECatchRemoteRevertAfterCallbackL2.s.sol";

// Run against the actual Ethereum fixture after settlement. Only the two
// root labels are normalized. The runner checks the real archives separately.
function compare(LocalBatchBuilder builder, LocalRoutes.TreeCall[] calldata calls, bytes32 expected) view {
    LocalRoutes.Operation memory op;
    op.previousEEZRoot = keccak256("l2-initial-state");
    op.archive = keccak256("call-pattern-final");
    bytes32 outer = calls[0].noirApp;
    bytes32 actual = keccak256(abi.encode(builder.assembleTree(op, calls, outer).entries));
    require(actual == expected, "EEZ call table or rolling hash differs from upstream");
}

contract SeparateCheck is StaticReadThenRollbackWriteL2Actions {
    function _e2eRollupId() internal pure override returns (uint64) { return 1; }

    function check(LocalBatchBuilder builder, address target, bytes32 app, LocalRoutes.TreeCall[] calldata calls) external view {
        _checkDestination(Actor(target));
        compare(builder, calls, keccak256(abi.encode(_tables(target, builder.virtualAddress(app)).l1)));
    }
}

contract MixedCheck is RollbackGroupWithStaticReadThenWriteL2Actions {
    function _e2eRollupId() internal pure override returns (uint64) { return 1; }

    function check(LocalBatchBuilder builder, address target, bytes32 app, LocalRoutes.TreeCall[] calldata calls) external view {
        _checkDestination(Actor(target));
        compare(builder, calls, keccak256(abi.encode(_tables(target, builder.virtualAddress(app)).l1)));
    }
}

contract NestedCheck is NestedRollbackGroupsRestoreStateBeforeContinuationL2Actions {
    function _e2eRollupId() internal pure override returns (uint64) { return 1; }

    function check(LocalBatchBuilder builder, address target, bytes32 app, LocalRoutes.TreeCall[] calldata calls) external view {
        _checkDestination(Actor(target));
        compare(builder, calls, keccak256(abi.encode(_tables(target, builder.virtualAddress(app)).l1)));
    }
}

contract CaughtCheck is CatchRemoteRevertAfterCallbackL2Actions {
    function _e2eRollupId() internal pure override returns (uint64) { return 1; }

    function check(LocalBatchBuilder builder, address target, bytes32 app, LocalRoutes.TreeCall[] calldata calls) external view {
        _checkDestination(Actor(target));
        compare(builder, calls, keccak256(abi.encode(_tables(target, builder.virtualAddress(app)).l1)));
    }
}
