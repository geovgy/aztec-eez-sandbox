// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

contract SwapAsset is ERC20 {
    constructor(string memory name, string memory symbol, uint256 supply) ERC20(name, symbol) {
        _mint(msg.sender, supply);
    }

    function decimals() public pure override returns (uint8) {
        return 0;
    }
}

/// One-direction, fee-free constant-product pool for the two fixed-supply demo assets.
contract SwapPool {
    using SafeERC20 for IERC20;
    IERC20 public immutable tokenA;
    IERC20 public immutable tokenB;

    constructor(IERC20 a, IERC20 b) {
        tokenA = a;
        tokenB = b;
    }

    function quote(uint128 amountIn) public view returns (uint256) {
        require(amountIn > 0, "zero input");
        uint256 reserveA = tokenA.balanceOf(address(this));
        uint256 reserveB = tokenB.balanceOf(address(this));
        return reserveB * amountIn / (reserveA + amountIn);
    }

    function swap(uint128 amountIn, uint128 minimumOut) external returns (uint256 amountOut) {
        amountOut = quote(amountIn);
        require(amountOut > 0 && amountOut >= minimumOut, "minimum output");
        tokenA.safeTransferFrom(msg.sender, address(this), amountIn);
        tokenB.safeTransfer(msg.sender, amountOut);
    }
}

/// Holds one underlying ERC-20 unit for each outstanding Aztec token unit.
contract SwapVault {
    using SafeERC20 for IERC20;
    IERC20 public immutable tokenA;
    IERC20 public immutable tokenB;
    SwapPool public immutable pool;
    address private immutable deployer = msg.sender;
    address public proxy;
    event ProxyBound(address indexed proxy);

    constructor() {
        tokenA = new SwapAsset("Asset A", "A", 1200);
        tokenB = new SwapAsset("Asset B", "B", 2000);
        pool = new SwapPool(tokenA, tokenB);
        tokenA.safeTransfer(address(pool), 1000);
        tokenB.safeTransfer(address(pool), 2000);
        // Give the independent trader 100 A and retain the other 100 A as backing.
        tokenA.safeTransfer(msg.sender, 100);
        tokenA.forceApprove(address(pool), type(uint256).max);
    }

    function bindProxy(address registeredProxy) external {
        require(msg.sender == deployer && proxy == address(0) && registeredProxy != address(0), "invalid proxy binding");
        proxy = registeredProxy;
        emit ProxyBound(registeredProxy);
    }

    function swap(uint128 amountIn, uint128 minimumOut) external returns (uint256) {
        require(msg.sender == proxy, "EEZ proxy only");
        return pool.swap(amountIn, minimumOut);
    }
}
