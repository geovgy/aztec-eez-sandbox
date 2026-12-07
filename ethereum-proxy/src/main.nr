use aztec::macros::aztec;

#[aztec]
pub contract EthereumProxy {
    use eez_discovery::SourceRouter;
    use aztec::{
        macros::{functions::{external, initializer}, storage::storage},
        protocol::address::AztecAddress,
        state_vars::PublicMutable,
    };

    #[storage]
    struct Storage<Context> { router: PublicMutable<AztecAddress, Context> }

    #[external("public")]
    #[initializer]
    fn constructor(router: AztecAddress) { self.storage.router.write(router); }

    #[external("public")]
    fn call_ethereum(selector: u32, args: [Field; 17]) -> [Field; 17] {
        self.call(SourceRouter::at(self.storage.router.read()).resolve(self.msg_sender(), selector, args, false))
    }

    #[external("public")]
    fn static_call_ethereum(selector: u32, args: [Field; 17]) -> [Field; 17] {
        self.call(SourceRouter::at(self.storage.router.read()).resolve(self.msg_sender(), selector, args, true))
    }
}
