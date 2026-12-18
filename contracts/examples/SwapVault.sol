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

interface IBackedToken {
    function credit(address asset, bytes32 recipient, uint128 amount) external returns (uint256 supply);
    function supply(address asset) external view returns (uint256);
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
    // Unsolicited ERC-20 transfers do not mint claims. A voluntary Aztec
    // burn may also leave excess collateral, reconciled at the next bridge call.
    mapping(IERC20 => uint256) private accounted;

    constructor() {
        tokenA = new SwapAsset("Asset A", "A", 1200);
        tokenB = new SwapAsset("Asset B", "B", 2000);
        pool = new SwapPool(tokenA, tokenB);
        tokenA.safeTransfer(address(pool), 1000);
        tokenB.safeTransfer(address(pool), 2000);
        // Give the independent trader 100 A and retain the other 100 A as backing.
        tokenA.safeTransfer(msg.sender, 100);
        accounted[tokenA] = 100;
        tokenA.forceApprove(address(pool), type(uint256).max);
    }

    function bindProxy(address registeredProxy) external {
        require(msg.sender == deployer && proxy == address(0) && registeredProxy != address(0), "invalid proxy binding");
        proxy = registeredProxy;
        emit ProxyBound(registeredProxy);
    }

    error UndoDeposit(uint256 supply);
    event Deposited(address indexed asset, address indexed sender, bytes32 indexed recipient, uint128 amount);
    event Released(address indexed asset, address indexed recipient, uint128 amount);

    function backing(IERC20 asset) public view returns (uint256) {
        require(asset == tokenA || asset == tokenB, "unsupported asset");
        uint256 reserve = accounted[asset];
        require(asset.balanceOf(address(this)) >= reserve, "insufficient vault balance");
        return reserve;
    }

    function deposit(IERC20 asset, bytes32 recipient, uint128 amount) external returns (uint256) {
        return _deposit(msg.sender, asset, recipient, amount);
    }

    // The caught frame includes the transferFrom, the remote mint and its
    // callback. Only the retry can spend the allowance or change either supply.
    function retryDeposit(IERC20 asset, bytes32 recipient, uint128 amount) external returns (uint256 supply) {
        try this.provisionalDeposit(msg.sender, asset, recipient, amount) {
            revert("missing rollback");
        } catch (bytes memory reason) {
            supply = _deposit(msg.sender, asset, recipient, amount);
            require(keccak256(reason) == keccak256(abi.encodeWithSelector(UndoDeposit.selector, supply)),
                "provisional deposit failed or changed");
        }
    }

    function provisionalDeposit(address payer, IERC20 asset, bytes32 recipient, uint128 amount) external {
        require(msg.sender == address(this), "self only");
        revert UndoDeposit(_deposit(payer, asset, recipient, amount));
    }

    function _deposit(address payer, IERC20 asset, bytes32 recipient, uint128 amount) private returns (uint256 supply) {
        require(amount != 0 && recipient != 0, "empty deposit");
        uint256 expected = backing(asset) + amount;
        uint256 beforeBalance = asset.balanceOf(address(this));
        asset.safeTransferFrom(payer, address(this), amount);
        require(asset.balanceOf(address(this)) == beforeBalance + amount, "inexact deposit");
        accounted[asset] = expected;
        supply = IBackedToken(proxy).credit(address(asset), recipient, amount);
        require(supply >= amount && supply <= expected, "unbacked credit");
        accounted[asset] = supply;
        emit Deposited(address(asset), payer, recipient, amount);
    }

    function release(IERC20 asset, address recipient, uint128 amount) external returns (uint256 remaining) {
        require(msg.sender == proxy, "EEZ proxy only");
        require(amount != 0 && recipient != address(0) && recipient != address(this), "invalid withdrawal");
        remaining = IBackedToken(proxy).supply(address(asset));
        require(remaining + amount <= backing(asset), "burn mismatch");
        accounted[asset] = remaining;
        asset.safeTransfer(recipient, amount);
        require(backing(asset) == remaining, "inexact withdrawal");
        emit Released(address(asset), recipient, amount);
    }

    function swap(uint128 amountIn, uint128 minimumOut) external returns (uint256) {
        require(msg.sender == proxy, "EEZ proxy only");
        accounted[tokenA] -= amountIn;
        uint256 output = pool.swap(amountIn, minimumOut);
        accounted[tokenB] += output;
        return output;
    }
}
