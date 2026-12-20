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
    fn read_gas_bands() {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let proxy = EthereumProxy::at(self.storage.proxy.read());
        let low = self.call(proxy.static_call_ethereum(0x57de26a4, [0; 17]));
        assert((low[0] == 32) & (low[2] == 1), "low gas band changed");
        let high = self.call(proxy.static_call_ethereum(0x57de26a4, [0; 17]));
        assert((high[0] == 32) & (high[2] == 2), "high gas band changed");
    }

    #[external("public")]
    fn static_rate_changes() {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let _ = self.internal.read_changing_rates();
    }

    #[external("public")]
    fn start_ethereum_nested_rates() -> u128 {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let reply = self.call(EthereumProxy::at(self.storage.proxy.read()).call_ethereum(0x785f659f, [0; 17]));
        assert((reply[0] == 32) & (reply[1] == 0), "invalid Ethereum nested rate result");
        reply[2] as u128
    }

    #[external("public")]
    fn static_rate_retry() {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let initial = self.storage.ticks.read();
        let method = comptime { FunctionSelector::from_signature("static_call_ethereum(u32,[Field;17])") };
        let args: [Field; 17] = [0; 17];
        self.storage.ticks.write(1);
        avm::call(4294967295, 4294967295, self.storage.proxy.read(), [method.to_field(), 0x7b3856af].concat(args));
        let success = avm::success_copy();
        let data = avm::returndata_copy(0, avm::returndata_size());
        let expected = [0x45455a08].concat(self.internal.rejection());
        assert(!success & (data.len() == 18), "expected ordinary static proxy revert");
        for i in 0..18 { assert(data[i] == expected[i], "wrong first revert"); }
        self.storage.ticks.write(2);
        let reply = self.call(EthereumProxy::at(self.storage.proxy.read()).static_call_ethereum(0x7b3856af, args));
        assert((reply[0] == 32) & (reply[1] == 0) & (reply[2] == 2), "wrong retry quote");
        self.storage.ticks.write(initial);
    }

    #[internal("public")]
    fn read_changing_rates() -> u128 {
        let initial = self.storage.ticks.read();
        self.storage.ticks.write(1);
        let first = self.internal.quote_aztec_rate();
        assert(first == 1, "wrong first quote");
        self.storage.ticks.write(2);
        let second = self.internal.quote_aztec_rate();
        assert(second == 2, "wrong second quote");
        self.storage.ticks.write(1);
        let third = self.internal.quote_aztec_rate();
        assert(third == 1, "wrong reset quote");
        self.storage.ticks.write(initial);
        100 * first + 10 * second + third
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
        self.internal.expect_ethereum_rejection();
        let _ = self.internal.ethereum_step(0, 18446744073709551613);
    }

    #[external("public")]
    fn repeat_failure() {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        self.internal.expect_ethereum_rejection();
        self.internal.expect_ethereum_rejection();
    }

    #[internal("public")]
    fn expect_ethereum_rejection() {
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
    fn retry_enclosed_static(earlier_read: bool, enclosed_rate: u128, retry_rate: u128) {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let initial = self.storage.ticks.read();
        self.storage.ticks.write(1);
        if earlier_read {
            assert(self.internal.quote_aztec_rate() == 1, "wrong quote before enclosing frame");
        }
        let method = comptime { FunctionSelector::from_signature("enclosed_static_quote(u128)") };
        avm::call(4294967295, 4294967295, self.address, [method.to_field(), enclosed_rate as Field]);
        let success = avm::success_copy();
        let data = avm::returndata_copy(0, avm::returndata_size());
        assert(!success & (data.len() == 1), "expected enclosing quote revert");
        assert(data[0] == 789, "wrong enclosing quote error");
        assert(self.storage.ticks.read() == 1, "enclosing write survived");
        self.storage.ticks.write(retry_rate);
        assert(self.internal.quote_aztec_rate() == retry_rate, "wrong quote after enclosing revert");
        if retry_rate != 1 {
            self.storage.ticks.write(1);
            assert(self.internal.quote_aztec_rate() == 1, "wrong quote after resetting the rate");
        }
        self.storage.ticks.write(initial);
    }

    #[external("public")]
    fn enclosed_static_quote(rate: u128) {
        assert(self.msg_sender() == self.address, "only fixture");
        self.storage.ticks.write(rate);
        assert(self.internal.quote_aztec_rate() == rate, "wrong quote inside enclosing frame");
        self.storage.ticks.write(37);
        avm::revert([789]);
    }

    #[internal("public")]
    fn read_ethereum_total() -> Field {
        let mut args = [0; 17];
        args[0] = 32;
        let response = self.call(EthereumProxy::at(self.storage.proxy.read()).static_call_ethereum(0x48543e5e, args));
        assert((response[0] == 32) & (response[1] == 0), "invalid readChain result");
        response[2]
    }

    #[external("public")]
    fn static_read_then_rollback_write() {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        assert(self.internal.read_ethereum_total() == 0, "wrong initial Ethereum total");
        let method = comptime { FunctionSelector::from_signature("rollback_bump()") };
        avm::call(4294967295, 4294967295, self.address, [method.to_field()]);
        let success = avm::success_copy();
        let data = avm::returndata_copy(0, avm::returndata_size());
        assert(!success & (data.len() == 1), "expected write group revert");
        assert(data[0] == 0xa3745cf6, "expected GroupUndone()");
        assert(self.internal.read_ethereum_total() == 0, "Ethereum bump survived rollback");
    }

    #[external("public")]
    fn rollback_bump() {
        assert(self.msg_sender() == self.address, "only fixture");
        let mut args = [0; 17];
        args[0] = 32;
        args[2] = 5;
        let result = self.call(EthereumProxy::at(self.storage.proxy.read()).call_ethereum(0xb20eb4c4, args));
        assert((result[0] == 32) & (result[1] == 0) & (result[2] == 5), "wrong Ethereum bump result");
        avm::revert([0xa3745cf6]);
    }

    #[external("public")]
    fn catch_frame_failure() {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let (success, data) = self.call(EthereumProxy::at(self.storage.proxy.read()).try_call_ethereum(0x52f673be, [0; 17]));
        // ABI FrameFailed(2), including the child result from the reverted frame.
        let mut expected = [0; 17];
        expected[0] = 36;
        expected[1] = 42841741444940118278863505858404286464;
        expected[3] = 158456325028528675187087900672;
        assert(!success & (data == expected), "wrong failure");
        assert(self.storage.ticks.read() == 0, "remote callback survived");
    }

    #[external("public")]
    fn expect_shortage() {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let mut args = [0; 17];
        args[0] = 32;
        args[2] = 1;
        let (success, data) = self.call(EthereumProxy::at(self.storage.proxy.read()).try_call_ethereum(0xb20eb4c4, args));
        assert(!success & (data == [0; 17]), "expected empty EVM OOG revert");
    }

    #[internal("public")]
    fn bump_ethereum(delta: Field) -> Field {
        let mut args = [0; 17];
        args[0] = 32;
        args[2] = delta;
        let reply = self.call(EthereumProxy::at(self.storage.proxy.read()).call_ethereum(0xb20eb4c4, args));
        assert((reply[0] == 32) & (reply[1] == 0), "bad bump result");
        reply[2]
    }

    #[internal("public")]
    fn observe_and_bump(delta: Field) -> Field {
        let mut args = [0; 17];
        args[0] = 64;
        args[2] = 1;
        args[4] = delta;
        let reply = self.call(EthereumProxy::at(self.storage.proxy.read()).call_ethereum(0x63fba743, args));
        assert((reply[0] == 32) & (reply[1] == 0), "bad observeAndBump result");
        reply[2]
    }

    #[internal("public")]
    fn run_group(group: u32) {
        let method = comptime { FunctionSelector::from_signature("rollback_group(u32)") };
        avm::call(4294967295, 4294967295, self.address, [method.to_field(), group as Field]);
        let success = avm::success_copy();
        let data = avm::returndata_copy(0, avm::returndata_size());
        assert(!success & (data.len() == 1), "expected caught rollback");
        assert(data[0] == 0xa3745cf6, "expected GroupUndone()");
    }

    #[external("public")]
    fn rollback_group(group: u32) {
        assert(self.msg_sender() == self.address, "only fixture");
        if group == 0 {
            assert(self.internal.read_ethereum_total() == 0, "wrong starting value");
            assert(self.internal.bump_ethereum(5) == 5, "wrong provisional write");
        } else if group == 1 {
            assert(self.internal.bump_ethereum(1) == 1, "wrong outer value");
            self.internal.run_group(2);
            assert(self.internal.observe_and_bump(8) == 9, "inner rollback failed");
        } else {
            assert(self.internal.bump_ethereum(2) == 3, "wrong first inner value");
            assert(self.internal.bump_ethereum(4) == 7, "wrong second inner value");
        }
        avm::revert([0xa3745cf6]);
    }

    #[external("public")]
    fn rollback_and_continue(nested: bool) {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        self.internal.run_group(nested as u32);
        assert(self.internal.bump_ethereum(1) == 1, "outer rollback failed");
        if nested { assert(self.internal.observe_and_bump(16) == 17, "wrong final value"); }
    }

    #[external("public")]
    fn retry_static_after_remote_write(keep_write: bool) {
        assert(self.msg_sender() == self.storage.owner.read(), "unexpected Aztec caller");
        let initial = self.storage.ticks.read();
        if keep_write {
            let _ = self.internal.ethereum_step(0, 18446744073709551615);
        }
        self.storage.ticks.write(1);
        assert(self.internal.quote_aztec_rate() == 1, "wrong quote before enclosing frame");
        let method = comptime { FunctionSelector::from_signature("enclosed_write_and_quote()") };
        avm::call(4294967295, 4294967295, self.address, [method.to_field()]);
        let success = avm::success_copy();
        let data = avm::returndata_copy(0, avm::returndata_size());
        assert(!success & (data.len() == 1), "expected enclosing quote revert");
        assert(data[0] == 789, "wrong enclosing quote error");
        assert(self.storage.ticks.read() == 1, "enclosing write survived");
        assert(self.internal.quote_aztec_rate() == 1, "wrong quote after enclosing revert");
        self.storage.ticks.write(initial);
    }

    #[external("public")]
    fn enclosed_write_and_quote() {
        assert(self.msg_sender() == self.address, "only fixture");
        let _ = self.internal.ethereum_step(0, 18446744073709551615);
        self.storage.ticks.write(2);
        assert(self.internal.quote_aztec_rate() == 2, "wrong quote inside enclosing frame");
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
        let _ = self.internal.quote_aztec_rate();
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
        if selector == 0xcf3e507b { avm::revert([0x45455a08].concat(args)); }
        if selector == 0x94ba9056 { args } else { self.internal.handle(selector, args) }
    }

    #[internal("public")]
    fn handle(selector: u32, args: [Field; 17]) -> [Field; 17] {
        let hops = args[2] as u32;
        let value = if selector == 0x1e07a034 {
            let _ = self.internal.step(hops);
            avm::revert([0x45455a08].concat(self.internal.rejection()));
            0
        } else if selector == 0x89294374 {
            avm::revert([111, 222]);
            0
        } else if selector == 0xb20eb4c4 {
            let next = self.storage.ticks.read() + args[2] as u128;
            self.storage.ticks.write(next);
            next
        } else if selector == 0xcd84b722 {
            let total = self.internal.step(hops);
            // The counter slot may have been written by the outer receiver
            // already. A leaf event always consumes its own DA allowance.
            if hops == 0 { self.context.emit_public_log_unsafe(0x5449434b, [total as Field]); }
            total
        } else if selector == 0x785f659f {
            self.internal.read_changing_rates()
        } else if (selector == 0x999b93af) | (selector == 0x7b3856af) {
            let result = self.call(EthereumProxy::at(self.storage.proxy.read()).static_call_ethereum(0x2bedec3f, [0; 17]));
            assert(result[0] == 32, "missing Ethereum rate");
            if (selector == 0x7b3856af) & (result[2] == 1) {
                avm::revert([0x45455a08].concat(self.internal.rejection()));
            }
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
