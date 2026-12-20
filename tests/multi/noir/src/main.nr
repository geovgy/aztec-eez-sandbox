use aztec::macros::aztec;

#[aztec]
pub contract JointCounter {
    use aztec::{
        macros::{functions::{external, initializer, internal, view}, storage::storage},
        oracle::avm,
        protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::ToField},
        state_vars::{PublicImmutable, PublicMutable},
    };
    use ethereum_proxy::EthereumProxy;

    #[storage]
    struct Storage<Context> {
        router: PublicImmutable<AztecAddress, Context>,
        owner: PublicImmutable<AztecAddress, Context>,
        peer: PublicMutable<Field, Context>,
        relay: PublicMutable<Field, Context>,
        helper: PublicMutable<Field, Context>,
        downstream: PublicMutable<AztecAddress, Context>,
        total: PublicMutable<u128, Context>,
        received: PublicMutable<u128, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(router: AztecAddress, owner: AztecAddress) {
        self.storage.router.initialize(router);
        self.storage.owner.initialize(owner);
    }

    #[external("public")]
    fn bind(peer: Field, relay: Field, helper: Field) {
        assert(self.msg_sender() == self.storage.owner.read(), "owner only");
        assert((peer != 0) & (relay != 0) & (self.storage.peer.read() == 0), "already bound");
        self.storage.peer.write(peer);
        self.storage.relay.write(relay);
        self.storage.helper.write(helper);
    }

    #[external("public")]
    fn connect(proxy: AztecAddress) {
        assert(self.msg_sender() == self.storage.owner.read(), "owner only");
        assert(!proxy.is_zero() & self.storage.downstream.read().is_zero(), "already linked");
        self.storage.downstream.write(proxy);
    }

    #[external("public")]
    fn forward(proxy: AztecAddress, amount: u128) {
        assert(self.msg_sender() == self.storage.owner.read(), "owner only");
        let value = self.internal.bump(proxy, amount);
        self.storage.received.write(value);
    }

    #[internal("public")]
    fn bump(proxy: AztecAddress, amount: u128) -> u128 {
        let mut args = [0; 17];
        args[0] = 32;
        args[2] = amount as Field;
        let reply = self.call(EthereumProxy::at(proxy).call_ethereum(0xb20eb4c4, args));
        assert((reply[0] == 32) & (reply[1] == 0), "bad result");
        reply[2] as u128
    }

    #[external("public")]
    fn catch_then_commit(proxy: AztecAddress, amount: u128) {
        assert(self.msg_sender() == self.storage.owner.read(), "owner only");
        let mut args = [0; 17];
        args[0] = 32;
        args[2] = amount as Field;
        for _ in 0..2 {
            let (success, reason) = self.call(EthereumProxy::at(proxy).try_call_ethereum(0x956adffc, args));
            assert(!success & (reason == args), "expected exact revert bytes");
        }
        let value = self.internal.bump(proxy, amount);
        self.storage.received.write(value);
    }

    // Pinned EEZ nestedRollbackGroupsRestoreStateBeforeContinuationL2.
    // Each Ethereum delivery also updates the second Aztec rollup.
    #[internal("public")]
    fn observe_and_bump(proxy: AztecAddress, amount: Field) -> u128 {
        let mut args = [0; 17];
        args[0] = 64;
        args[2] = 1;
        args[4] = amount;
        let reply = self.call(EthereumProxy::at(proxy).call_ethereum(0x63fba743, args));
        assert((reply[0] == 32) & (reply[1] == 0), "bad observation");
        reply[2] as u128
    }

    #[internal("public")]
    fn run_group(proxy: AztecAddress, inner: bool) {
        let method = comptime { FunctionSelector::from_signature("rollback_group((Field),bool)") };
        avm::call(4294967295, 4294967295, self.address, [method.to_field(), proxy.to_field(), inner as Field]);
        let success = avm::success_copy();
        let data = avm::returndata_copy(0, avm::returndata_size());
        assert(!success & (data.len() == 1), "expected enclosing rollback");
        assert(data[0] == 0xa3745cf6, "expected GroupUndone()");
    }

    #[external("public")]
    fn rollback_group(proxy: AztecAddress, inner: bool) {
        assert(self.msg_sender() == self.address, "self only");
        if inner {
            assert(self.internal.bump(proxy, 2) == 3, "inner first");
            assert(self.internal.bump(proxy, 4) == 7, "inner second");
            self.storage.received.write(7);
        } else {
            assert(self.internal.bump(proxy, 1) == 1, "outer first");
            self.storage.received.write(1);
            self.internal.run_group(proxy, true);
            assert(self.storage.received.read() == 1, "inner source rollback");
            assert(self.internal.observe_and_bump(proxy, 8) == 9, "inner remote rollback");
        }
        avm::revert([0xa3745cf6]);
    }

    #[external("public")]
    fn nested_rollback(proxy: AztecAddress) {
        assert(self.msg_sender() == self.storage.owner.read(), "owner only");
        self.internal.run_group(proxy, false);
        assert(self.storage.received.read() == 0, "outer source rollback");
        assert(self.internal.bump(proxy, 1) == 1, "outer remote rollback");
        let result = self.internal.observe_and_bump(proxy, 16);
        assert(result == 17, "committed result");
        self.storage.received.write(result);
    }

    #[external("public")]
    fn retry_pair(proxy: AztecAddress, amount: u128) {
        assert(self.msg_sender() == self.storage.owner.read(), "owner only");
        let method = comptime { FunctionSelector::from_signature("rollback_pair((Field),u128)") };
        avm::call(4294967295, 4294967295, self.address, [method.to_field(), proxy.to_field(), amount as Field]);
        let success = avm::success_copy();
        let data = avm::returndata_copy(0, avm::returndata_size());
        assert(!success & (data.len() == 3), "expected caught pair");
        assert(data[0] == 789, "wrong rollback error");
        let first = self.internal.bump(proxy, amount);
        let second = self.internal.bump(proxy, amount + 1);
        assert((first as Field == data[1]) & (second as Field == data[2]), "retry changed");
        self.storage.received.write(second);
    }

    #[external("public")]
    fn rollback_pair(proxy: AztecAddress, amount: u128) {
        assert(self.msg_sender() == self.address, "self only");
        let first = self.internal.bump(proxy, amount);
        let second = self.internal.bump(proxy, amount + 1);
        assert(second == first + amount + 1, "first write was not visible");
        avm::revert([789, first as Field, second as Field]);
    }

    #[external("public")]
    fn eez_receive(sender: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        assert(self.msg_sender() == self.storage.router.read(), "inbound only");
        assert((sender != 0) & ((sender == self.storage.peer.read()) | (sender == self.storage.relay.read()) | (sender == self.storage.helper.read())), "wrong source");
        if selector == 0x51b4d7d4 { avm::revert([7, 9]); } // failWithFields()
        let mut result = [0; 17];
        result[0] = 32;
        if selector == 0x59e02dd7 { // peek()
            assert(args[0] == 0, "expected no arguments");
            result[2] = self.storage.total.read() as Field;
        } else {
            let undo = selector == 0x956adffc; // bumpAndRevert(uint256)
            assert(((selector == 0xb20eb4c4) | undo) & (args[0] == 32) & (args[1] == 0), "expected bump");
            let next = self.storage.total.read() + args[2] as u128;
            self.storage.total.write(next);
            result[2] = next as Field;
            let proxy = self.storage.downstream.read();
            if !proxy.is_zero() {
                let reply = self.call(EthereumProxy::at(proxy).call_ethereum(0xb20eb4c4, args));
                assert((reply[0] == 32) & (reply[1] == 0), "bad downstream result");
                result[2] = result[2] + reply[2];
            }
            if undo { avm::revert([0x45455a08].concat(args)); }
        }
        result
    }

    #[external("public")]
    #[view]
    fn total() -> u128 { self.storage.total.read() }

    #[external("public")]
    #[view]
    fn received() -> u128 { self.storage.received.read() }
}
