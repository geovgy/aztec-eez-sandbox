// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

interface IRemoteCounter {
    function bump(uint256 amount) external returns (uint256);
}

// An ordinary local CALL between the relay and the EEZ proxy. Its sender
// must be recorded as the origin of the second crossing.
contract JointHelper {
    address private immutable relay = msg.sender;
    IRemoteCounter private immutable target;
    uint256 public calls;

    constructor(IRemoteCounter peer) {
        target = peer;
    }

    function forward(uint256 amount, bool undo) external returns (uint256) {
        require(msg.sender == relay);
        ++calls;
        uint256 result = target.bump(amount);
        require(!undo, "rollback after callback");
        return result;
    }
}

contract JointRelay {
    address public immutable source;
    IRemoteCounter public immutable target;
    address private immutable owner = msg.sender;
    uint256 public calls;
    uint256 public bias;
    uint256 public total;
    JointHelper public immutable helper;
    enum Path { Direct, ViaHelper, RevertHelper, OriginQuote }
    Path public path;

    constructor(address caller, IRemoteCounter peer) {
        source = caller;
        target = peer;
        helper = new JointHelper(peer);
    }

    function setPath(Path next) external {
        require(msg.sender == owner);
        path = next;
    }

    function setBias(uint256 adjustment) external {
        require(msg.sender == owner);
        bias = adjustment;
    }

    function bumpAndRevert(uint256 amount) external returns (uint256) {
        require(msg.sender == source);
        ++calls;
        target.bump(amount);
        assembly ("memory-safe") {
            mstore(0, amount)
            revert(0, 32)
        }
    }

    function observeAndBump(uint256 expected, uint256 amount) external returns (uint256) {
        require(msg.sender == source && total == expected, "Ethereum rollback mismatch");
        ++calls;
        total += amount;
        uint256 remote = target.bump(amount);
        require(remote == total, "peer rollback mismatch");
        return remote;
    }

    function bump(uint256 amount) external returns (uint256) {
        require(msg.sender == source);
        ++calls;
        total += amount;
        if (path == Path.ViaHelper) return helper.forward(amount, false) + bias;
        if (path == Path.RevertHelper) {
            try helper.forward(amount, true) returns (uint256) { revert("expected helper rollback"); }
            catch { return 0; }
        }
        // Sample the origin as data only. Authorization uses the proxy above.
        if (path == Path.OriginQuote) return target.bump(amount) + uint64(uint160(tx.origin));
        return target.bump(amount) + bias;
    }
}
