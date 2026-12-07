use aztec::macros::aztec;

#[aztec]
pub contract Counter {
    use aztec::{
        macros::{functions::{external, initializer, view}, storage::storage},
        protocol::address::AztecAddress,
        state_vars::{PublicImmutable, PublicMutable},
    };
    use ethereum_proxy::EthereumProxy;

    #[storage]
    struct Storage<Context> {
        inbound_router: PublicImmutable<AztecAddress, Context>,
        source_router: PublicImmutable<AztecAddress, Context>,
        ethereum_proxy: PublicImmutable<AztecAddress, Context>,
        value: PublicMutable<u32, Context>,
        stored: PublicMutable<u32, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(inbound_router: AztecAddress, source_router: AztecAddress, ethereum_proxy: AztecAddress) {
        self.storage.inbound_router.initialize(inbound_router);
        self.storage.source_router.initialize(source_router);
        self.storage.ethereum_proxy.initialize(ethereum_proxy);
        self.storage.value.write(7);
    }

    #[external("public")]
    fn eez_receive(_sender: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        assert(self.msg_sender() == self.storage.inbound_router.read(), "router only");
        assert((selector == 0xd09de08a) & (args == [0; 17]), "expected increment()");
        let value = self.storage.value.read() + 1;
        self.storage.value.write(value);
        let mut result = [0; 17];
        result[0] = 32;
        result[2] = value as Field;
        result
    }

    #[external("public")]
    fn increment_ethereum_and_store() {
        assert(self.msg_sender() == self.storage.source_router.read(), "composer only");
        let proxy = EthereumProxy::at(self.storage.ethereum_proxy.read());
        let result = self.call(proxy.call_ethereum(0xd09de08a, [0; 17]));
        let value = result[2] as u32;
        assert((result[0] == 32) & (result[1] == 0) & (result[2] == value as Field), "expected uint32");
        self.storage.stored.write(value);
    }

    #[external("public")]
    #[view]
    fn values() -> [u32; 2] { [self.storage.value.read(), self.storage.stored.read()] }
}
