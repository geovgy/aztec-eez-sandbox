// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

interface IRemoteCounter {
    function bump(uint256 amount) external returns (uint256);
}

contract JointRelay {
    address public immutable source;
    IRemoteCounter public immutable target;
    address private immutable owner = msg.sender;
    uint256 public calls;
    uint256 public bias;

    constructor(address caller, IRemoteCounter peer) {
        source = caller;
        target = peer;
    }

    function setBias(uint256 adjustment) external {
        require(msg.sender == owner);
        bias = adjustment;
    }

    function bump(uint256 amount) external returns (uint256) {
        require(msg.sender == source);
        ++calls;
        return target.bump(amount) + bias;
    }
}
