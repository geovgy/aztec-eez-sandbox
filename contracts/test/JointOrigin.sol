// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

interface IJointCounter {
    function bump(uint256 amount) external returns (uint256);
    function peek() external view returns (uint256);
}

/// The funded wallet calls this application in its own Ethereum transaction.
/// Zero is a read, so a single request can sample multiple intermediate roots.
contract JointOrigin {
    enum Mode { Normal, Reject, SkipLast }
    Mode public mode;
    uint256 public calls;
    address private immutable owner = msg.sender;

    event Applied(address indexed sender, address origin, uint256[] values);

    function setMode(Mode next) external {
        require(msg.sender == owner);
        mode = next;
    }

    function run(address expected, IJointCounter[] calldata targets, uint256[] calldata amounts) external {
        require(msg.sender == expected && targets.length == amounts.length, "wrong caller");
        ++calls;
        uint256[] memory results = new uint256[](targets.length);
        for (uint256 i; i < targets.length; ++i) {
            if (mode == Mode.SkipLast && i + 1 == targets.length) break;
            results[i] = amounts[i] == 0 ? targets[i].peek() : targets[i].bump(amounts[i]);
        }
        require(mode != Mode.Reject, "late Ethereum revert");
        emit Applied(msg.sender, tx.origin, results);
    }
}
