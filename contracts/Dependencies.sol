// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

// The demo deploys these upstream artifacts with viem.
import {Rollup} from "eez/src/rollupContract/Rollup.sol";
import {ECDSAProofSystem} from "eez/src/proofSystems/ECDSAProofSystem.sol";
import {TransparentUpgradeableProxy} from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";
