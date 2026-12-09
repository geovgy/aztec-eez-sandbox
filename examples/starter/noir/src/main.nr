use aztec::macros::aztec;

#[aztec]
pub contract Quote {
    use eez_router::EEZRouter;
    use aztec::{
        macros::{functions::{external, initializer, view}, storage::storage},
        protocol::address::AztecAddress,
        state_vars::PublicMutable,
    };

    #[storage]
    struct Storage<Context> {
        router: PublicMutable<AztecAddress, Context>,
        peer: PublicMutable<Field, Context>,
        last: PublicMutable<Field, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(router: AztecAddress, peer: Field) {
        self.storage.router.write(router);
        self.storage.peer.write(peer);
    }

    #[external("public")]
    fn eez_receive(sender: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        assert(self.msg_sender() == self.storage.router.read(), "router only");
        assert(sender == self.storage.peer.read(), "wrong Ethereum caller");
        assert(selector == 0x26a49e37, "expected price(uint256)");
        // One ABI word, with the quantity restricted to a u64.
        assert((args[0] == 32) & (args[1] == 0) & (args[2] == args[2] as u64 as Field), "bad quantity");
        let price = 3 * args[2];
        self.storage.last.write(price);
        let mut result = [0; 17];
        result[0] = 32;
        result[2] = price;
        result
    }

    #[external("public")]
    fn eez_start(id: Field, target: Field, selector: u32, args: [Field; 17], _extra: [Field; 17]) {
        let router = self.storage.router.read();
        assert(self.msg_sender() == router, "router only");
        assert(target == self.storage.peer.read(), "wrong Ethereum destination");
        assert(selector == 0x26a49e37, "expected price(uint256)");
        let result = self.call(EEZRouter::at(router).call_ethereum(id, target, selector, args));
        assert((result[0] == 32) & (result[1] == 0), "expected a price that fits in 128 bits");
        self.storage.last.write(result[2]);
    }

    #[external("public")]
    #[view]
    fn last_price() -> Field { self.storage.last.read() }
}
