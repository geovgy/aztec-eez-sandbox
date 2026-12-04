// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

interface IPriceBook {
    function price(uint256 quantity) external returns (uint256);
    function lastPrice() external view returns (uint256);
}

/// Independently deployed application for the local custom-contract example.
contract PriceBook is IPriceBook {
    address public immutable composer;

    constructor(address localComposer) {
        composer = localComposer;
    }

    uint256 public lastPrice;
    address public lastCaller;

    function price(uint256 quantity) external returns (uint256) {
        lastPrice = quantity * 5;
        lastCaller = msg.sender;
        return lastPrice;
    }

    function readRemote(IPriceBook proxy) external {
        require(msg.sender == composer, "composer only");
        lastPrice = proxy.lastPrice();
    }

    function readBuyRead(IPriceBook proxy, uint256 quantity, uint256 expectedBefore) external {
        require(msg.sender == composer, "composer only");
        require(proxy.lastPrice() == expectedBefore, "wrong initial read");
        uint256 total = proxy.price(quantity);
        require(proxy.lastPrice() == total, "wrong read after write");
        lastPrice = total;
    }

    function buy(IPriceBook proxy, uint256 quantity, uint256 ceiling) external {
        require(msg.sender == composer, "composer only");
        uint256 total = proxy.price(quantity);
        require(total <= ceiling, "above ceiling");
        lastPrice = total;
    }
}
