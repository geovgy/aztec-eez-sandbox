// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

interface ITreeCounter {
    function step(uint32 hops, uint256 deadline) external returns (uint256);
    function peek(uint32 hops) external view returns (uint256);
}

contract TreeCounter is ITreeCounter {
    address private immutable owner;
    address public peer;
    uint256 public ticks;

    constructor(address caller) { owner = caller; }

    function bind(address proxy) external {
        require(msg.sender == owner && peer == address(0), "invalid binding");
        peer = proxy;
    }

    function step(uint32 hops, uint256 deadline) external returns (uint256) {
        require(msg.sender == peer || msg.sender == owner, "unexpected Ethereum caller");
        ++ticks;
        uint256 remote = hops == 0 ? 0 : ITreeCounter(peer).step(hops - 1, type(uint64).max);
        require(block.number <= deadline, "late Ethereum failure");
        return ticks + remote;
    }

    function peek(uint32 hops) external view returns (uint256) {
        return ticks + (hops == 0 ? 0 : ITreeCounter(peer).peek(hops - 1));
    }
}
