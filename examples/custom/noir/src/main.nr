use aztec::macros::aztec;

#[aztec]
pub contract PriceBook {
    use eez_router::EEZRouter;
    use ethereum_proxy::EthereumProxy;
    use aztec::{
        macros::{functions::{external, initializer, view}, storage::storage},
        protocol::address::AztecAddress,
        state_vars::PublicMutable,
    };
    #[storage]
    struct Storage<Context> {
        router: PublicMutable<AztecAddress, Context>,
        peer: PublicMutable<Field, Context>,
        ethereum_proxy: PublicMutable<AztecAddress, Context>,
        last: PublicMutable<Field, Context>,
    }
    #[external("public")]
    #[initializer]
    fn constructor(router: AztecAddress, peer: Field, ethereum_proxy: AztecAddress) {
        self.storage.router.write(router);
        self.storage.peer.write(peer);
        self.storage.ethereum_proxy.write(ethereum_proxy);
    }

    // Implements price(uint256) for inputs that fit in a u64.
    #[external("public")]
    fn eez_receive(sender: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        assert(self.msg_sender() == self.storage.router.read(), "router only");
        assert(sender == self.storage.peer.read(), "wrong Ethereum caller");
        let mut result = [0; 17];
        result[0] = 32;
        if selector == 0x053f14da { // lastPrice()
            assert(args[0] == 0, "unexpected arguments");
            result[2] = self.storage.last.read();
        } else {
            assert(selector == 0x26a49e37, "unknown selector");
            assert((args[0] == 32) & (args[1] == 0) & ((args[2] as u64 as Field) == args[2]), "bad quantity");
            let total = args[2] * 3;
            self.storage.last.write(total);
            result[2] = total;
        }
        result
    }

    #[external("public")]
    fn eez_start(id: Field, target: Field, selector: u32, args: [Field; 17], extra: [Field; 17]) {
        let router = self.storage.router.read();
        assert(self.msg_sender() == router, "router only");
        assert(target == self.storage.peer.read(), "wrong destination");
        let result = if selector == 0x053f14da {
            let predicted = self.view(EEZRouter::at(router).read_ethereum(id, target, selector, args));
            // extra 0x01 exercises an application that only inspects the quote.
            if extra[0] == 0 {
                let confirmed = self.call(EEZRouter::at(router).static_call_ethereum(id, target, selector, args));
                assert(predicted == confirmed, "unexpected response");
            }
            predicted
        } else {
            assert(selector == 0x26a49e37, "unknown selector");
            self.call(EEZRouter::at(router).call_ethereum(id, target, selector, args))
        };
        assert((result[0] == 32) & (result[1] == 0), "bad price");
        self.storage.last.write(result[2]);
        assert((selector == 0x053f14da) | (extra[0] == 0), "late application revert");
    }

    // A normal Noir entry point. The second calldata depends on the actual
    // Ethereum getter result. Both calls use the proxy stored at deployment.
    #[external("public")]
    fn buy_on_ethereum(ceiling: Field) {
        let proxy = self.storage.ethereum_proxy.read();
        let previous = self.call(EthereumProxy::at(proxy).static_call_ethereum(0x053f14da, [0; 17]));
        assert((previous[0] == 32) & (previous[1] == 0), "bad Ethereum getter");
        let mut args = [0; 17];
        args[0] = 32;
        args[2] = previous[2] + 1;
        let price = self.call(EthereumProxy::at(proxy).call_ethereum(0x26a49e37, args));
        assert((price[0] == 32) & (price[1] == 0) & ((price[2] as u128) <= (ceiling as u128)), "above ceiling");
        self.storage.last.write(price[2]);
    }

    #[external("public")]
    fn set_price(value: Field) { self.storage.last.write(value); }

    #[external("public")]
    #[view]
    fn last_price() -> Field { self.storage.last.read() }
}
