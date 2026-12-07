// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {Multicall} from "@openzeppelin/contracts/utils/Multicall.sol";

interface IPriceBook {
    function price(uint256 quantity) external returns (uint256);
    function lastPrice() external view returns (uint256);
}

/// Independently deployed application for the local custom-contract example.
contract PriceBook is IPriceBook, Multicall {
    address public immutable composer;
    address private immutable deployer = msg.sender;
    IPriceBook public remoteBook;

    constructor(address localComposer) {
        composer = localComposer;
    }

    uint256 public lastPrice;
    address public lastCaller;

    // The Noir book and its proxy are created after this book has an address.
    function bindProxy(IPriceBook proxy) external {
        require(msg.sender == deployer && address(remoteBook) == address(0) && address(proxy).code.length != 0, "invalid proxy binding");
        remoteBook = proxy;
    }

    function price(uint256 quantity) external returns (uint256) {
        lastPrice = quantity * 5;
        lastCaller = msg.sender;
        return lastPrice;
    }

    function lastRemotePrice() public view returns (uint256) {
        return remoteBook.lastPrice();
    }

    function readRemote() external {
        require(msg.sender == composer, "composer only");
        lastPrice = lastRemotePrice();
    }

    function readBuyRead(uint256 quantity, uint256 expectedBefore) external {
        require(msg.sender == composer, "composer only");
        require(remoteBook.lastPrice() == expectedBefore, "wrong initial read");
        uint256 total = remoteBook.price(quantity);
        require(remoteBook.lastPrice() == total, "wrong read after write");
        lastPrice = total;
    }

    function buyFromLastPrice() external {
        require(msg.sender == composer, "composer only");
        uint256 quantity = remoteBook.lastPrice() + 1;
        lastPrice = remoteBook.price(quantity);
    }

    function buy(uint256 quantity, uint256 ceiling) external {
        require(msg.sender == composer, "composer only");
        uint256 total = remoteBook.price(quantity);
        require(total <= ceiling, "above ceiling");
        lastPrice = total;
    }
}
