// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

interface IJointCounter {
    function bump(uint256 amount) external returns (uint256);
    function peek() external view returns (uint256);
    function bumpAndRevert(uint256 amount) external returns (uint256);
    function failWithFields() external view returns (uint256);
}

/// The funded wallet calls this application in its own Ethereum transaction.
/// Zero is a read, so a single request can sample multiple intermediate roots.
contract JointOrigin {
    enum Mode { Normal, Reject, SkipLast }
    Mode public mode;
    uint256 public calls;
    address private immutable owner = msg.sender;

    event Applied(address indexed sender, address origin, uint256[] values);

    error AztecRevert(uint256[] data);
    event Caught(bytes reason, bytes fields);

    function catchFailures(IJointCounter a, IJointCounter b, uint256 amount, bool keep) external {
        ++calls;
        bytes memory reason;
        for (uint256 i; i < 2; ++i) {
            try a.bumpAndRevert(amount) { revert("missing rejection"); }
            catch (bytes memory data) {
                require(keccak256(data) == keccak256(abi.encode(amount)), "wrong revert data");
                reason = data;
            }
        }
        try b.failWithFields() { revert("missing AVM fields"); }
        catch (bytes memory data) {
            uint256[] memory fields = new uint256[](2);
            fields[0] = 7;
            fields[1] = 9;
            require(keccak256(data) == keccak256(abi.encodeWithSelector(AztecRevert.selector, fields)), "wrong fields");
            emit Caught(reason, data);
        }
        if (keep) b.bump(amount);
    }

    function rollbackPair(IJointCounter a, IJointCounter b, uint256 amount) external {
        require(msg.sender == address(this));
        uint256 first = a.bump(amount);
        uint256 second = b.bump(amount);
        assembly ("memory-safe") {
            mstore(0, first)
            mstore(32, second)
            revert(0, 64)
        }
    }

    function retryPair(IJointCounter a, IJointCounter b, uint256 amount, bool keep) external {
        ++calls;
        try this.rollbackPair(a, b, amount) { revert("expected rollback"); }
        catch (bytes memory data) {
            (uint256 first, uint256 second) = abi.decode(data, (uint256, uint256));
            if (keep) {
                require(a.bump(amount) == first, "first retry changed");
                require(b.bump(amount) == second, "second retry changed");
                // The next lookup must use the reused physical queue position.
                require(b.bump(amount + 1) == second + amount + 1, "lost retry cursor");
                require(b.peek() == second + amount + 1, "stale after retry");
            }
        }
    }

    // For a direct A -> B call, B can call back here before it reverts.
    // The L1 projection must roll back our write with B's invisible frame.
    function bump(uint256 amount) external returns (uint256) {
        return ++calls + amount;
    }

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
