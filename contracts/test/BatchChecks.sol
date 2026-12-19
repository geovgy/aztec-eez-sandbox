// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {EEZ} from "eez/src/EEZ.sol";

contract BatchChecks {
    uint256 public value;
    address public lastSender;

    function consume(address proxy, bytes calldata data, bool isStatic, uint256 answer) external {
        (bool ok, bytes memory out) = isStatic ? proxy.staticcall(data) : proxy.call(data);
        require(ok && abi.decode(out, (uint256)) == answer, "unexpected proxy answer");
    }

    function bump() external returns (uint256) {
        lastSender = msg.sender;
        return ++value;
    }

    // A real intervening transaction. A read at the end of the block
    // alone cannot show a partially consumed, subsequently replaced queue.
    function check(EEZ registry, uint64 id, bytes32 expectedRoot, uint256 index, uint256 length) external view {
        (,bytes32 root,) = registry.rollups(id);
        require(root == expectedRoot && registry.entryQueueIndex(id) == index &&
            registry.queueLength(id) == length, "wrong queue");
    }
}
