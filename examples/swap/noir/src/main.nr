use aztec::macros::aztec;

#[aztec]
pub contract TokenSwap {
    use aztec::{
        macros::{functions::{external, initializer}, storage::storage},
        protocol::address::AztecAddress,
        state_vars::PublicImmutable,
    };
    use eez_router::EEZRouter;
    use token::Token;

    #[storage]
    struct Storage<Context> {
        router: PublicImmutable<AztecAddress, Context>,
        vault: PublicImmutable<Field, Context>,
        alice: PublicImmutable<AztecAddress, Context>,
        token_a: PublicImmutable<AztecAddress, Context>,
        token_b: PublicImmutable<AztecAddress, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(router: AztecAddress, vault: Field, alice: AztecAddress, token_a: AztecAddress, token_b: AztecAddress) {
        self.storage.router.initialize(router);
        self.storage.vault.initialize(vault);
        self.storage.alice.initialize(alice);
        self.storage.token_a.initialize(token_a);
        self.storage.token_b.initialize(token_b);
    }

    #[external("public")]
    fn eez_start(id: Field, target: Field, selector: u32, args: [Field; 17], extra: [Field; 17]) {
        let router = self.storage.router.read();
        assert(self.msg_sender() == router, "router only");
        assert(target == self.storage.vault.read(), "wrong L1 vault");
        assert(selector == 0xf3bfa1f3, "expected swap(uint128,uint128)");
        assert((extra[0] == 0) & (args[0] == 64) & (args[1] == 0) & (args[3] == 0), "invalid swap arguments");
        let amount_in = args[2] as u128;
        let minimum_out = args[4] as u128;
        assert((amount_in as Field == args[2]) & (minimum_out as Field == args[4]), "amount exceeds u128");

        let alice = self.storage.alice.read();
        // Alice authorizes this app to burn this exact amount once, using the EEZ operation ID as nonce.
        self.call(Token::at(self.storage.token_a.read()).burn_public(alice, amount_in, id));
        let result = self.call(EEZRouter::at(router).call_ethereum(id, target, selector, args));
        let amount_out = result[2] as u128;
        assert((result[0] == 32) & (result[1] == 0) & (amount_out as Field == result[2]), "invalid L1 result");
        assert((amount_out > 0) & (amount_out >= minimum_out), "minimum output");
        self.call(Token::at(self.storage.token_b.read()).mint_to_public(alice, amount_out));
    }
}
