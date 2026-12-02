use aztec::macros::aztec;

#[aztec]
pub contract LocalEEZ {
    use aztec::{
        macros::{functions::{external, initializer, view}, storage::storage},
        protocol::address::AztecAddress,
        state_vars::PublicMutable,
    };

    #[storage]
    struct Storage<Context> {
        operator: PublicMutable<AztecAddress, Context>,
        user: PublicMutable<AztecAddress, Context>,
        value: PublicMutable<u32, Context>,
        stored: PublicMutable<u32, Context>,
        table_id: PublicMutable<Field, Context>,
        table_result: PublicMutable<u32, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(operator: AztecAddress, user: AztecAddress) {
        self.storage.operator.write(operator);
        self.storage.user.write(user);
        self.storage.value.write(7);
    }

    #[external("public")]
    fn load_table(id: Field, result: u32) {
        assert(self.msg_sender() == self.storage.operator.read(), "operator only");
        assert(id != 0, "zero operation");
        self.storage.table_id.write(id);
        self.storage.table_result.write(result);
    }

    #[external("public")]
    fn consume(id: Field) -> u32 {
        assert(self.msg_sender() == self.address, "application only");
        assert((id != 0) & (id == self.storage.table_id.read()), "unknown entry");
        self.storage.table_id.write(0);
        self.storage.table_result.read()
    }

    #[external("public")]
    fn increment_ethereum_and_store(id: Field, fail_after_return: bool) {
        assert(self.msg_sender() == self.storage.user.read(), "user only");
        let result = self.call_self.consume(id);
        self.storage.stored.write(result);
        self.context.emit_public_log_unsafe(0x45455a, [id, 0, result as Field]);
        assert(!fail_after_return, "caller reverted after return");
    }

    #[external("public")]
    fn increment_from_ethereum(id: Field) -> u32 {
        assert(self.msg_sender() == self.storage.operator.read(), "operator only");
        let result = self.storage.value.read() + 1;
        self.storage.value.write(result);
        self.context.emit_public_log_unsafe(0x45455a, [id, 1, result as Field]);
        result
    }

    #[external("public")]
    #[view]
    fn values() -> [u32; 2] {
        [self.storage.value.read(), self.storage.stored.read()]
    }
}
