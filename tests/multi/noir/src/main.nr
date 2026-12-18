use aztec::macros::aztec;

#[aztec]
pub contract JointCounter {
    use aztec::{
        macros::{functions::{external, initializer, view}, storage::storage},
        protocol::address::AztecAddress,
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
        let mut args = [0; 17];
        args[0] = 32;
        args[2] = amount as Field;
        let reply = self.call(EthereumProxy::at(proxy).call_ethereum(0xb20eb4c4, args));
        assert((reply[0] == 32) & (reply[1] == 0), "bad result");
        self.storage.received.write(reply[2] as u128);
    }

    #[external("public")]
    fn eez_receive(sender: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        assert(self.msg_sender() == self.storage.router.read(), "inbound only");
        assert((sender != 0) & ((sender == self.storage.peer.read()) | (sender == self.storage.relay.read()) | (sender == self.storage.helper.read())), "wrong source");
        let mut result = [0; 17];
        result[0] = 32;
        if selector == 0x59e02dd7 { // peek()
            assert(args[0] == 0, "expected no arguments");
            result[2] = self.storage.total.read() as Field;
        } else {
            assert((selector == 0xb20eb4c4) & (args[0] == 32) & (args[1] == 0), "expected bump");
            let next = self.storage.total.read() + args[2] as u128;
            self.storage.total.write(next);
            result[2] = next as Field;
            let proxy = self.storage.downstream.read();
            if !proxy.is_zero() {
                let reply = self.call(EthereumProxy::at(proxy).call_ethereum(selector, args));
                assert((reply[0] == 32) & (reply[1] == 0), "bad downstream result");
                result[2] = result[2] + reply[2];
            }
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
