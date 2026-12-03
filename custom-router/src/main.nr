use aztec::macros::aztec;

#[aztec]
pub contract EEZRouter {
    use aztec::{
        context::gas::GasOpts,
        macros::{functions::{external, initializer}, storage::storage},
        protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::ToField},
        state_vars::PublicMutable,
    };

    #[storage]
    struct Storage<Context> {
        operator: PublicMutable<AztecAddress, Context>,
        user: PublicMutable<AztecAddress, Context>,
        active: PublicMutable<AztecAddress, Context>,
        operation: PublicMutable<Field, Context>,
        response: PublicMutable<[Field; 17], Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(operator: AztecAddress, user: AztecAddress) {
        self.storage.operator.write(operator);
        self.storage.user.write(user);
    }

    // Each buffer has a byte length followed by sixteen big-endian u128 chunks.
    #[external("public")]
    fn deliver(id: Field, app: AztecAddress, sender: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        assert(self.msg_sender() == self.storage.operator.read(), "operator only");
        let method = comptime { FunctionSelector::from_signature("eez_receive(Field,u32,[Field;17])") };
        let raw = self.context.call_public_function(app, method, [sender, selector as Field].concat(args), GasOpts::default());
        assert(raw.len() == 17, "expected EEZ response buffer");
        let mut result = [0; 17];
        for i in 0..17 { result[i] = raw[i]; }
        self.context.emit_public_log_unsafe(0x45455a02, [id, 1, app.to_field(), sender, selector as Field].concat(args).concat(result));
        result
    }

    // Set up and consume the quote inside one Aztec transaction. The application
    // can use the returned bytes in its own state changes before control returns.
    #[external("public")]
    fn start(id: Field, app: AztecAddress, target: Field, selector: u32, args: [Field; 17], extra: [Field; 17], expected: [Field; 17]) {
        assert(self.msg_sender() == self.storage.user.read(), "user only");
        assert((id != 0) & (self.storage.operation.read() == 0), "operation active");
        self.storage.operation.write(id);
        self.storage.active.write(app);
        self.storage.response.write(expected);
        let method = comptime { FunctionSelector::from_signature("eez_start(Field,Field,u32,[Field;17],[Field;17])") };
        let _ = self.context.call_public_function(app, method, [id, target, selector as Field].concat(args).concat(extra), GasOpts::default());
        assert(self.storage.operation.read() == 0, "application did not call Ethereum");
    }

    #[external("public")]
    fn call_ethereum(id: Field, target: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        let app = self.msg_sender();
        assert((id != 0) & (id == self.storage.operation.read()) & (app == self.storage.active.read()), "unexpected caller or operation");
        self.storage.operation.write(0);
        let result = self.storage.response.read();
        self.context.emit_public_log_unsafe(0x45455a02, [id, 0, app.to_field(), target, selector as Field].concat(args).concat(result));
        result
    }
}
