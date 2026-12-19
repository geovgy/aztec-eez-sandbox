// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

interface ITreeCounter {
    function echo(bytes32[8] calldata input) external view returns (bytes32[8] memory);
    function step(uint32 hops, uint256 deadline) external returns (uint256);
    function peek(uint32 hops) external view returns (uint256);
    function failAfterCallback(uint32 hops) external;
    function readFailure() external view;
    function quote() external view returns (uint256);
    function quoteWithRateFailure() external view returns (uint256);
    function nestedRates() external returns (uint256);
}

contract TreeCounter is ITreeCounter {
    error Rejected(uint256 code);
    address private immutable owner;
    address public peer;
    uint256 public ticks;
    uint256 public rateValue;

    constructor(address caller) { owner = caller; }

    function bind(address proxy) external {
        require(msg.sender == owner && peer == address(0), "invalid binding");
        peer = proxy;
    }

    function echo(bytes32[8] calldata input) external view returns (bytes32[8] memory) {
        return ITreeCounter(peer).echo(input);
    }

    function echoPayload(bytes calldata payload, bool fail) external {
        (bool ok, bytes memory result) = peer.call(abi.encodePacked(fail ? bytes4(0xcf3e507b) : this.echo.selector, payload));
        require(ok != fail && keccak256(result) == keccak256(payload), "wide response changed");
    }

    // Reflect every byte after the selector without adding ABI offsets.
    function echoRaw() external pure {
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            let size := sub(calldatasize(), 4)
            calldatacopy(ptr, 4, size)
            return(ptr, size)
        }
    }

    function longArgument() external {
        (bool ok,) = peer.call(new bytes(501));
        require(ok);
    }

    function longOutput(bool fail) external pure {
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            if fail { revert(ptr, 497) }
            return(ptr, 497)
        }
    }

    function largeOuter() external returns (uint256) {
        uint256 start = gasleft();
        while (start - gasleft() < 11_000_000) {}
        return ITreeCounter(peer).step(0, type(uint64).max);
    }

    function fillSlots(bool write, uint8 chunks) external {
        for (uint256 i; i < 14; ++i) ITreeCounter(peer).peek(0);
        bytes32[8] memory data;
        // step contributes one nonzero chunk for its deadline.
        uint256 echoChunks = write ? chunks - 1 : chunks;
        for (uint256 i; i < echoChunks; ++i) {
            data[i / 2] |= bytes32(uint256(type(uint128).max) << (i % 2 * 128));
        }
        ITreeCounter(peer).echo(data);
        if (write) ITreeCounter(peer).step(0, type(uint64).max);
        else ITreeCounter(peer).peek(0);
    }

    function readMany(uint8 count) external view returns (uint256 result) {
        for (uint256 i; i < count; ++i) result += ITreeCounter(peer).peek(0);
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

    function readChain(uint8 depth) external view returns (uint256) {
        require(depth == 0, "expected direct read");
        return ticks;
    }

    function bump(uint256 amount) external returns (uint256) {
        require(msg.sender == peer, "unexpected Ethereum caller");
        ticks += amount;
        return ticks;
    }

    function failAfterCallback(uint32 hops) external {
        require(msg.sender == peer, "unexpected Ethereum caller");
        ++ticks;
        if (hops > 0) ITreeCounter(peer).step(hops - 1, type(uint64).max);
        revert Rejected(123);
    }

    function catchFailure(uint32 hops, bool keepGoing) external {
        require(msg.sender == owner || msg.sender == peer, "unexpected Ethereum caller");
        expectRejection(hops);
        if (keepGoing) ITreeCounter(peer).step(1, type(uint64).max);
    }

    function repeatFailure() external {
        require(msg.sender == owner, "unexpected Ethereum caller");
        expectRejection(2);
        expectRejection(2);
    }

    function expectRejection(uint32 hops) private {
        try ITreeCounter(peer).failAfterCallback(hops) { revert("expected failure"); }
        catch (bytes memory data) {
            require(keccak256(data) == keccak256(abi.encodeWithSelector(Rejected.selector, 123)), "wrong revert data");
        }
    }

    function readFailure() external pure {
        revert Rejected(123);
    }

    function quote() external view returns (uint256) { return rateValue; }

    function quoteAztecRate() external view returns (uint256) { return ITreeCounter(peer).peek(0); }

    function quoteWithRateFailure() external view returns (uint256) {
        uint256 rate = ITreeCounter(peer).peek(0);
        if (rate == 1) revert Rejected(123);
        return rate;
    }

    function staticRateRetry() external {
        require(msg.sender == owner, "unexpected Ethereum caller");
        rateValue = 1;
        (bool ok, bytes memory data) = peer.staticcall(abi.encodeCall(ITreeCounter.quoteWithRateFailure, ()));
        require(!ok && keccak256(data) == keccak256(abi.encodeWithSelector(Rejected.selector, 123)), "wrong first revert");
        rateValue = 2;
        require(ITreeCounter(peer).quoteWithRateFailure() == 2, "wrong retry quote");
    }

    function staticRateChanges() external {
        require(msg.sender == owner, "unexpected Ethereum caller");
        readChangingRates();
    }

    function startAztecNestedRates() external returns (uint256) {
        require(msg.sender == owner, "unexpected Ethereum caller");
        return ITreeCounter(peer).nestedRates();
    }

    function nestedRates() external returns (uint256) {
        require(msg.sender == peer, "unexpected Ethereum caller");
        return readChangingRates();
    }

    function readChangingRates() private returns (uint256) {
        rateValue = 1;
        uint256 first = ITreeCounter(peer).quote();
        require(first == 1, "wrong first quote");
        rateValue = 2;
        uint256 second = ITreeCounter(peer).quote();
        require(second == 2, "wrong second quote");
        rateValue = 1;
        uint256 third = ITreeCounter(peer).quote();
        require(third == 1, "wrong reset quote");
        return 100 * first + 10 * second + third;
    }

    function catchReadFailure() external view {
        (bool ok, bytes memory data) = peer.staticcall(abi.encodeCall(ITreeCounter.readFailure, ()));
        uint256[] memory expected = new uint256[](2);
        expected[0] = 111;
        expected[1] = 222;
        require(!ok && keccak256(data) == keccak256(abi.encodeWithSignature("AztecRevert(uint256[])", expected)),
            "wrong native Aztec revert data");
    }

    function forceRollback(bool keepGoing) external {
        require(msg.sender == owner, "unexpected Ethereum caller");
        try this.rollbackWork() { revert("expected enclosing revert"); }
        catch (bytes memory data) {
            require(keccak256(data) == keccak256(abi.encodeWithSelector(Rejected.selector, 456)), "wrong enclosing error");
        }
        if (keepGoing) {
            ITreeCounter(peer).step(0, type(uint64).max - 2);
            ++ticks;
        }
    }

    function rollbackWork() external {
        require(msg.sender == address(this), "only fixture");
        ++ticks;
        ITreeCounter(peer).step(1, type(uint64).max);
        ITreeCounter(peer).step(0, type(uint64).max - 1);
        revert Rejected(456);
    }

    function forceIdenticalRetry() external {
        require(msg.sender == owner, "unexpected Ethereum caller");
        try this.rollbackIdenticalWork() { revert("expected enclosing revert"); }
        catch (bytes memory data) {
            uint256 retry = ITreeCounter(peer).step(0, type(uint64).max);
            require(keccak256(data) == keccak256(abi.encodeWithSelector(Rejected.selector, retry)), "retry changed result");
        }
    }

    function rollbackIdenticalWork() external {
        require(msg.sender == address(this), "only fixture");
        revert Rejected(ITreeCounter(peer).step(0, type(uint64).max));
    }

}
