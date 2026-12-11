use aztec::macros::aztec;

#[aztec]
pub contract TreeCounter {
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
        ethereum: PublicImmutable<Field, Context>,
        proxy: PublicImmutable<AztecAddress, Context>,
        owner: PublicImmutable<AztecAddress, Context>,
        ticks: PublicMutable<u128, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(router: AztecAddress, ethereum: Field, proxy: AztecAddress, owner: AztecAddress) {
        self.storage.router.initialize(router);
        self.storage.ethereum.initialize(ethereum);
        self.storage.proxy.initialize(proxy);
        self.storage.owner.initialize(owner);
    }

    #[external("public")]
    fn start(hops: u32, fail: bool) -> u128 {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let result = self.internal.step(hops);
        assert(!fail, "late Aztec failure");
        result
    }

    #[external("public")]
    fn read_tree(hops: u32) -> u128 {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        self.internal.peek(hops)
    }

    #[external("public")]
    fn static_rate_changes() {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let initial = self.storage.ticks.read();
        self.storage.ticks.write(1);
        assert(self.internal.quote_aztec_rate() == 1, "wrong first quote");
        self.storage.ticks.write(2);
        assert(self.internal.quote_aztec_rate() == 2, "wrong second quote");
        self.storage.ticks.write(1);
        assert(self.internal.quote_aztec_rate() == 1, "wrong reset quote");
        self.storage.ticks.write(initial);
    }

    #[internal("public")]
    fn quote_aztec_rate() -> u128 {
        let response = self.call(EthereumProxy::at(self.storage.proxy.read()).static_call_ethereum(0xce29950c, [0; 17]));
        assert((response[0] == 32) & (response[1] == 0), "invalid quote result");
        response[2] as u128
    }

    #[external("public")]
    fn start_catch(hops: u32) {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let mut args = [0; 17];
        args[0] = 32;
        args[2] = hops as Field;
        let (success, data) = self.call(EthereumProxy::at(self.storage.proxy.read()).try_call_ethereum(0x1e07a034, args));
        assert(!success & (data == self.internal.rejection()), "wrong Ethereum revert data");
        let _ = self.internal.step(2);
    }

    #[external("public")]
    fn start_catch_rethrow() {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let method = comptime { FunctionSelector::from_signature("call_ethereum(u32,[Field;17])") };
        let mut args = [0; 17];
        args[0] = 32;
        args[2] = 2;
        avm::call(4294967295, 4294967295, self.storage.proxy.read(), [method.to_field(), 0x1e07a034].concat(args));
        let success = avm::success_copy();
        let data = avm::returndata_copy(0, avm::returndata_size());
        let expected = [0x45455a08].concat(self.internal.rejection());
        assert(!success & (data.len() == 18), "expected ordinary proxy revert");
        for i in 0..18 { assert(data[i] == expected[i], "wrong Ethereum revert data"); }
        let _ = self.internal.ethereum_step(0, 18446744073709551613);
    }

    #[external("public")]
    fn start_catch_static_frame() {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let method = comptime { FunctionSelector::from_signature("rollback_static_read()") };
        avm::call(4294967295, 4294967295, self.address, [method.to_field()]);
        let success = avm::success_copy();
        let data = avm::returndata_copy(0, avm::returndata_size());
        assert(!success & (data.len() == 1), "expected enclosing read revert");
        assert(data[0] == 789, "wrong enclosing read error");
        let _ = self.internal.ethereum_step(0, 18446744073709551613);
    }

    #[external("public")]
    fn rollback_static_read() {
        assert(self.msg_sender() == self.address, "only fixture");
        let mut args = [0; 17];
        args[0] = 32;
        let value = self.call(EthereumProxy::at(self.storage.proxy.read()).static_call_ethereum(0xb3738a72, args));
        assert(value[0] == 32, "missing Ethereum static response");
        avm::revert([789]);
    }

    #[external("public")]
    fn start_nested_catch(hops: u32) {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let mut args = [0; 17];
        args[0] = 64;
        args[2] = hops as Field;
        args[4] = 1;
        let _ = self.call(EthereumProxy::at(self.storage.proxy.read()).call_ethereum(0x5abb61ba, args));
    }

    #[external("public")]
    fn start_catch_static() {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let (success, data) = self.call(EthereumProxy::at(self.storage.proxy.read()).try_static_call_ethereum(0x89294374, [0; 17]));
        assert(!success & (data == self.internal.rejection()), "wrong Ethereum static revert data");
    }

    #[external("public")]
    fn start_force_rollback(keep_going: bool) {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let method = comptime { FunctionSelector::from_signature("rollback_work()") };
        let gas = 4294967295;
        avm::call(gas, gas, self.address, [method.to_field()]);
        let success = avm::success_copy();
        let data = avm::returndata_copy(0, avm::returndata_size());
        assert(!success & (data.len() == 1), "expected enclosing Aztec revert");
        assert(data[0] == 456, "wrong enclosing Aztec error");
        if keep_going {
            let _ = self.internal.ethereum_step(0, 18446744073709551613);
            self.storage.ticks.write(self.storage.ticks.read() + 1);
        }
    }

    #[external("public")]
    fn rollback_work() {
        assert(self.msg_sender() == self.address, "only fixture");
        self.storage.ticks.write(self.storage.ticks.read() + 1);
        let _ = self.internal.ethereum_step(1, 18446744073709551615);
        let _ = self.internal.ethereum_step(0, 18446744073709551614);
        avm::revert([456]);
    }

    #[external("public")]
    fn start_identical_retry() {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let method = comptime { FunctionSelector::from_signature("rollback_identical_work()") };
        avm::call(4294967295, 4294967295, self.address, [method.to_field()]);
        let success = avm::success_copy();
        let data = avm::returndata_copy(0, avm::returndata_size());
        assert(!success & (data.len() == 1), "expected enclosing Aztec revert");
        let result = self.internal.ethereum_step(1, 18446744073709551615);
        assert(data[0] == result as Field, "retry changed response");
        let _ = self.internal.ethereum_step(0, 18446744073709551613);
    }

    #[external("public")]
    fn rollback_identical_work() {
        assert(self.msg_sender() == self.address, "only fixture");
        let result = self.internal.ethereum_step(1, 18446744073709551615);
        avm::revert([result as Field]);
    }

    #[internal("public")]
    fn ethereum_step(hops: u32, deadline: Field) -> u128 {
        let mut args = [0; 17];
        args[0] = 64;
        args[2] = hops as Field;
        args[4] = deadline;
        let response = self.call(EthereumProxy::at(self.storage.proxy.read()).call_ethereum(0xcd84b722, args));
        assert((response[0] == 32) & (response[1] == 0), "invalid step result");
        response[2] as u128
    }

    #[external("public")]
    fn eez_receive(sender: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        assert((self.msg_sender() == self.storage.router.read()) & (sender == self.storage.ethereum.read()),
            "unexpected EEZ caller");
        let hops = args[2] as u32;
        let value = if selector == 0x1e07a034 {
            let _ = self.internal.step(hops);
            avm::revert([0x45455a08].concat(self.internal.rejection()));
            0
        } else if selector == 0x89294374 {
            avm::revert([111, 222]);
            0
        } else if selector == 0xcd84b722 {
            self.internal.step(hops)
        } else if selector == 0x999b93af {
            let result = self.call(EthereumProxy::at(self.storage.proxy.read()).static_call_ethereum(0x2bedec3f, [0; 17]));
            assert(result[0] == 32, "missing Ethereum rate");
            result[2] as u128
        } else {
            assert(selector == 0xb3738a72, "unknown selector");
            self.internal.peek(hops)
        };
        let mut result = [0; 17];
        result[0] = 32;
        result[2] = value as Field;
        result
    }

    #[internal("public")]
    fn rejection() -> [Field; 17] {
        let mut data = [0; 17];
        data[0] = 36;
        data[1] = 196758510955761011205827070796190711808;
        data[3] = 9745063989254513524005905891328;
        data
    }

    #[internal("public")]
    fn step(hops: u32) -> u128 {
        self.storage.ticks.write(self.storage.ticks.read() + 1);
        let mut remote = 0;
        if hops > 0 {
            remote = self.internal.ethereum_step(hops - 1, 18446744073709551615);
        }
        self.storage.ticks.read() + remote
    }

    #[internal("public")]
    fn peek(hops: u32) -> u128 {
        let mut remote = 0;
        if hops > 0 {
            let mut args = [0; 17];
            args[0] = 32;
            args[2] = (hops - 1) as Field;
            let response = self.call(EthereumProxy::at(self.storage.proxy.read()).static_call_ethereum(0xb3738a72, args));
            assert((response[0] == 32) & (response[1] == 0), "invalid read result");
            remote = response[2] as u128;
        }
        self.storage.ticks.read() + remote
    }

    #[external("public")]
    #[view]
    fn ticks() -> u128 { self.storage.ticks.read() }
}
