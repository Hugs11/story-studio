//! XXTEA as used by Lunii storytellers before V3 and by STUdio packs: key
//! words big-endian, data words little-endian, `1 + 52 / n` rounds, applied to
//! at most the first 512 bytes (128 words) of a file. Buffers shorter than two
//! words are stored as is.

/// Common key (hardcoded in STUdio): story indexes and media prefixes.
const COMMON_KEY: [u8; 16] = [
    0x91, 0xbd, 0x7a, 0x0a, 0xa7, 0x54, 0x40, 0xa9, 0xbb, 0xd4, 0x9d, 0x6c, 0xe0, 0xdc, 0xc0, 0xe3,
];
const DELTA: u32 = 0x9e3779b9;

pub(crate) fn common_key() -> [u32; 4] {
    key_from_be(&COMMON_KEY)
}

pub(crate) fn key_from_be(bytes: &[u8; 16]) -> [u32; 4] {
    std::array::from_fn(|i| u32::from_be_bytes(bytes[i * 4..i * 4 + 4].try_into().unwrap()))
}

pub(crate) fn key_from_le(bytes: &[u8; 16]) -> [u32; 4] {
    std::array::from_fn(|i| u32::from_le_bytes(bytes[i * 4..i * 4 + 4].try_into().unwrap()))
}

fn mx(k: &[u32; 4], e: usize, p: usize, y: u32, z: u32, sum: u32) -> u32 {
    ((z >> 5 ^ y << 2).wrapping_add(y >> 3 ^ z << 4)) ^ ((sum ^ y).wrapping_add(k[(p & 3) ^ e] ^ z))
}

fn decipher_words(v: &mut [u32], k: &[u32; 4]) {
    let n = v.len();
    if n < 2 {
        return;
    }
    let rounds = 1u32 + 52 / n as u32;
    let mut sum = rounds.wrapping_mul(DELTA);
    let mut y = v[0];
    for _ in 0..rounds {
        let e = ((sum >> 2) & 3) as usize;
        for p in (1..n).rev() {
            let z = v[p - 1];
            v[p] = v[p].wrapping_sub(mx(k, e, p, y, z, sum));
            y = v[p];
        }
        let z = v[n - 1];
        v[0] = v[0].wrapping_sub(mx(k, e, 0, y, z, sum));
        y = v[0];
        sum = sum.wrapping_sub(DELTA);
    }
}

fn encipher_words(v: &mut [u32], k: &[u32; 4]) {
    let n = v.len();
    if n < 2 {
        return;
    }
    let rounds = 1u32 + 52 / n as u32;
    let mut sum = 0u32;
    let mut z = v[n - 1];
    for _ in 0..rounds {
        sum = sum.wrapping_add(DELTA);
        let e = ((sum >> 2) & 3) as usize;
        for p in 0..n {
            let y = v[(p + 1) % n];
            v[p] = v[p].wrapping_add(mx(k, e, p, y, z, sum));
            z = v[p];
        }
    }
}

fn prefix(data: &[u8], k: &[u32; 4], words: fn(&mut [u32], &[u32; 4])) -> Vec<u8> {
    let n = (data.len() / 4).min(128);
    let mut result = data.to_vec();
    if n < 2 {
        return result;
    }
    let mut v: Vec<u32> = (0..n)
        .map(|i| u32::from_le_bytes(data[i * 4..i * 4 + 4].try_into().unwrap()))
        .collect();
    words(&mut v, k);
    for (i, value) in v.iter().enumerate() {
        result[i * 4..i * 4 + 4].copy_from_slice(&value.to_le_bytes());
    }
    result
}

/// Deciphers `min(128, len / 4)` words; the rest is unchanged.
pub(crate) fn decipher_prefix(data: &[u8], k: &[u32; 4]) -> Vec<u8> {
    prefix(data, k, decipher_words)
}

/// Inverse of [`decipher_prefix`], same length.
pub(crate) fn encipher_prefix(data: &[u8], k: &[u32; 4]) -> Vec<u8> {
    prefix(data, k, encipher_words)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefix_roundtrip_keeps_length_and_tail() {
        let key = common_key();
        for len in [0, 4, 7, 8, 12, 48, 64, 511, 512, 513, 2000] {
            let data: Vec<u8> = (0..len).map(|i| (i * 7 + 3) as u8).collect();
            let enciphered = encipher_prefix(&data, &key);
            assert_eq!(enciphered.len(), len);
            if len >= 8 {
                assert_ne!(enciphered[..8], data[..8]);
            } else {
                assert_eq!(enciphered, data);
            }
            assert_eq!(
                enciphered[len.min(512) / 4 * 4..],
                data[len.min(512) / 4 * 4..]
            );
            assert_eq!(decipher_prefix(&enciphered, &key), data);
        }
    }

    #[test]
    fn key_byte_orders_differ() {
        let bytes: [u8; 16] = std::array::from_fn(|i| i as u8);
        assert_eq!(key_from_be(&bytes)[0], 0x0001_0203);
        assert_eq!(key_from_le(&bytes)[0], 0x0302_0100);
    }
}
