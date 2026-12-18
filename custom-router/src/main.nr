use aztec::macros::aztec;

#[aztec]
pub contract EEZRouter {
    use aztec::{
        context::gas::GasOpts,
        macros::{functions::{external, initializer, internal, view}, storage::storage},
        protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, hash::poseidon2_hash, traits::{FromField, ToField}},
        state_vars::PublicMutable,
    };

    #[storage]
    struct Storage<Context> {
        operator: PublicMutable<AztecAddress, Context>,
        user: PublicMutable<AztecAddress, Context>,
        alternate: PublicMutable<AztecAddress, Context>,
        source_router: PublicMutable<AztecAddress, Context>,
        active: PublicMutable<AztecAddress, Context>,
        operation: PublicMutable<Field, Context>,
        response: PublicMutable<[Field; 17], Context>,
        static_key: PublicMutable<Field, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(operator: AztecAddress, user: AztecAddress, alternate: AztecAddress) {
        self.storage.operator.write(operator);
        self.storage.user.write(user);
        self.storage.alternate.write(alternate);
    }

    // Each buffer has a byte length followed by sixteen big-endian u128 chunks.
    #[external("public")]
    fn deliver(id: Field, app: AztecAddress, sender: Field, selector: u32, args: [Field; 17], l2_gas: u32, da_gas: u32) -> [Field; 17] {
        assert(self.msg_sender() == self.storage.operator.read(), "operator only");
        self.internal.deliver_call(id, app, sender, selector, args, l2_gas, da_gas)
    }

    #[external("public")]
    fn bind_tree_source(source: AztecAddress) {
        assert(self.msg_sender() == self.storage.operator.read(), "operator only");
        assert((source.to_field() != 0) & (self.storage.source_router.read().to_field() == 0), "invalid tree source");
        self.storage.source_router.write(source);
    }

    #[external("public")]
    #[view]
    fn tree_source() -> AztecAddress { self.storage.source_router.read() }

    // Preserve the receiver ABI and authenticated immediate caller for tree
    // deliveries. The AVM propagates the static flag down into the handler.
    #[external("public")]
    fn deliver_tree(_row: u32, app: Field, sender: Field, selector: u32, args: [Field; 17], l2_gas: u32, da_gas: u32) -> [Field; 17] {
        assert(self.msg_sender() == self.storage.source_router.read(), "tree source only");
        self.internal.invoke_receiver(AztecAddress::from_field(app), sender, selector, args, self.internal.budget(l2_gas, da_gas))
    }

    #[internal("public")]
    fn budget(l2_gas: u32, da_gas: u32) -> GasOpts {
        GasOpts::new(if l2_gas == 0 { 4294967295 } else { l2_gas },
            if da_gas == 0 { 4294967295 } else { da_gas })
    }

    #[internal("public")]
    fn deliver_call(id: Field, app: AztecAddress, sender: Field, selector: u32, args: [Field; 17], l2_gas: u32, da_gas: u32) -> [Field; 17] {
        let result = self.internal.invoke_receiver(app, sender, selector, args, self.internal.budget(l2_gas, da_gas));
        self.context.emit_public_log_unsafe(0x45455a02, [id, 1, app.to_field(), sender, selector as Field].concat(args).concat(result).concat([l2_gas as Field, da_gas as Field]));
        result
    }

    #[internal("public")]
    fn invoke_receiver(app: AztecAddress, sender: Field, selector: u32, args: [Field; 17], gas: GasOpts) -> [Field; 17] {
        let method = comptime { FunctionSelector::from_signature("eez_receive(Field,u32,[Field;17])") };
        let raw = self.context.call_public_function(app, method, [sender, selector as Field].concat(args), gas);
        assert(raw.len() == 17, "expected EEZ response buffer");
        let mut result = [0; 17];
        for i in 0..17 { result[i] = raw[i]; }
        result
    }

    // A standalone lookup uses simulation at a pinned checkpoint.
    #[external("public")]
    #[view]
    fn read_aztec(app: AztecAddress, sender: Field, selector: u32, args: [Field; 17], l2_gas: u32, da_gas: u32) -> [Field; 17] {
        assert(self.msg_sender() == self.storage.operator.read(), "operator only");
        self.internal.lookup(app, sender, selector, args, l2_gas, da_gas)
    }

    #[external("public")]
    fn observe(id: Field, app: AztecAddress, sender: Field, selector: u32, args: [Field; 17], l2_gas: u32, da_gas: u32) -> [Field; 17] {
        assert(self.msg_sender() == self.storage.operator.read(), "operator only");
        let result = self.internal.lookup(app, sender, selector, args, l2_gas, da_gas);
        self.context.emit_public_log_unsafe(0x45455a03, [id, 1, app.to_field(), sender, selector as Field].concat(args).concat(result).concat([l2_gas as Field, da_gas as Field]));
        result
    }

    #[internal("public")]
    fn lookup(app: AztecAddress, sender: Field, selector: u32, args: [Field; 17], l2_gas: u32, da_gas: u32) -> [Field; 17] {
        let method = comptime { FunctionSelector::from_signature("eez_receive(Field,u32,[Field;17])") };
        let raw = self.context.static_call_public_function(app, method, [sender, selector as Field].concat(args), self.internal.budget(l2_gas, da_gas));
        assert(raw.len() == 17, "expected EEZ response buffer");
        let mut result = [0; 17];
        for i in 0..17 { result[i] = raw[i]; }
        result
    }

    // Set up and consume the quote inside one Aztec transaction. The application
    // can use the returned bytes in its own state changes before control returns.
    #[external("public")]
    fn start(id: Field, app: AztecAddress, target: Field, selector: u32, args: [Field; 17], extra: [Field; 17], expected: [Field; 17]) {
        self.internal.run_application(id, app, target, selector, args, extra, expected);
        assert(self.storage.operation.read() == 0, "application did not call Ethereum");
    }

    #[external("public")]
    fn start_static(id: Field, app: AztecAddress, target: Field, selector: u32, args: [Field; 17], extra: [Field; 17], expected: [Field; 17]) {
        let key = poseidon2_hash([target, selector as Field].concat(args));
        assert(key != 0, "invalid read key");
        self.storage.static_key.write(key);
        self.internal.run_application(id, app, target, selector, args, extra, expected);
        assert(self.storage.operation.read() == 0, "application did not request the static call");
        self.storage.static_key.write(0);
    }

    #[external("public")]
    #[view]
    fn read_ethereum(id: Field, target: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        self.internal.static_result(id, target, selector, args)
    }

    // The originating application authorizes the remote call. Its view functions
    // can inspect the same quote before this one-use dispatch.
    #[external("public")]
    fn static_call_ethereum(id: Field, target: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        let result = self.internal.static_result(id, target, selector, args);
        self.storage.operation.write(0);
        self.context.emit_public_log_unsafe(0x45455a03, [id, 0, self.msg_sender().to_field(), target, selector as Field].concat(args).concat(result));
        result
    }

    #[internal("public")]
    fn static_result(id: Field, target: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        assert((id != 0) & (id == self.storage.operation.read()) & (self.msg_sender() == self.storage.active.read()), "unexpected caller or operation");
        let key = self.storage.static_key.read();
        assert((key != 0) & (key == poseidon2_hash([target, selector as Field].concat(args))), "unexpected static read");
        self.storage.response.read()
    }

    #[internal("public")]
    fn run_application(id: Field, app: AztecAddress, target: Field, selector: u32, args: [Field; 17], extra: [Field; 17], expected: [Field; 17]) {
        let sender = self.msg_sender();
        assert((sender == self.storage.user.read()) | (sender == self.storage.alternate.read())
            | (sender == self.storage.operator.read()), "user only");
        assert((id != 0) & (self.storage.operation.read() == 0), "operation active");
        self.storage.operation.write(id);
        self.storage.active.write(app);
        self.storage.response.write(expected);
        let method = comptime { FunctionSelector::from_signature("eez_start(Field,Field,u32,[Field;17],[Field;17])") };
        let _ = self.context.call_public_function(app, method, [id, target, selector as Field].concat(args).concat(extra), GasOpts::default());
    }

    #[external("public")]
    fn call_ethereum(id: Field, target: Field, selector: u32, args: [Field; 17]) -> [Field; 17] {
        let app = self.msg_sender();
        assert(self.storage.static_key.read() == 0, "mutable call during static read");
        assert((id != 0) & (id == self.storage.operation.read()) & (app == self.storage.active.read()), "unexpected caller or operation");
        self.storage.operation.write(0);
        let result = self.storage.response.read();
        self.context.emit_public_log_unsafe(0x45455a02, [id, 0, app.to_field(), target, selector as Field].concat(args).concat(result));
        result
    }
}
