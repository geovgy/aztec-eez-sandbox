use aztec::macros::aztec;

#[aztec]
pub contract SourceRouter {
    use aztec::{
        macros::{functions::{external, initializer, internal, view}, storage::storage},
        oracle::avm,
        oracle::logging::debug_log_format,
        protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, hash::poseidon2_hash, traits::ToField},
        state_vars::{Map, PublicMutable},
    };

    global MAX_ROWS: u32 = 16;
    global WIDTH: u32 = 20;
    global MAX_GAS: u32 = 4294967295;
    global SENDER_FACTOR: Field = 18446744073709551616;

    // Row layout: parent, inclusive subtree end, direction, static, ready,
    // Noir address, EVM address, selector, key or outcome hash, success, bytes.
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
        mutable_position: PublicMutable<u32, Context>,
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
    fn begin(id: Field, from_ethereum: bool, probe: u32, count: u32, l2_gas: u32, da_gas: u32, rows: [[Field; 28]; 16]) {
        let sender = self.msg_sender();
        let operator = sender == self.storage.operator.read();
        assert(operator | ((!from_ethereum) & ((sender == self.storage.user.read()) |
            (sender == self.storage.alternate.read()))), "unexpected composition sender");
        assert((id != 0) & (self.storage.operation.read() == 0), "operation active");
        // The high bit opts the entire (signed) program into observed
        // outgoing gas. The low bits still select a discovery row.
        assert((count <= MAX_ROWS) & ((probe & 0x7fffffff) <= count), "invalid tree size");
        self.storage.operation.write(id);
        self.storage.initiator.write(sender);
        self.storage.from_ethereum.write(from_ethereum);
        let default_gas = (l2_gas as u64) | ((da_gas as u64) << 32);
        self.storage.cursor.write(1);
        self.storage.mutable_position.write(0);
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
                // The nine-bit length selects either the original two
                // limbs per ABI word or 31 bytes per field for wide buffers.
                assert((length as Field == row[10]) & (length <= 496), "invalid EEZ buffer");
                let width = if length <= 256 { 16 } else { 31 };
                let base = index * WIDTH;
                let mut present: u128 = 0;
                for j in 0..16 {
                    if j * width >= length { break; }
                    if row[j + 11] != 0 {
                        present = present | ((1 as u128) << (j as u128));
                        self.storage.rows.at(base + j + 3).write(row[j + 11]);
                    }
                }
                // Sparse, packed rows leave room for application writes in
                // the same AVM transaction. The mask excludes stale slots.
                let meta = (parent as u128) | ((end as u128) << 5) | ((row[2] as u128) << 10) |
                    ((row[3] as u128) << 11) | ((row[4] as u128) << 12) |
                    ((row[7] as u128) << 13) | ((length as u128) << 45) | (present << 54) |
                    ((row[9] as u128) << 70) | ((((row[2] == 1) & (row[8] != 0)) as u128) << 71) |
                    (((row[27] as u128) & 0x7fffffffff) << 72);
                self.storage.rows.at(base).write(meta as Field);
                if row[2] == 1 {
                    self.storage.rows.at(base + 1).write(row[5]);
                    // Bits 39..102 of flags hold the two per-delivery u32
                    // limits. Bit 103 distinguishes explicit zeros from the
                    // default. A 160-bit sender leaves room for both limits
                    // in its existing slot without changing lookup identity.
                    let limits = (row[27] as u128) >> 39;
                    assert((limits >> 64) <= 1, "invalid gas flags");
                    let gas = if (limits >> 64) == 1 { limits as u64 } else { default_gas };
                    let packed = row[6] * SENDER_FACTOR + gas as Field;
                    assert(self.internal.sender(packed) == row[6], "invalid packed EEZ sender");
                    self.storage.rows.at(base + 2).write(packed);
                    if row[8] != 0 { self.storage.rows.at(base + 19).write(row[8]); }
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
        assert((self.storage.probe.read() & 0x7fffffff) == 0, "probe did not reach its result");
        self.internal.finish_outgoing(0);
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
        else if offset == 6 { self.internal.sender(self.storage.rows.at(base + 2).read()) }
        else if offset == 7 { ((meta >> 13) & 0xffffffff) as Field }
        else if offset == 8 { ((meta >> 70) & 1) as Field }
        else if offset == 9 { ((meta >> 71) & 1) as Field }
        else if offset == 10 { ((meta >> 72) & 0x7fffffff) as Field }
        else if offset == 11 { ((meta >> 103) & 1) as Field }
        else if offset == 12 { ((meta >> 104) & 31) as Field }
        else if offset == 13 { ((meta >> 109) & 1) as Field }
        else { ((meta >> 110) & 1) as Field }
    }

    #[internal("public")]
    fn sender(packed: Field) -> Field {
        (packed - (packed as u64) as Field) / SENDER_FACTOR
    }

    #[internal("public")]
    fn bytes_at(index: u32) -> [Field; 17] {
        self.internal.row_bytes(index, self.storage.rows.at(index * WIDTH).read() as u128)
    }

    #[internal("public")]
    fn row_bytes(index: u32, meta: u128) -> [Field; 17] {
        let base = index * WIDTH;
        let present = ((meta >> 54) & 0xffff) as u32;
        let mut bytes = [0; 17];
        bytes[0] = ((meta >> 45) & 511) as Field;
        for j in 0..16 {
            if (present >> j) == 0 { break; }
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
        self.internal.walk_children(parent, self.storage.count.read() + 1, 0);
    }

    #[internal("public")]
    fn walk_children(parent: u32, end: u32, active: u32) {
        let mut index = self.storage.cursor.read();
        let focus = (self.storage.probe.read() & 0x7fffffff);
        for _ in 0..MAX_ROWS {
            if index >= end { break; }
            let meta = self.storage.rows.at(index * WIDTH).read() as u128;
            if (meta & 31) != parent as u128 { break; }
            assert(((meta >> 10) & 1) == 1, "expected inbound EEZ call");
            let pending = (((meta >> 72) & 0x7fffffff) as u32) & !active;
            let last = ((meta >> 5) & 31) as u32;
            if pending != 0 {
                if self.storage.cursor.read() != index { self.storage.cursor.write(index); }
                let bit = pending & (!pending + 1);
                let mut next = index;
                for _ in 0..MAX_ROWS {
                    next = (self.internal.field_at(next, 1) as u32) + 1;
                    if next >= end { break; }
                    if (self.internal.field_at(next, 0) != parent as Field) |
                        (((self.internal.field_at(next, 10) as u32) & bit) == 0) { break; }
                }
                let method = comptime { FunctionSelector::from_signature("revert_span(u32,u32,u32)") };
                avm::call(MAX_GAS, MAX_GAS, self.address, [method.to_field(), parent as Field, next as Field, (active | bit) as Field]);
                self.internal.check_rollback();
                index = next;
            } else if ((meta >> 11) & 1) == 1 {
                // A quoted static leaf has no callback window. Keep the
                // cursor local across consecutive leaves. A focused probe
                // still needs its scope to discover any new callbacks.
                if (index == last) & (focus != index) {
                    let result = self.internal.deliver(index, true, meta);
                    self.internal.verify_result(index, meta, result);
                } else {
                    self.internal.read_tree(index);
                }
                index = last + 1;
            } else {
                self.storage.cursor.write(index + 1);
                let old = self.storage.scope.read();
                let old_position = self.storage.mutable_position.read();
                self.storage.scope.write(index);
                if old_position != 0 { self.storage.mutable_position.write(0); }
                let result = self.internal.deliver(index, false, meta);
                self.internal.verify_result(index, meta, result);
                if result[0] == 1 {
                    self.internal.finish_outgoing(index);
                    assert(self.storage.cursor.read() == last + 1, "unused Aztec EEZ callbacks");
                }
                self.storage.scope.write(old);
                if self.storage.mutable_position.read() != old_position {
                    self.storage.mutable_position.write(old_position);
                }
                index = last + 1;
            }
        }
        if self.storage.cursor.read() != index { self.storage.cursor.write(index); }
    }

    #[internal("public")]
    fn deliver(index: u32, is_static: bool, meta: u128) -> [Field; 20] {
        let app = self.storage.rows.at(index * WIDTH + 1).read();
        let packed = self.storage.rows.at(index * WIDTH + 2).read();
        let sender = self.internal.sender(packed);
        let selector = ((meta >> 13) & 0xffffffff) as Field;
        let router = self.storage.inbound_router.read();
        let delivery = packed as u64;
        let method = comptime { FunctionSelector::from_signature("deliver_tree(u32,Field,Field,u32,[Field;17],u32,u32)") };
        let calldata = [method.to_field(), index as Field, app, sender, selector].concat(self.internal.row_bytes(index, meta))
            .concat([(delivery & 0xffffffff) as Field, (delivery >> 32) as Field]);
        if is_static {
            avm::call_static(MAX_GAS, MAX_GAS, router, calldata);
        } else {
            avm::call(MAX_GAS, MAX_GAS, router, calldata);
        }
        let success = avm::success_copy();
        let raw = avm::returndata_copy(0, avm::returndata_size());
        if success {
            assert(raw.len() == 17, "expected EEZ response buffer");
        } else if raw.len() >= 4 {
            // Discovery markers are control flow, never application failures.
            let tag = raw[1];
            if ((tag == 0x45455a06) | (tag == 0x45455a07)) & (raw[2] == self.storage.operation.read()) {
                avm::revert(raw);
            }
        }
        assert(raw.len() <= 18, "EEZ revert exceeds buffer");
        let mut outcome = [0; 20];
        outcome[0] = success as Field;
        outcome[1] = raw.len() as Field;
        for i in 0..18 {
            if i < raw.len() { outcome[i + 2] = raw[i]; }
        }
        outcome
    }

    #[internal("public")]
    fn verify_result(index: u32, meta: u128, outcome: [Field; 20]) {
        if (self.storage.probe.read() & 0x7fffffff) == index {
            let probe = [0x45455a07, self.storage.operation.read(), index as Field].concat(outcome);
            // AVM can report the original child revert instead of this
            // synthetic assertion. Simulation debug logs retain the probe.
            debug_log_format("EEZ discovery {}", probe);
            assert(false, probe);
        }
        assert(((meta >> 70) & 1) as Field == outcome[0], "Aztec EEZ call outcome changed");
        if ((meta >> 71) & 1) == 1 {
            assert(self.storage.rows.at(index * WIDTH + 19).read() == poseidon2_hash(outcome), "Aztec EEZ response changed");
        }
    }

    // Discard the Aztec writes of callbacks made by an Ethereum frame
    // that ultimately reverts, while still checking all callback outcomes.
    #[external("public")]
    fn reverting_callbacks(parent: u32) {
        assert(self.msg_sender() == self.address, "only EEZ router");
        self.internal.deliver_children(parent);
        assert(self.storage.cursor.read() == (self.internal.field_at(parent, 1) as u32) + 1, "unused EEZ callbacks");
        avm::revert([0x45455a09]);
    }

    #[external("public")]
    fn revert_span(parent: u32, end: u32, active: u32) {
        assert(self.msg_sender() == self.address, "only EEZ router");
        self.internal.walk_children(parent, end, active);
        assert(self.storage.cursor.read() == end, "unused rollback span");
        avm::revert([0x45455a09]);
    }

    #[internal("public")]
    fn check_rollback() {
        let ok = avm::success_copy();
        let raw = avm::returndata_copy(0, avm::returndata_size());
        if ok | (raw.len() != 1) { avm::revert(raw); }
        assert(raw[0] == 0x45455a09, "EEZ callback rollback failed");
    }

    // A caught AVM revert restores the router cursor. As in EEZ, static
    // and reverting candidates need not be consumed by a successful exit.
    #[internal("public")]
    fn finish_outgoing(parent: u32) {
        let mut index = self.storage.cursor.read();
        let count = self.storage.count.read();
        let previous = index;
        for _ in 0..MAX_ROWS {
            if index > count { break; }
            if (self.internal.field_at(index, 0) != parent as Field) |
                (self.internal.field_at(index, 2) != 0) |
                !self.internal.optional_reply(index) { break; }
            index = (self.internal.field_at(index, 1) as u32) + 1;
        }
        if index != previous { self.storage.cursor.write(index); }
    }

    // A read-only subtree cannot move an AVM storage cursor. Check its local
    // deliveries at the same state boundary, exposing only their own reply
    // rows. Every descendant is static, so these checks have no state effects.
    #[internal("public")]
    fn read_tree(first: u32) {
        let end = self.internal.field_at(first, 1) as u32;
        let focus = (self.storage.probe.read() & 0x7fffffff);
        if (focus >= first) & (focus <= end) {
            let meta = self.storage.rows.at(focus * WIDTH).read() as u128;
            assert(((meta >> 10) & 1) == 1, "invalid static probe");
            self.storage.static_scope.write(focus);
            let result = self.internal.deliver(focus, true, meta);
            self.internal.verify_result(focus, meta, result);
        } else {
            for i in 0..MAX_ROWS {
                let index = first + i;
                if index > end { break; }
                let meta = self.storage.rows.at(index * WIDTH).read() as u128;
                if ((meta >> 10) & 1) == 1 {
                    self.storage.static_scope.write(index);
                    let result = self.internal.deliver(index, true, meta);
                    self.internal.verify_result(index, meta, result);
                }
            }
        }
        self.storage.static_scope.write(0);
        self.storage.cursor.write(end + 1);
    }

    // Like the reference's static result accumulator, every callback in a
    // candidate must match its quoted success flag and raw return/revert
    // data. A mismatch selects no result but is not an application revert.
    // The self-call makes each speculative attempt explicit in the trace.
    #[external("public")]
    fn check_static_candidate(first: u32) -> bool {
        assert(self.msg_sender() == self.address, "only EEZ router");
        let end = self.internal.field_at(first, 1) as u32;
        let saved = self.storage.static_scope.read();
        let mut matches = true;
        for i in 0..MAX_ROWS {
            let index = first + i;
            if index > end { break; }
            let meta = self.storage.rows.at(index * WIDTH).read() as u128;
            if ((meta >> 10) & 1) == 1 {
                assert((((meta >> 11) & 1) == 1) & (((meta >> 71) & 1) == 1),
                    "missing static callback commitment");
                self.storage.static_scope.write(index);
                let observed = self.internal.deliver(index, true, meta);
                matches = matches & (self.storage.rows.at(index * WIDTH + 19).read() == poseidon2_hash(observed));
            }
        }
        self.storage.static_scope.write(saved);
        matches
    }

    #[internal("public")]
    fn select_static_candidate(index: u32, parent: u32, key: Field, after_write: Field, discovery: bool) -> u32 {
        let count = self.storage.count.read();
        let method = comptime { FunctionSelector::from_signature("check_static_candidate(u32)") };
        let mut selected = 0;
        for i in 0..MAX_ROWS {
            let candidate = i + 1;
            if candidate > count { break; }
            if (self.internal.field_at(candidate, 0) == parent as Field) &
                (self.internal.field_at(candidate, 2) == 0) & (self.internal.field_at(candidate, 3) == 1) &
                (self.internal.field_at(candidate, 11) == 0) & (self.internal.field_at(candidate, 12) == after_write) &
                (self.internal.key_at(candidate) == key) {
                if discovery & (self.internal.field_at(candidate, 4) == 0) {
                    // Earlier quotes have already been ruled out against
                    // live state. Run the focused probe for this new quote.
                    self.internal.read_tree(candidate);
                    selected = candidate;
                    break;
                }
                avm::call(MAX_GAS, MAX_GAS, self.address, [method.to_field(), candidate as Field]);
                let ok = avm::success_copy();
                let raw = avm::returndata_copy(0, avm::returndata_size());
                if !ok { avm::revert(raw); }
                assert(raw.len() == 1, "invalid static candidate check");
                if raw[0] == 1 { selected = candidate; break; }
            }
        }
        if selected != 0 {
            // A discovery retry can reach a new occurrence after the proxy
            // restores its cursor. During settlement the planned position
            // advances independently of the candidate that was selected.
            let consumed = if discovery & (selected > index) { selected } else { index };
            self.storage.cursor.write((self.internal.field_at(consumed, 1) as u32) + 1);
        }
        selected
    }

    #[external("public")]
    fn resolve(source: AztecAddress, target: Field, selector: u32, args: [Field; 17], is_static: bool) -> (bool, [Field; 17], u32, u64) {
        let id = self.storage.operation.read();
        assert((target != 0) & (id != 0) & (target == self.storage.destinations.at(self.msg_sender()).read()),
            "unexpected proxy or operation");
        // Match EEZL2's hash point in both modes. Validate the proxy and
        // read the policy first, then sample L2 followed by DA immediately
        // before forming the key. No value transfer occurs in this adapter.
        let observed = (self.storage.probe.read() >> 31) == 1;
        let call_gas = if observed {
            let l2 = self.context.l2_gas_left();
            let da = self.context.da_gas_left();
            (l2 as u64) | ((da as u64) << 32)
        } else { 0 };
        let call = [source.to_field(), target, selector as Field].concat(args);
        let key = poseidon2_hash([is_static as Field + 2 * call_gas as Field].concat(call));
        let read_only = avm::is_static_call();
        let parent = if read_only { self.storage.static_scope.read() } else { self.storage.scope.read() };
        if observed { debug_log_format("EEZ gas {}", [id, parent as Field, call_gas as Field]); }
        if read_only {
            assert(is_static, "mutable reply inside static Aztec scope");
            assert(parent > 0, "missing static EEZ scope");
            let end = self.internal.field_at(parent, 1) as u32;
            let mut match_index = 0;
            for j in 0..MAX_ROWS {
                let index = parent + 1 + j;
                if index > end { break; }
                if (match_index == 0) & (self.internal.field_at(index, 0) == parent as Field) &
                    (self.internal.key_at(index) == key) { match_index = index; }
            }
            if match_index == 0 {
                let probe = [0x45455a06, id, parent as Field, 1].concat(call);
                debug_log_format("EEZ discovery {}", probe);
                assert(false, probe);
            }
            assert(self.internal.field_at(match_index, 4) == 1, "unquoted static reply");
            (self.internal.field_at(match_index, 8) == 1, self.internal.bytes_at(match_index), match_index, call_gas)
        } else {
            // Skipping stale plan rows must not move the live lookup window.
            // AVM rolls this position back together with the enclosing writes.
            let after_write = self.storage.mutable_position.read() as Field;
            let mut index = self.storage.cursor.read();
            let mut known = false;
            for _ in 0..MAX_ROWS {
                if index > self.storage.count.read() { break; }
                if (self.internal.field_at(index, 0) != parent as Field) |
                    (self.internal.field_at(index, 2) != 0) { break; }
                let in_window = !is_static | (self.internal.field_at(index, 12) == after_write);
                if in_window & (self.internal.field_at(index, 11) == 0) & (self.internal.key_at(index) == key) {
                    known = true;
                    break;
                }
                if !self.internal.optional_reply(index) { break; }
                index = (self.internal.field_at(index, 1) as u32) + 1;
            }
            if !known {
                let probe = [0x45455a06, id, parent as Field, is_static as Field].concat(call);
                debug_log_format("EEZ discovery {}", probe);
                assert(false, probe);
            }
            let mut selected = index;
            if is_static {
                if self.internal.field_at(index, 13) == 1 {
                    let discovery = self.internal.field_at(index, 14) == 1;
                    selected = self.internal.select_static_candidate(index, parent, key, after_write, discovery);
                    if (selected == 0) & discovery {
                        let probe = [0x45455a06, id, parent as Field, 1].concat(call);
                        debug_log_format("EEZ discovery {}", probe);
                        assert(false, probe);
                    }
                    assert(selected != 0, "no matching static EEZ candidate");
                } else {
                    self.internal.read_tree(index);
                }
            } else {
                self.storage.cursor.write(index + 1);
                if self.internal.field_at(index, 8) == 1 {
                    self.internal.deliver_children(index);
                    self.storage.mutable_position.write(index);
                } else if (self.internal.field_at(index, 1) as u32) > index {
                    let method = comptime { FunctionSelector::from_signature("reverting_callbacks(u32)") };
                    avm::call(MAX_GAS, MAX_GAS, self.address, [method.to_field(), index as Field]);
                    self.internal.check_rollback();
                    self.storage.cursor.write((self.internal.field_at(index, 1) as u32) + 1);
                }
                assert(self.internal.field_at(index, 4) == 1, "unquoted Ethereum reply");
            }
            (self.internal.field_at(selected, 8) == 1, self.internal.bytes_at(selected), selected, call_gas)
        }
    }

    #[internal("public")]
    fn optional_reply(index: u32) -> bool {
        // These rows can remain unconsumed after a caught revert. The
        // block candidate must independently account for actual calls.
        (self.internal.field_at(index, 10) != 0) | (self.internal.field_at(index, 8) == 0) |
            (self.internal.field_at(index, 3) == 1) | (self.internal.field_at(index, 11) == 1)
    }
}
