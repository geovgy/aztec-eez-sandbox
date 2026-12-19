use aztec::macros::aztec;

pub mod buffer;

#[aztec]
pub contract EthereumProxy {
    use eez_discovery::SourceRouter;
    use aztec::{
        macros::{functions::{external, initializer}, storage::storage},
        oracle::avm,
        protocol::address::AztecAddress,
        state_vars::PublicMutable,
    };

    #[storage]
    struct Storage<Context> {
        router: PublicMutable<AztecAddress, Context>,
        target: PublicMutable<Field, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(router: AztecAddress, target: Field) {
        self.storage.router.write(router);
        self.storage.target.write(target);
    }

    #[external("public")]
    fn call_ethereum(selector: u32, args: [Field; 17]) -> [Field; 17] {
        let (success, result, _, _) = self.call(SourceRouter::at(self.storage.router.read()).resolve(
            self.msg_sender(), self.storage.target.read(), selector, args, false));
        if !success { avm::revert([0x45455a08].concat(result)); }
        result
    }

    #[external("public")]
    fn static_call_ethereum(selector: u32, args: [Field; 17]) -> [Field; 17] {
        let (success, result, _, _) = self.call(SourceRouter::at(self.storage.router.read()).resolve(
            self.msg_sender(), self.storage.target.read(), selector, args, true));
        if !success { avm::revert([0x45455a08].concat(result)); }
        result
    }

    #[external("public")]
    fn try_call_ethereum(selector: u32, args: [Field; 17]) -> (bool, [Field; 17]) {
        let (success, result, _, _) = self.call(SourceRouter::at(self.storage.router.read()).resolve(
            self.msg_sender(), self.storage.target.read(), selector, args, false));
        (success, result)
    }

    #[external("public")]
    fn try_static_call_ethereum(selector: u32, args: [Field; 17]) -> (bool, [Field; 17]) {
        let (success, result, _, _) = self.call(SourceRouter::at(self.storage.router.read()).resolve(
            self.msg_sender(), self.storage.target.read(), selector, args, true));
        (success, result)
    }
}
