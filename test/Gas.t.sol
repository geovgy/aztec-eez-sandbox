// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {Base} from "eez/test/Base.t.sol";
import {EEZBase} from "eez/src/base/EEZBase.sol";
import {EEZ, ProofSystemBatchPerVerificationEntries as Batch} from "eez/src/EEZ.sol";
import {LocalBatchBuilder, LocalRoutes} from "../contracts/LocalBatchBuilder.sol";

contract DeliveryGasTest is Base {
    LocalBatchBuilder builder;
    uint64 rid;
    address proxy;
    bytes32 constant APP = bytes32(uint256(123));
    mapping(address => bytes32) public noirForProxy;
    uint256 rate;

    function setUp() public {
        setUpBase();
        rid = uint64(_makeRollup(0).id);
        builder = new LocalBatchBuilder(rollups, address(ps), rid);
        proxy = rollups.createCrossChainProxy(builder.virtualAddress(APP), rid);
        noirForProxy[proxy] = APP;
    }

    function costly() external view returns (uint256) {
        require(msg.sender == proxy);
        uint256 start = gasleft();
        while (start - gasleft() < 70_000) {}
        return rate;
    }

    function row(uint256 parent, bool read, uint32 cap, uint256 answer)
        private view returns (LocalRoutes.TreeCall memory c)
    {
        c.noirApp = APP;
        c.evmApp = address(this);
        c.fromEthereum = parent == 0 && read;
        c.isStatic = read;
        c.data = c.fromEthereum ? bytes("rate") : abi.encodeCall(this.costly, ());
        c.parent = parent;
        c.gas.ethereum = cap;
        c.result = abi.encode(answer);
        c.success = true;
    }

    function quotes(uint256 first, uint256 count, uint32 cap) private view returns (Batch memory) {
        LocalRoutes.Operation memory op;
        op.fromEthereum = true;
        LocalRoutes.TreeCall[] memory rows = new LocalRoutes.TreeCall[](2 * count);
        for (uint256 i; i < count; ++i) {
            rows[2*i] = row(0, true, cap, first + i);
            rows[2*i + 1] = row(2*i + 1, true, cap, first + i);
        }
        return builder.assembleTree(op, rows, APP);
    }

    function gasSensitive() external view returns (uint256) {
        return gasleft() < 300_000 ? 1 : 2;
    }

    // Two different valid outcomes, identical callback evidence. Like
    // EEZExpressiveness, changing the caller budget still picks quote one.
    function testGasSensitiveStaticAnswersShareOneLookupPosition() public {
        LocalRoutes.Operation memory op;
        op.fromEthereum = true;
        LocalRoutes.TreeCall[] memory rows = new LocalRoutes.TreeCall[](2);
        for (uint256 i; i < 2; ++i) {
            uint32 cap = i == 0 ? 200_000 : 600_000;
            uint256 value = this.gasSensitive{gas: cap}();
            assertEq(value, i + 1);
            rows[i] = row(0, true, cap, value);
        }
        rollups.postAndVerifyBatch(builder.assembleTree(op, rows, APP));
        for (uint256 i; i < 2; ++i) {
            (bool ok, bytes memory result) = proxy.staticcall{gas: rows[i].gas.ethereum}("rate");
            assertTrue(ok);
            assertEq(result, abi.encode(uint256(1)));
        }
    }

    function testStaticScanChargesRejectedCallback() public {
        uint32 cap = 100_000;
        uint256 budget = 195_000;
        rate = 2;
        rollups.postAndVerifyBatch(quotes(2, 1, cap));
        (bool ok, bytes memory answer) = proxy.staticcall{gas: budget}("rate");
        assertTrue(ok);
        assertEq(answer, abi.encode(rate));

        rollups.postAndVerifyBatch(quotes(1, 2, cap));
        (ok, answer) = proxy.staticcall{gas: budget}("rate");
        assertFalse(ok);
        assertEq(answer, abi.encodeWithSelector(EEZBase.InsufficientCallGas.selector, uint64(cap)));
        (ok, answer) = proxy.staticcall{gas: 400_000}("rate");
        assertTrue(ok);
        assertEq(answer, abi.encode(rate));
    }

    function mutableBatch(uint32 cap) private view returns (Batch memory) {
        LocalRoutes.Operation memory op;
        op.archive = bytes32(uint256(1));
        LocalRoutes.TreeCall[] memory rows = new LocalRoutes.TreeCall[](1);
        rows[0] = row(0, false, cap, 0);
        return builder.assembleTree(op, rows, APP);
    }

    function testDeliveryCapIsIndependentOfLookupAndFlatHash() public view {
        Batch memory uncapped = mutableBatch(0);
        Batch memory limited = mutableBatch(100_000);
        assertEq(uncapped.entries[0].rollingHash, limited.entries[0].rollingHash);
        assertEq(limited.entries[0].l2ToL1Calls[0].gas, 100_000);
        assertTrue(keccak256(abi.encode(uncapped.entries)) != keccak256(abi.encode(limited.entries)));
        assertEq(quotes(2, 1, 0).staticEntries[0].proxyEntryHash, quotes(2, 1, 1).staticEntries[0].proxyEntryHash);
    }

    function testPreflightShortageCannotCommitSuccessfulMutableQuote() public {
        Batch memory b = mutableBatch(2_000_000);
        vm.expectRevert(EEZ.AllImmediateL2TxsFailed.selector);
        rollups.postAndVerifyBatch{gas: 1_000_000}(b);
        assertEq(_getRollupState(rid), 0);
        rollups.postAndVerifyBatch{gas: 4_000_000}(b);
        assertEq(_getRollupState(rid), bytes32(uint256(1)));
    }
}
