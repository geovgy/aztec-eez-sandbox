use aztec::macros::aztec;

// Counterpart for the pinned Bridge.sol fixture. One 160-bit beneficiary
// is bound to a local account, which can redeem its own wrapped balance.
#[aztec]
pub contract BridgeReceipt {
    use aztec::{
        macros::{functions::{external, initializer, internal, view}, storage::storage},
        protocol::address::AztecAddress,
        state_vars::{PublicImmutable, PublicMutable},
    };
    use ethereum_proxy::{buffer::abi_word, EthereumProxy};

    #[storage]
    struct Storage<Context> {
        router: PublicImmutable<AztecAddress, Context>,
        peer: PublicImmutable<Field, Context>,
        proxy: PublicImmutable<AztecAddress, Context>,
        asset: PublicImmutable<Field, Context>,
        beneficiary: PublicImmutable<Field, Context>,
        owner: PublicImmutable<AztecAddress, Context>,
        rollup: PublicImmutable<u64, Context>,
        wrapped: PublicMutable<u128, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(router: AztecAddress, peer: Field, proxy: AztecAddress, asset: Field,
                   beneficiary: Field, owner: AztecAddress, rollup: u64) {
        self.storage.router.initialize(router);
        self.storage.peer.initialize(peer);
        self.storage.proxy.initialize(proxy);
        self.storage.asset.initialize(asset);
        self.storage.beneficiary.initialize(beneficiary);
        self.storage.owner.initialize(owner);
        self.storage.rollup.initialize(rollup);
    }

    #[external("public")]
    #[view]
    fn balance() -> u128 { self.storage.wrapped.read() }

    #[internal("public")]
    fn address_word(args: [Field; 17], index: u32) -> Field {
        let (high, low) = abi_word(args, index);
        assert(high < 4294967296, "invalid Ethereum address");
        high as Field * 340282366920938463463374607431768211456 + low as Field
    }

    // receiveTokens(address,uint64,address,uint256,string,string,uint8,uint64)
    // Validate both dynamic strings, including the tail of the 384-byte ABI.
    #[internal("public")]
    fn transfer_amount(args: [Field; 17], source: u64) -> u128 {
        assert(args[0] == 384, "wrong token payload length");
        assert((self.internal.address_word(args, 0) == self.storage.asset.read()) &
            (abi_word(args, 1) == (0, 0)), "wrong original asset");
        assert(self.internal.address_word(args, 2) == self.storage.beneficiary.read(), "wrong beneficiary");
        let (high, low) = abi_word(args, 3);
        assert((high == 0) & (low > 0), "invalid amount");
        assert((abi_word(args, 4) == (0, 256)) & (abi_word(args, 5) == (0, 320)), "invalid string offsets");
        // SwapAsset represents whole units and reports zero decimals.
        assert((abi_word(args, 6) == (0, 0)) & (abi_word(args, 7) == (0, source as u128)), "invalid decimals or source");
        assert((abi_word(args, 8) == (0, 14)) &
            (abi_word(args, 9) == (0x45455a2044656d6f20546f6b656e0000, 0)), "expected EEZ Demo Token");
        assert((abi_word(args, 10) == (0, 3)) &
            (abi_word(args, 11) == (0x45425400000000000000000000000000, 0)), "expected EBT");
        low
    }

    #[external("public")]
    fn eez_receive(sender: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        assert((self.msg_sender() == self.storage.router.read()) & (sender == self.storage.peer.read())
            & (selector == 0xf209709e), "wrong bridge or selector");
        let amount = self.internal.transfer_amount(args, 0);
        self.storage.wrapped.write(self.storage.wrapped.read() + amount);
        [0; 17]
    }

    #[external("public")]
    fn redeem(args: [Field; 17]) {
        assert(self.msg_sender() == self.storage.owner.read(), "wrong owner");
        let amount = self.internal.transfer_amount(args, self.storage.rollup.read());
        self.storage.wrapped.write(self.storage.wrapped.read() - amount);
        let reply = self.call(EthereumProxy::at(self.storage.proxy.read()).call_ethereum(0xf209709e, args));
        assert(reply == [0; 17], "expected void bridge return");
    }
}
