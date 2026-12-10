use aztec::{macros::aztec, protocol::address::AztecAddress};

// The AVM CALL instruction accepts a runtime length. Forward only the
// application's selector and serialized arguments from the bounded buffer.
#[oracle(aztec_avm_call)]
unconstrained fn forward(l2_gas: u32, da_gas: u32, target: AztecAddress, length: u32, calldata: [Field; 65]) {}

#[aztec]
pub contract SourceRouter {
    use crate::forward;
    use aztec::{
        macros::{functions::{external, initializer, internal, view}, storage::storage},
        oracle::avm,
        protocol::{address::AztecAddress, hash::poseidon2_hash, traits::ToField},
        state_vars::{Map, PublicMutable},
    };

    #[storage]
    struct Storage<Context> {
        operator: PublicMutable<AztecAddress, Context>,
        user: PublicMutable<AztecAddress, Context>,
        alternate: PublicMutable<AztecAddress, Context>,
        proxies: Map<Field, PublicMutable<AztecAddress, Context>, Context>,
        destinations: Map<AztecAddress, PublicMutable<Field, Context>, Context>,
        operation: PublicMutable<Field, Context>,
        cursor: PublicMutable<u32, Context>,
        count: PublicMutable<u32, Context>,
        keys: Map<u32, PublicMutable<Field, Context>, Context>,
        answers: Map<u32, PublicMutable<Field, Context>, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(operator: AztecAddress, user: AztecAddress, alternate: AztecAddress) {
        self.storage.operator.write(operator);
        self.storage.user.write(user);
        self.storage.alternate.write(alternate);
    }

    #[external("public")]
    fn register_proxy(target: Field, proxy: AztecAddress) {
        assert(self.msg_sender() == self.storage.operator.read(), "operator only");
        assert((target != 0) & (proxy.to_field() != 0), "empty address");
        assert(self.storage.proxies.at(target).read().to_field() == 0, "target already registered");
        assert(self.storage.destinations.at(proxy).read() == 0, "proxy already registered");
        self.storage.proxies.at(target).write(proxy);
        self.storage.destinations.at(proxy).write(target);
    }

    #[external("public")]
    #[view]
    fn proxy_for(target: Field) -> AztecAddress { self.storage.proxies.at(target).read() }

    #[external("public")]
    fn compose(id: Field, app: AztecAddress, length: u32, calldata: [Field; 65],
               count: u32, keys: [Field; 5], answers: [[Field; 17]; 5]) {
        self.internal.prepare(id, count, keys, answers);
        self.internal.run_call(app, length, calldata);
        self.internal.finish(count);
    }

    #[external("public")]
    fn compose_batch(id: Field, size: u32, targets: [AztecAddress; 5], lengths: [u32; 5],
                     calldata: [[Field; 65]; 5], count: u32, keys: [Field; 5], answers: [[Field; 17]; 5]) {
        assert((size > 0) & (size <= 5), "invalid batch size");
        self.internal.prepare(id, count, keys, answers);
        for i in 0..5 {
            if i < size { self.internal.run_call(targets[i], lengths[i], calldata[i]); }
        }
        self.internal.finish(count);
    }

    #[internal("public")]
    fn prepare(id: Field, count: u32, keys: [Field; 5], answers: [[Field; 17]; 5]) {
        let sender = self.msg_sender();
        assert((sender == self.storage.user.read()) | (sender == self.storage.alternate.read())
            | (sender == self.storage.operator.read()), "user only");
        assert((id != 0) & (self.storage.operation.read() == 0), "operation active");
        assert(count <= 5, "invalid reply count");
        self.storage.operation.write(id);
        self.storage.cursor.write(0);
        self.storage.count.write(count);
        for i in 0..5 {
            if i < count {
                self.storage.keys.at(i).write(keys[i]);
                let response = answers[i];
                let length = response[0] as u32;
                assert(length <= 256, "invalid reply length");
                self.storage.answers.at(i * 17).write(response[0]);
                for j in 0..16 {
                    if j * 16 < length { self.storage.answers.at(i * 17 + j + 1).write(response[j + 1]); }
                }
            }
        }
    }

    #[internal("public")]
    fn run_call(app: AztecAddress, length: u32, calldata: [Field; 65]) {
        assert((length > 0) & (length <= 65), "invalid call length");
        forward(0xffffffff, 0xffffffff, app, length, calldata);
        if !avm::success_copy() { avm::revert(avm::returndata_copy(0, avm::returndata_size())); }
    }

    #[internal("public")]
    fn finish(count: u32) {
        assert(self.storage.cursor.read() == count, "unused EEZ entries");
        self.storage.operation.write(0);
    }

    #[external("public")]
    fn resolve(source: AztecAddress, selector: u32, args: [Field; 17], is_static: bool) -> [Field; 17] {
        let target = self.storage.destinations.at(self.msg_sender()).read();
        let id = self.storage.operation.read();
        assert((target != 0) & (id != 0), "unexpected proxy or operation");
        let i = self.storage.cursor.read();
        let call = [source.to_field(), target, selector as Field].concat(args);
        // A typed Noir assertion gives the SDK the next actual proxy call.
        assert(i < self.storage.count.read(), [0x45455a04, id, i as Field, is_static as Field].concat(call));
        assert(self.storage.keys.at(i).read() == poseidon2_hash([is_static as Field].concat(call)), "EEZ call mismatch");
        self.storage.cursor.write(i + 1);
        let mut result = [0; 17];
        result[0] = self.storage.answers.at(i * 17).read();
        for j in 0..16 {
            if j * 16 < (result[0] as u32) { result[j + 1] = self.storage.answers.at(i * 17 + j + 1).read(); }
        }
        let tag = if is_static { 0x45455a03 } else { 0x45455a02 };
        self.context.emit_public_log_unsafe(tag, [id, 0].concat(call).concat(result));
        result
    }
}
