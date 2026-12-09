// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {Script} from "forge-std/Script.sol";
import {Quote} from "./Quote.sol";

contract Deploy is Script {
    function run(address settlement) external returns (address evmApp) {
        vm.startBroadcast();
        evmApp = address(new Quote(settlement));
        vm.stopBroadcast();
    }
}
