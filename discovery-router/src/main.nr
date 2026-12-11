use aztec::macros::aztec;

#[aztec]
pub contract SourceRouter {
    use aztec::{
        context::gas::GasOpts,
        macros::{functions::{external, initializer, internal, view}, storage::storage},
        oracle::avm,
        protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, hash::poseidon2_hash, traits::ToField},
        state_vars::{Map, PublicMutable},
    };

    global MAX_ROWS: u32 = 16;
    global WIDTH: u32 = 19;

    // Row layout: parent, inclusive subtree end, direction, static, ready,
    // Noir address, EVM address, selector, call key, result hash, packed bytes.
    // Packed bytes contain args for deliveries and result data for replies.
    #[storage]
    struct Storage<Context> {
        operator: PublicMutable<AztecAddress, Context>,
        user: PublicMutable<AztecAddress, Context>,
        alternate: PublicMutable<AztecAddress, Context>,
        inbound_router: PublicMutable<AztecAddress, Context>,
        proxies: Map<Field, PublicMutable<AztecAddress, Context>, Context>,
        destinations: Map<AztecAddress, PublicMutable<Field, Context>, Context>,
        operation: PublicMutable<Field, Context>,
        initiator: PublicMutable<AztecAddress, Context>,
        from_ethereum: PublicMutable<bool, Context>,
        cursor: PublicMutable<u32, Context>,
        count: PublicMutable<u32, Context>,
        scope: PublicMutable<u32, Context>,
        static_scope: PublicMutable<u32, Context>,
        probe: PublicMutable<u32, Context>,
        rows: Map<u32, PublicMutable<Field, Context>, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(operator: AztecAddress, user: AztecAddress, alternate: AztecAddress, inbound_router: AztecAddress) {
        self.storage.operator.write(operator);
        self.storage.user.write(user);
        self.storage.alternate.write(alternate);
        self.storage.inbound_router.write(inbound_router);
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
    fn begin(id: Field, from_ethereum: bool, probe: u32, count: u32, rows: [[Field; 27]; 16]) {
        let sender = self.msg_sender();
        let operator = sender == self.storage.operator.read();
        assert(operator | ((!from_ethereum) & ((sender == self.storage.user.read()) |
            (sender == self.storage.alternate.read()))), "unexpected composition sender");
        assert((id != 0) & (self.storage.operation.read() == 0), "operation active");
        assert((count <= MAX_ROWS) & (probe <= count), "invalid tree size");
        self.storage.operation.write(id);
        self.storage.initiator.write(sender);
        self.storage.from_ethereum.write(from_ethereum);
        self.storage.cursor.write(1);
        self.storage.count.write(count);
        self.storage.scope.write(0);
        self.storage.static_scope.write(0);
        self.storage.probe.write(probe);
        for i in 0..MAX_ROWS {
            if i < count {
                let index = i + 1;
                let row = rows[i];
                let parent = row[0] as u32;
                let end = row[1] as u32;
                assert((parent < index) & (end >= index) & (end <= count), "invalid tree row");
                if parent == 0 {
                    assert(row[2] == from_ethereum as Field, "invalid root direction");
                } else {
                    assert((row[2] != rows[parent - 1][2]) & (end <= rows[parent - 1][1] as u32), "invalid child row");
                    assert((rows[parent - 1][3] == 0) | (row[3] == 1), "mutable child of static call");
                }
                let length = row[10] as u32;
                assert(length <= 256, "invalid EEZ buffer");
                let base = index * WIDTH;
                let mut present: u128 = 0;
                for j in 0..16 {
                    if (j * 16 < length) & (row[j + 11] != 0) {
                        present = present | ((1 as u128) << (j as u128));
                        self.storage.rows.at(base + j + 3).write(row[j + 11]);
                    }
                }
                // Sparse, packed rows leave room for application writes in
                // the same AVM transaction. The mask excludes stale slots.
                let meta = (parent as u128) | ((end as u128) << 5) | ((row[2] as u128) << 10) |
                    ((row[3] as u128) << 11) | ((row[4] as u128) << 12) |
                    ((row[7] as u128) << 13) | ((length as u128) << 45) | (present << 54);
                self.storage.rows.at(base).write(meta as Field);
                if row[2] == 1 {
                    self.storage.rows.at(base + 1).write(row[5]);
                    self.storage.rows.at(base + 2).write(row[6]);
                } else {
                    self.storage.rows.at(base + 1).write(row[8]);
                }
            }
        }
        self.context.emit_public_log_unsafe(0x45455a10, [id, sender.to_field()]);
    }

    #[external("public")]
    fn finish(id: Field) {
        assert((id != 0) & (id == self.storage.operation.read())
            & (self.msg_sender() == self.storage.initiator.read()), "unexpected composition end");
        assert(self.storage.probe.read() == 0, "probe did not reach its result");
        assert(self.storage.cursor.read() == self.storage.count.read() + 1, "unused EEZ entries");
        self.storage.operation.write(0);
        self.context.emit_public_log_unsafe(0x45455a11, [id, self.msg_sender().to_field()]);
    }

    #[external("public")]
    fn execute_inbound() {
        assert((self.msg_sender() == self.storage.initiator.read()) &
            self.storage.from_ethereum.read() & (self.storage.operation.read() != 0), "unexpected inbound execution");
        self.internal.deliver_children(0);
    }

    #[internal("public")]
    fn field_at(index: u32, offset: u32) -> Field {
        let base = index * WIDTH;
        let meta = self.storage.rows.at(base).read() as u128;
        if offset == 0 { (meta & 31) as Field }
        else if offset == 1 { ((meta >> 5) & 31) as Field }
        else if offset == 2 { ((meta >> 10) & 1) as Field }
        else if offset == 3 { ((meta >> 11) & 1) as Field }
        else if offset == 4 { ((meta >> 12) & 1) as Field }
        else if offset == 5 { self.storage.rows.at(base + 1).read() }
        else if offset == 6 { self.storage.rows.at(base + 2).read() }
        else { ((meta >> 13) & 0xffffffff) as Field }
    }

    #[internal("public")]
    fn bytes_at(index: u32) -> [Field; 17] {
        let base = index * WIDTH;
        let meta = self.storage.rows.at(base).read() as u128;
        let present = (meta >> 54) as u32;
        let mut bytes = [0; 17];
        bytes[0] = ((meta >> 45) & 511) as Field;
        for j in 0..16 {
            if ((present >> j) & 1) == 1 { bytes[j + 1] = self.storage.rows.at(base + j + 3).read(); }
        }
        bytes
    }

    #[internal("public")]
    fn key_at(index: u32) -> Field {
        if self.internal.field_at(index, 2) == 0 {
            self.storage.rows.at(index * WIDTH + 1).read()
        } else {
            poseidon2_hash([self.internal.field_at(index, 3), self.internal.field_at(index, 5),
                self.internal.field_at(index, 6), self.internal.field_at(index, 7)].concat(self.internal.bytes_at(index)))
        }
    }

    #[internal("public")]
    fn deliver_children(parent: u32) {
        for _ in 0..MAX_ROWS {
            let index = self.storage.cursor.read();
            if index > self.storage.count.read() { break; }
            if self.internal.field_at(index, 0) != parent as Field { break; }
            assert(self.internal.field_at(index, 2) == 1, "expected inbound EEZ call");
            if self.internal.field_at(index, 3) == 1 {
                self.internal.read_tree(index);
            } else {
                self.storage.cursor.write(index + 1);
                let old = self.storage.scope.read();
                self.storage.scope.write(index);
                let result = self.internal.deliver(index, false);
                self.internal.verify_result(index, result);
                self.storage.scope.write(old);
            }
        }
    }

    #[internal("public")]
    fn deliver(index: u32, is_static: bool) -> [Field; 17] {
        let app = self.internal.field_at(index, 5);
        let sender = self.internal.field_at(index, 6);
        let selector = self.internal.field_at(index, 7);
        let args = [app, sender, selector].concat(self.internal.bytes_at(index));
        let router = self.storage.inbound_router.read();
        let method = comptime { FunctionSelector::from_signature("deliver_tree(Field,Field,u32,[Field;17])") };
        let raw = if is_static {
            self.context.static_call_public_function(router, method, args, GasOpts::default())
        } else {
            self.context.call_public_function(router, method, args, GasOpts::default())
        };
        assert(raw.len() == 17, "expected EEZ response buffer");
        let mut result = [0; 17];
        for i in 0..17 { result[i] = raw[i]; }
        result
    }

    #[internal("public")]
    fn emit_row(index: u32, result: Field) {
        self.context.emit_public_log_unsafe(0x45455a12, [self.storage.operation.read(), index as Field,
            self.internal.key_at(index), result]);
    }

    #[internal("public")]
    fn verify_result(index: u32, result: [Field; 17]) {
        let id = self.storage.operation.read();
        assert(self.storage.probe.read() != index, [0x45455a07, id, index as Field].concat(result));
        self.internal.emit_row(index, poseidon2_hash(result));
    }

    // A read-only subtree cannot move an AVM storage cursor. Check its local
    // deliveries at the same state boundary, exposing only their own reply
    // rows. Every descendant is static, so these checks have no state effects.
    #[internal("public")]
    fn read_tree(first: u32) {
        let end = self.internal.field_at(first, 1) as u32;
        let focus = self.storage.probe.read();
        if (focus >= first) & (focus <= end) {
            assert(self.internal.field_at(focus, 2) == 1, "invalid static probe");
            self.storage.static_scope.write(focus);
            let result = self.internal.deliver(focus, true);
            self.internal.verify_result(focus, result);
        } else {
            for i in 0..MAX_ROWS {
                let index = first + i;
                if index > end { break; }
                if self.internal.field_at(index, 2) == 1 {
                    self.storage.static_scope.write(index);
                    let result = self.internal.deliver(index, true);
                    self.internal.verify_result(index, result);
                } else {
                    assert(self.internal.field_at(index, 4) == 1, "unquoted static reply");
                    self.internal.emit_row(index, poseidon2_hash(self.internal.bytes_at(index)));
                }
            }
        }
        self.storage.static_scope.write(0);
        self.storage.cursor.write(end + 1);
    }

    #[external("public")]
    fn resolve(source: AztecAddress, selector: u32, args: [Field; 17], is_static: bool) -> [Field; 17] {
        let target = self.storage.destinations.at(self.msg_sender()).read();
        let id = self.storage.operation.read();
        assert((target != 0) & (id != 0), "unexpected proxy or operation");
        let call = [source.to_field(), target, selector as Field].concat(args);
        let key = poseidon2_hash([is_static as Field].concat(call));
        if avm::is_static_call() {
            assert(is_static, "mutable reply inside static Aztec scope");
            let parent = self.storage.static_scope.read();
            assert(parent > 0, "missing static EEZ scope");
            let end = self.internal.field_at(parent, 1) as u32;
            let mut match_index = 0;
            for j in 0..MAX_ROWS {
                let index = parent + 1 + j;
                if index > end { break; }
                if (match_index == 0) & (self.internal.field_at(index, 0) == parent as Field) &
                    (self.internal.key_at(index) == key) { match_index = index; }
            }
            assert(match_index != 0, [0x45455a06, id, parent as Field, 1].concat(call));
            assert(self.internal.field_at(match_index, 4) == 1, "unquoted static reply");
            self.internal.bytes_at(match_index)
        } else {
            let parent = self.storage.scope.read();
            let index = self.storage.cursor.read();
            let known = (index <= self.storage.count.read()) & (self.internal.field_at(index, 0) == parent as Field);
            assert(known, [0x45455a06, id, parent as Field, is_static as Field].concat(call));
            assert((self.internal.field_at(index, 2) == 0) & (self.internal.key_at(index) == key), "EEZ call mismatch");
            if is_static {
                self.internal.read_tree(index);
            } else {
                self.storage.cursor.write(index + 1);
                self.internal.deliver_children(index);
                assert(self.internal.field_at(index, 4) == 1, "unquoted Ethereum reply");
                self.internal.emit_row(index, poseidon2_hash(self.internal.bytes_at(index)));
            }
            self.internal.bytes_at(index)
        }
    }
}
