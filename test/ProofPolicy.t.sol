// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {Base} from "eez/test/Base.t.sol";
import {MockProofSystem} from "eez/test/mocks/MockProofSystem.sol";
import {ECDSAProofSystem} from "eez/src/proofSystems/ECDSAProofSystem.sol";
import {ExecutionEntry, RollupUpdate, RollupIdWithProofSystems, ProofSystemBatchPerVerificationEntries as Batch}
    from "eez/src/interfaces/IEEZ.sol";
import {LocalComposer, IAztecRollup, ICounter} from "../contracts/LocalComposer.sol";
import {LocalBundlePoster} from "../contracts/LocalBundlePoster.sol";
import {LocalRoutes} from "../contracts/LocalBatchBuilder.sol";
import {JointSettlement, ICheckpoint} from "../contracts/JointSettlement.sol";

contract NativeTip {
    uint256 public getProvenCheckpointNumber;
    uint256 public constant getPendingCheckpointNumber = 1;
    mapping(uint256 => bytes32) public archiveAt;

    constructor(bytes32 parent, bytes32 archive) {
        archiveAt[0] = parent;
        archiveAt[1] = archive;
    }

    function prove() external { getProvenCheckpointNumber = 1; }
}

contract ProofPolicyTest is Base {
    bytes32 constant PARENT = bytes32(uint256(12));
    bytes32 constant ARCHIVE = bytes32(uint256(13));
    bytes32 constant APP = bytes32(uint256(14));
    uint256 constant SIGNER = 0x1522;
    NativeTip tip;
    LocalComposer composer;

    function setUp() public {
        setUpBase();
        address[] memory systems = new address[](1);
        systems[0] = address(new ECDSAProofSystem(address(this), vm.addr(SIGNER)));
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = DEFAULT_VK;
        uint64 id = uint64(_makeRollupCustom(PARENT, systems, keys, 1, defaultOwner).id);
        tip = new NativeTip(PARENT, ARCHIVE);
        composer = LocalComposer(deployCode("LocalComposer.sol:LocalComposer", abi.encode(
            rollups, systems[0], address(tip), id, DEFAULT_VK, APP, address(this), new address[](0))));
    }

    function signature(bytes32 digest) private pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER, digest);
        return abi.encodePacked(r, s, v);
    }

    function operation() private pure returns (LocalRoutes.Operation memory op) {
        op.id = bytes32(uint256(51));
        op.aztecTx = bytes32(uint256(52));
        op.checkpoint = 1;
        op.previousEEZRoot = PARENT;
        op.parentArchive = PARENT;
        op.archive = ARCHIVE;
        op.result = 8;
    }

    function testSyncRequiresProvenCheckpoint() public {
        bytes memory proof = signature(composer.nativeProofDigest(1, PARENT, ARCHIVE));
        vm.expectRevert(LocalComposer.InvalidCheckpoint.selector);
        composer.syncNative(1, PARENT, ARCHIVE, proof);
        assertEq(_getRollupState(composer.rid()), PARENT);
        tip.prove();
        composer.syncNative(1, PARENT, ARCHIVE, proof);
        assertEq(_getRollupState(composer.rid()), ARCHIVE);
    }

    function testDirectSettlementRequiresProvenCheckpoint() public {
        LocalRoutes.Operation memory op = operation();
        bytes memory proof = signature(composer.proofDigest(op));
        vm.expectRevert(LocalComposer.InvalidCheckpoint.selector);
        composer.settle(op, proof, "");
        assertFalse(composer.completed(op.id));
        assertEq(composer.counter().value(), 7);
        tip.prove();
        composer.settle(op, proof, "");
        assertEq(composer.counter().value(), 8);
        assertEq(_getRollupState(composer.rid()), ARCHIVE);
    }

    function testBundleRequiresProvenCheckpoint() public {
        LocalBundlePoster poster = new LocalBundlePoster(composer);
        composer.setBundlePoster(address(poster));
        LocalRoutes.Operation memory op = operation();
        LocalRoutes.TreeCall[] memory calls = new LocalRoutes.TreeCall[](1);
        calls[0].noirApp = APP;
        calls[0].evmApp = address(composer.counter());
        calls[0].data = abi.encodeCall(ICounter.increment, ());
        calls[0].result = abi.encode(op.result);
        calls[0].success = true;
        bytes memory proof = signature(poster.composedBundleDigest(op, APP, APP, "", calls));
        vm.expectRevert(LocalComposer.InvalidCheckpoint.selector);
        poster.postComposedBundle(op, APP, APP, "", calls, proof);
        assertFalse(composer.completed(op.id));
        assertEq(composer.counter().value(), 7);
        tip.prove();
        poster.postComposedBundle(op, APP, APP, "", calls, proof);
        assertEq(composer.counter().value(), 8);
        assertEq(_getRollupState(composer.rid()), ARCHIVE);
    }

    function testJointRequiresConfiguredSubsetsEvenAtThresholdOne() public {
        address[] memory systems = new address[](2);
        address extra = address(new MockProofSystem());
        systems[0] = address(ps) < extra ? address(ps) : extra;
        systems[1] = address(ps) < extra ? extra : address(ps);
        bytes32[] memory keys = new bytes32[](2);
        keys[0] = DEFAULT_VK;
        keys[1] = bytes32(uint256(777));
        uint64[] memory ids = new uint64[](2);
        ICheckpoint[] memory natives = new ICheckpoint[](2);
        JointSettlement.Anchor[] memory anchors = new JointSettlement.Anchor[](2);
        Batch memory b;
        b.entries = new ExecutionEntry[](1);
        b.proofSystems = systems;
        b.proofs = new bytes[](2);
        b.rollupIdsWithProofSystems = new RollupIdWithProofSystems[](2);
        RollupUpdate[] memory updates = new RollupUpdate[](2);
        for (uint64 i; i < 2; i++) {
            ids[i] = uint64(_makeRollupCustom(PARENT, systems, keys, 1, defaultOwner).id);
            NativeTip t = new NativeTip(PARENT, ARCHIVE);
            t.prove();
            natives[i] = ICheckpoint(address(t));
            anchors[i] = JointSettlement.Anchor(ids[i], 1, bytes32(uint256(53 + i)), PARENT, ARCHIVE);
            updates[i] = RollupUpdate(ids[i], 0, PARENT, ARCHIVE);
            b.rollupIdsWithProofSystems[i] = RollupIdWithProofSystems(ids[i], new uint64[](1));
        }
        b.entries[0] = _shellEntry(ids[0], updates);
        b.entries[0].rollingHash = _hEntryBegin(updates, 0);
        b.immediateEntryCount = 1;
        b.bindMsgSenderInPublicInput = true;
        bytes32[] memory domains = new bytes32[](2);
        JointSettlement joint = new JointSettlement(rollups, address(this), ids, natives, systems, domains);
        bytes32 id = keccak256("joint");
        bytes32 commitment = keccak256("plan");
        b.callData = abi.encode(block.chainid, address(rollups), address(joint), id, anchors, commitment);
        joint.prepare(id, anchors[0]);
        joint.prepare(id, anchors[1]);
        b.rollupIdsWithProofSystems[1].proofSystemIndexes[0] = 1;
        vm.expectRevert(bytes("incomplete joint proofs"));
        joint.settle(id, anchors, commitment, b);
        b.rollupIdsWithProofSystems[1].proofSystemIndexes = new uint64[](2);
        b.rollupIdsWithProofSystems[1].proofSystemIndexes[1] = 1;
        b.rollupIdsWithProofSystems[0].proofSystemIndexes[0] = 1;
        vm.expectRevert(bytes("wrong joint proof system"));
        joint.settle(id, anchors, commitment, b);
        assertEq(joint.completed(id), 0);
        for (uint256 i; i < 2; i++) assertEq(_getRollupState(ids[i]), PARENT);
        b.rollupIdsWithProofSystems[0].proofSystemIndexes[0] = 0;
        joint.settle(id, anchors, commitment, b);
        assertEq(joint.completed(id), commitment);
        for (uint256 i; i < 2; i++) assertEq(_getRollupState(ids[i]), ARCHIVE);
    }
}
