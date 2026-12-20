// Read a complete 32-byte Solidity ABI word without reducing it modulo Fr.
// Index zero is the first word after the selector. A wide word starts at
// offset i in chunk i because each preceding 32-byte word spans 31+1 bytes.
pub fn abi_word(buffer: [Field; 17], index: u32) -> (u128, u128) {
    let size = buffer[0] as u32;
    assert((size as Field == buffer[0]) & (size <= 496) & (index < size / 32), "invalid EEZ word");
    if size <= 256 {
        let hi = buffer[1 + index * 2];
        let lo = buffer[2 + index * 2];
        assert((hi as u128 as Field == hi) & (lo as u128 as Field == lo), "invalid EEZ limb");
        (hi as u128, lo as u128)
    } else {
        let left: [u8; 31] = buffer[index + 1].to_be_bytes();
        let right: [u8; 31] = buffer[index + 2].to_be_bytes();
        let mut hi: u128 = 0;
        let mut lo: u128 = 0;
        for j in 0..16 {
            hi = (hi << 8) | left[index + j] as u128;
            let offset = index + 16 + j;
            let byte = if offset < 31 { left[offset] } else { right[offset - 31] };
            lo = (lo << 8) | byte as u128;
        }
        (hi, lo)
    }
}
