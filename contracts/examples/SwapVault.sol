// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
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

/// A fee-free constant-product pool. Either side can be the input.
/// As with the upstream demo, the assets transfer exact nominal amounts.
contract SwapPool {
    using SafeERC20 for IERC20;
    IERC20 public immutable first;
    IERC20 public immutable second;

    constructor(IERC20 a, IERC20 b) {
        require(a != b && address(a).code.length != 0 && address(b).code.length != 0, "invalid pair");
        first = a;
        second = b;
    }

    function outputFor(IERC20 input) public view returns (IERC20) {
        require(input == first || input == second, "unsupported input");
        return input == first ? second : first;
    }

    function quote(IERC20 input, uint128 amountIn) public view returns (uint256) {
        require(amountIn > 0, "zero input");
        IERC20 output = outputFor(input);
        uint256 reserveIn = input.balanceOf(address(this));
        uint256 reserveOut = output.balanceOf(address(this));
        require(reserveIn > 0 && reserveOut > 0, "unfunded pool");
        return Math.mulDiv(reserveOut, amountIn, reserveIn + amountIn);
    }

    function swap(IERC20 input, uint128 amountIn, uint128 minimumOut) external returns (uint256 amountOut) {
        amountOut = quote(input, amountIn);
        require(amountOut > 0 && amountOut >= minimumOut, "minimum output");
        uint256 beforeBalance = input.balanceOf(address(this));
        input.safeTransferFrom(msg.sender, address(this), amountIn);
        require(input.balanceOf(address(this)) == beforeBalance + amountIn, "inexact input");
        outputFor(input).safeTransfer(msg.sender, amountOut);
    }
}

interface IBackedToken {
    function registerAsset(address asset, bytes32 token) external returns (bytes32);
    function credit(address asset, bytes32 recipient, uint128 amount) external returns (uint256 supply);
    function supply(address asset) external view returns (uint256);
}

/// Holds one underlying ERC-20 unit for each outstanding Aztec token unit.
/// The demo registrar selects standard, exact-transfer assets and pools.
contract SwapVault {
    using SafeERC20 for IERC20;
    address private immutable deployer = msg.sender;
    address public proxy;
    mapping(IERC20 => bytes32) public aztecToken;
    mapping(bytes32 => IERC20) public underlying;
    mapping(IERC20 => mapping(IERC20 => SwapPool)) public pool;
    event ProxyBound(address indexed proxy);
    event AssetRegistered(IERC20 indexed asset, bytes32 indexed token);
    event PoolCreated(IERC20 indexed first, IERC20 indexed second, SwapPool pool);
    event Swapped(IERC20 indexed input, IERC20 indexed output, uint128 amountIn, uint128 amountOut);
    // Unsolicited ERC-20 transfers do not mint claims. A voluntary Aztec
    // burn may also leave excess collateral, reconciled at the next bridge call.
    mapping(IERC20 => uint256) private accounted;

    // Both registries change in one EEZ operation. Neither side can later
    // reassign an existing token or silently redirect its backing.
    function registerAsset(IERC20 asset, bytes32 token) external {
        require(msg.sender == deployer && proxy != address(0), "registrar only");
        require(address(asset).code.length != 0 && token != 0, "invalid asset");
        require(aztecToken[asset] == 0 && address(underlying[token]) == address(0), "asset already registered");
        require(IBackedToken(proxy).registerAsset(address(asset), token) == token, "token mismatch");
        aztecToken[asset] = token;
        underlying[token] = asset;
        emit AssetRegistered(asset, token);
    }

    function createPool(IERC20 a, IERC20 b) external returns (SwapPool pair) {
        require(msg.sender == deployer, "registrar only");
        require(a != b && aztecToken[a] != 0 && aztecToken[b] != 0, "invalid pair");
        require(address(pool[a][b]) == address(0), "existing pair");
        pair = new SwapPool(a, b);
        pool[a][b] = pair;
        pool[b][a] = pair;
        emit PoolCreated(a, b, pair);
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
        require(aztecToken[asset] != 0, "unsupported asset");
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
        _pull(asset, payer, amount);
        return _credit(asset, payer, recipient, amount);
    }

    function _pull(IERC20 asset, address payer, uint128 amount) private {
        require(amount != 0, "empty deposit");
        backing(asset);
        uint256 beforeBalance = asset.balanceOf(address(this));
        asset.safeTransferFrom(payer, address(this), amount);
        require(asset.balanceOf(address(this)) == beforeBalance + amount, "inexact deposit");
    }

    function _credit(IERC20 asset, address payer, bytes32 recipient, uint128 amount) private returns (uint256 supply) {
        require(recipient != 0, "empty recipient");
        uint256 expected = backing(asset) + amount;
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

    // An L1 payer can trade into a different backing asset before crediting
    // the beneficiary. A failed remote credit also undoes the pool exchange.
    function swapAndDeposit(IERC20 input, IERC20 output, uint128 amountIn, uint128 minimumOut, bytes32 recipient)
        external returns (uint128 amountOut)
    {
        _pull(input, msg.sender, amountIn);
        amountOut = _exchange(input, output, amountIn, minimumOut);
        _credit(output, msg.sender, recipient, amountOut);
    }

    function swap(IERC20 input, IERC20 output, uint128 amountIn, uint128 minimumOut) external returns (uint128 amountOut) {
        require(msg.sender == proxy, "EEZ proxy only");
        uint256 available = backing(input);
        uint256 existing = backing(output);
        require(available >= amountIn, "insufficient backing");
        amountOut = _exchange(input, output, amountIn, minimumOut);
        // The Aztec caller has burned its input and will mint the quoted
        // output when we return. Read both live supplies at that boundary.
        uint256 remaining = IBackedToken(proxy).supply(address(input));
        uint256 prior = IBackedToken(proxy).supply(address(output));
        require(remaining + amountIn <= available && prior <= existing, "supply mismatch");
        accounted[input] = remaining;
        accounted[output] = prior + amountOut;
    }

    function _exchange(IERC20 input, IERC20 output, uint128 amountIn, uint128 minimumOut)
        private returns (uint128 amountOut)
    {
        SwapPool pair = pool[input][output];
        require(address(pair) != address(0), "unknown pair");
        uint256 beforeIn = input.balanceOf(address(this));
        uint256 beforeOut = output.balanceOf(address(this));
        input.forceApprove(address(pair), amountIn);
        uint256 received = pair.swap(input, amountIn, minimumOut);
        input.forceApprove(address(pair), 0);
        require(received <= type(uint128).max && input.balanceOf(address(this)) + amountIn == beforeIn &&
            output.balanceOf(address(this)) == beforeOut + received, "inexact exchange");
        amountOut = uint128(received);
        emit Swapped(input, output, amountIn, amountOut);
    }
}
