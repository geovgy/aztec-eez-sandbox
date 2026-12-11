use aztec::macros::aztec;

#[aztec]
pub contract TreeCounter {
    use aztec::{
        macros::{functions::{external, initializer, internal, view}, storage::storage},
        protocol::address::AztecAddress,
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
    fn eez_receive(sender: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        assert((self.msg_sender() == self.storage.router.read()) & (sender == self.storage.ethereum.read()),
            "unexpected EEZ caller");
        let hops = args[2] as u32;
        let value = if selector == 0xcd84b722 {
            self.internal.step(hops)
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
    fn step(hops: u32) -> u128 {
        self.storage.ticks.write(self.storage.ticks.read() + 1);
        let mut remote = 0;
        if hops > 0 {
            let mut args = [0; 17];
            args[0] = 64;
            args[2] = (hops - 1) as Field;
            args[4] = 18446744073709551615;
            let response = self.call(EthereumProxy::at(self.storage.proxy.read()).call_ethereum(0xcd84b722, args));
            assert((response[0] == 32) & (response[1] == 0), "invalid step result");
            remote = response[2] as u128;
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
