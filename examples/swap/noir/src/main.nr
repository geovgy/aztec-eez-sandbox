use aztec::macros::aztec;

#[aztec]
pub contract TokenSwap {
    use aztec::{
        macros::{functions::{external, initializer, view}, storage::storage},
        protocol::address::AztecAddress,
        state_vars::{PublicImmutable, PublicMutable},
    };
    use ethereum_proxy::EthereumProxy;
    use token::Token;

    #[storage]
    struct Storage<Context> {
        source_router: PublicImmutable<AztecAddress, Context>,
        vault_proxy: PublicImmutable<AztecAddress, Context>,
        alice: PublicImmutable<AztecAddress, Context>,
        token_a: PublicImmutable<AztecAddress, Context>,
        token_b: PublicImmutable<AztecAddress, Context>,
        burn_nonce: PublicMutable<Field, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(source_router: AztecAddress, vault_proxy: AztecAddress, alice: AztecAddress, token_a: AztecAddress, token_b: AztecAddress) {
        self.storage.source_router.initialize(source_router);
        self.storage.vault_proxy.initialize(vault_proxy);
        self.storage.alice.initialize(alice);
        self.storage.token_a.initialize(token_a);
        self.storage.token_b.initialize(token_b);
        self.storage.burn_nonce.write(1);
    }

    #[external("public")]
    #[view]
    fn next_burn_nonce() -> Field { self.storage.burn_nonce.read() }

    #[external("public")]
    fn swap(amount_in: u128, minimum_out: u128) {
        assert(self.msg_sender() == self.storage.source_router.read(), "composer only");
        let alice = self.storage.alice.read();
        // The one-use burn approval and nonce advance both roll back if the swap fails.
        let nonce = self.storage.burn_nonce.read();
        self.storage.burn_nonce.write(nonce + 1);
        self.call(Token::at(self.storage.token_a.read()).burn_public(alice, amount_in, nonce));

        let mut args = [0; 17];
        args[0] = 64;
        args[2] = amount_in as Field;
        args[4] = minimum_out as Field;
        let vault = EthereumProxy::at(self.storage.vault_proxy.read());
        let result = self.call(vault.call_ethereum(0xf3bfa1f3, args)); // swap(uint128,uint128)
        let amount_out = result[2] as u128;
        assert((result[0] == 32) & (result[1] == 0) & (result[2] == amount_out as Field), "invalid L1 result");
        assert((amount_out > 0) & (amount_out >= minimum_out), "minimum output");
        self.call(Token::at(self.storage.token_b.read()).mint_to_public(alice, amount_out));
    }
}
