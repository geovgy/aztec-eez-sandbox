// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

interface IQuote {
    function price(uint256 quantity) external returns (uint256);
}

contract Quote is IQuote {
    address public immutable settlement;
    uint256 public lastPrice;

    constructor(address localSettlement) {
        settlement = localSettlement;
    }

    function price(uint256 quantity) external returns (uint256) {
        lastPrice = 5 * quantity;
        return lastPrice;
    }

    function buy(IQuote proxy, uint256 quantity, uint256 ceiling) external {
        require(msg.sender == settlement, "settlement only");
        uint256 quoted = proxy.price(quantity);
        require(quoted <= ceiling, "above ceiling");
        lastPrice = quoted;
    }
}
