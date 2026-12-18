use aztec::macros::aztec;

#[aztec]
pub contract TokenSwap {
    use aztec::{
        macros::{functions::{external, initializer, internal, view}, storage::storage},
        protocol::{address::AztecAddress, traits::{FromField, ToField}},
        state_vars::{Map, PublicImmutable, PublicMutable},
    };
    use ethereum_proxy::EthereumProxy;
    use token::Token;

    #[storage]
    struct Storage<Context> {
        inbound: PublicImmutable<AztecAddress, Context>,
        vault: PublicImmutable<Field, Context>,
        token_for_asset: Map<Field, PublicMutable<AztecAddress, Context>, Context>,
        asset_for_token: Map<AztecAddress, PublicMutable<Field, Context>, Context>,
        vault_proxy: PublicImmutable<AztecAddress, Context>,
        alice: PublicImmutable<AztecAddress, Context>,
        burn_nonce: Map<AztecAddress, PublicMutable<Field, Context>, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(vault_proxy: AztecAddress, alice: AztecAddress, inbound: AztecAddress, vault: Field) {
        self.storage.inbound.initialize(inbound);
        self.storage.vault.initialize(vault);
        self.storage.vault_proxy.initialize(vault_proxy);
        self.storage.alice.initialize(alice);
    }

    #[external("public")]
    #[view]
    fn next_burn_nonce(owner: AztecAddress) -> Field { self.storage.burn_nonce.at(owner).read() + 1 }

    #[internal("public")]
    fn consume_nonce(owner: AztecAddress) -> Field {
        let nonce = self.storage.burn_nonce.at(owner).read() + 1;
        self.storage.burn_nonce.at(owner).write(nonce);
        nonce
    }

    #[external("public")]
    #[view]
    fn token_for(asset: Field) -> AztecAddress { self.storage.token_for_asset.at(asset).read() }

    #[internal("public")]
    fn asset_token(asset: Field) -> AztecAddress {
        let token = self.storage.token_for_asset.at(asset).read();
        assert(!token.is_zero(), "unknown backing asset");
        token
    }

    // Each EVM word consists of two big-endian 128-bit limbs. Reject
    // non-canonical fields instead of silently reducing a recipient modulo Fr.
    #[internal("public")]
    fn word(high: Field, low: Field) -> Field {
        let combined = high * 340282366920938463463374607431768211456 + low;
        assert(((high as u128) as Field == high) & ((combined as u128) as Field == low), "noncanonical word");
        combined
    }

    #[external("public")]
    fn eez_receive(sender: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        assert((self.msg_sender() == self.storage.inbound.read()) & (sender == self.storage.vault.read()),
            "vault only");
        let asset = self.internal.word(args[1], args[2]);
        if selector == 0x5e6095b2 { // registerAsset(address,bytes32)
            let address = AztecAddress::from_field(self.internal.word(args[3], args[4]));
            assert((args[0] == 64) & (asset != 0) & (args[1] as u32 as Field == args[1]) &
                !address.is_zero(), "invalid asset");
            assert(self.storage.token_for_asset.at(asset).read().is_zero() &
                (self.storage.asset_for_token.at(address).read() == 0), "asset already registered");
            let wrapped = Token::at(address);
            assert((self.view(wrapped.get_admin()) == self.address.to_field()) &
                self.view(wrapped.is_minter(self.address)) & (self.view(wrapped.total_supply()) == 0),
                "expected empty app-controlled token");
            self.storage.token_for_asset.at(asset).write(address);
            self.storage.asset_for_token.at(address).write(asset);
            let mut ack = [0; 17];
            ack[0] = 32;
            ack[1] = args[3];
            ack[2] = args[4];
            ack
        } else {
            self.internal.receive_asset(asset, selector, args)
        }
    }

    #[internal("public")]
    fn receive_asset(asset: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        let token = Token::at(self.internal.asset_token(asset));
        let credit = selector == 0x962d2e4c; // credit(address,bytes32,uint128)
        if credit {
            let recipient = self.internal.word(args[3], args[4]);
            let amount = args[6] as u128;
            assert((args[0] == 96) & (recipient != 0) & (args[5] == 0) &
                (amount > 0) & (amount as Field == args[6]), "invalid deposit");
            self.call(token.mint_to_public(AztecAddress::from_field(recipient), amount));
        } else {
            assert((selector == 0x19ae58f0) & (args[0] == 32), "expected supply(address)");
        }
        let supply = self.view(token.total_supply());
        if credit {
            // Read the provisionally updated vault, including inside a caught frame.
            let mut query = [0; 17];
            query[0] = 32;
            query[1] = args[1];
            query[2] = args[2];
            let vault = EthereumProxy::at(self.storage.vault_proxy.read());
            let result = self.call(vault.static_call_ethereum(0xce0908b2, query));
            assert((result[0] == 32) & (result[1] == 0) & ((result[2] as u128) >= supply), "backing mismatch");
        }
        let mut response = [0; 17];
        response[0] = 32;
        response[2] = supply as Field;
        response
    }

    #[external("public")]
    fn withdraw(asset: Field, recipient: Field, amount: u128) {
        let token = Token::at(self.internal.asset_token(asset));
        let nonce = self.internal.consume_nonce(self.msg_sender());
        self.call(token.burn_public(self.msg_sender(), amount, nonce));
        let mut args = [0; 17];
        args[0] = 96;
        args[2] = (asset as u128) as Field;
        args[1] = (asset - args[2]) / 340282366920938463463374607431768211456;
        args[4] = (recipient as u128) as Field;
        args[3] = (recipient - args[4]) / 340282366920938463463374607431768211456;
        assert((recipient != 0) & ((args[3] as u32) as Field == args[3]) & (amount > 0), "invalid withdrawal");
        args[6] = amount as Field;
        let vault = EthereumProxy::at(self.storage.vault_proxy.read());
        let result = self.call(vault.call_ethereum(0x9c5ea801, args)); // release(address,address,uint128)
        let supply = self.view(token.total_supply());
        assert((result[0] == 32) & (result[1] == 0) & (result[2] == supply as Field), "withdrawal mismatch");
    }

    #[external("public")]
    fn swap(input: Field, output: Field, amount_in: u128, minimum_out: u128) {
        let alice = self.storage.alice.read();
        assert(self.msg_sender() == alice, "Alice only");
        assert((input != output) & (amount_in > 0), "invalid swap");
        let sold = Token::at(self.internal.asset_token(input));
        let bought = Token::at(self.internal.asset_token(output));
        // The one-use burn approval and nonce advance both roll back if the swap fails.
        let nonce = self.internal.consume_nonce(self.msg_sender());
        self.call(sold.burn_public(alice, amount_in, nonce));

        let mut args = [0; 17];
        args[0] = 128;
        args[2] = input as u128 as Field;
        args[1] = (input - args[2]) / 340282366920938463463374607431768211456;
        args[4] = output as u128 as Field;
        args[3] = (output - args[4]) / 340282366920938463463374607431768211456;
        args[6] = amount_in as Field;
        args[8] = minimum_out as Field;
        let vault = EthereumProxy::at(self.storage.vault_proxy.read());
        let result = self.call(vault.call_ethereum(0x4535d433, args)); // swap(address,address,uint128,uint128)
        let amount_out = result[2] as u128;
        assert((result[0] == 32) & (result[1] == 0) & (result[2] == amount_out as Field), "invalid L1 result");
        assert((amount_out > 0) & (amount_out >= minimum_out), "minimum output");
        self.call(bought.mint_to_public(alice, amount_out));
    }
}
