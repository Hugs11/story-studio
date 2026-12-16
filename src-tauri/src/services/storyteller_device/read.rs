use super::*;
use std::io::Read;

pub(super) fn metadata(root: &Path) -> Result<Metadata> {
    Ok(metadata_inner(root).unwrap_or_else(|error| Metadata {
        version: 0,
        firmware: None,
        serial: None,
        read_only: Some(error),
    }))
}
fn metadata_inner(root: &Path) -> Result<Metadata> {
    let path = root.join(".md");
    safe(&path, false)?;
    let mut file = fs::File::open(path)?;
    metadata_file(&mut file)
}
fn metadata_file(file: &mut fs::File) -> Result<Metadata> {
    let size = file.metadata()?.len();
    // Only the public prefix; never read offsets 40.. or crypto blocks.
    // Transport performs its own safety/size check: see read_cipher_material.
    let mut prefix = [0; 40];
    let mut m = Metadata {
        version: 0,
        firmware: None,
        serial: None,
        read_only: Some(Error::InvalidMetadata),
    };
    if size < 2 {
        return Ok(m);
    }
    file.read_exact(&mut prefix[..2])?;
    m.version = u16::from_le_bytes(prefix[..2].try_into().unwrap());
    if V2_METADATA_VERSIONS.contains(&m.version) {
        return v2_metadata(file, size, m);
    }
    if !matches!(m.version, 6 | 7) {
        m.read_only = Some(Error::UnknownFormat);
        return Ok(m);
    }
    if size != if m.version == 6 { 112 } else { 128 } {
        m.read_only = Some(Error::MetadataSize);
        return Ok(m);
    }
    file.read_exact(&mut prefix[2..])?;
    let Some(end) = prefix[2..26].iter().position(|b| *b == 0) else {
        return Ok(m);
    };
    let firmware = &prefix[2..2 + end];
    let parts: Vec<_> = firmware.split(|b| *b == b'.').collect();
    if parts.len() != 3
        || parts
            .iter()
            .any(|s| s.is_empty() || !s.iter().all(u8::is_ascii_digit))
        || !prefix[26..40].iter().all(u8::is_ascii_digit)
    {
        return Ok(m);
    }
    m.firmware = Some(String::from_utf8(firmware.to_vec()).unwrap());
    m.serial = Some(String::from_utf8(prefix[26..40].to_vec()).unwrap());
    m.read_only = None;
    Ok(m)
}
/// Lunii V1/V2 share the 512-byte `.md` layout for versions 1 through 5,
/// including V1 USB IDs 0x0c45:0x6820 and 0x0c45:0x6840 (Lunii.QT).
const V2_METADATA_VERSIONS: std::ops::RangeInclusive<u16> = 1..=5;
const V2_METADATA_SIZE: u64 = 512;
/// Public V2 fields only: firmware major/minor as u16 LE at 6 and 8, serial as
/// 8 BCD bytes at 10. Read as hex they give the printed number once leading
/// zeros are trimmed (checked on a real device; reading them as a big-endian
/// integer does not). The device key block at 0x100 is never read here: only
/// writing reads it (`read_v2_material`).
fn v2_metadata(file: &mut fs::File, size: u64, mut m: Metadata) -> Result<Metadata> {
    if size != V2_METADATA_SIZE {
        m.read_only = Some(Error::MetadataSize);
        return Ok(m);
    }
    // Offsets 2..18 of the file.
    let mut fields = [0; 16];
    file.read_exact(&mut fields)?;
    let major = u16::from_le_bytes([fields[4], fields[5]]);
    let minor = u16::from_le_bytes([fields[6], fields[7]]);
    let serial = &fields[8..16];
    if major > 99
        || minor > 999
        || serial.iter().any(|b| b >> 4 > 9 || b & 0x0F > 9)
        || serial.iter().all(|b| *b == 0)
    {
        return Ok(m);
    }
    let digits: String = serial.iter().map(|b| format!("{b:02x}")).collect();
    m.firmware = Some(format!("{major}.{minor}"));
    m.serial = Some(format!("{:0>14}", digits.trim_start_matches('0')));
    m.read_only = None;
    Ok(m)
}
impl Metadata {
    /// Public fields only, never the key block. Unreadable metadata is not V2.
    pub(crate) fn read_public(root: &Path) -> Result<Self> {
        metadata(root)
    }
    /// A recognized Lunii V1/V2 (valid `.md` v1..v5): its stories are read with the
    /// public common key (no device key, no `bt`) and written with the XXTEA
    /// transport (`DeviceCipher::for_writing`).
    pub(crate) fn is_v2(&self) -> bool {
        V2_METADATA_VERSIONS.contains(&self.version) && self.read_only.is_none()
    }
}
pub(super) fn playlist(root: &Path) -> Result<Vec<Uuid>> {
    playlist_file(&root.join(".pi"))
}
pub(super) fn playlist_file(path: &Path) -> Result<Vec<Uuid>> {
    let bytes = playlist_bytes(path)?;
    if bytes.len() % 16 != 0 {
        return Err(Error::InvalidPlaylist);
    }
    validate_entries(&bytes)
}
pub(super) fn playlist_bytes(path: &Path) -> Result<Vec<u8>> {
    safe(path, false)?;
    if fs::metadata(path)?.len() > 16 * 100_000 {
        return Err(Error::PlaylistTooLarge);
    }
    // Bound the read even if the file grows after metadata was checked.
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(16 * 100_000 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > 16 * 100_000 {
        return Err(Error::PlaylistTooLarge);
    }
    Ok(bytes)
}
fn validate_entries(bytes: &[u8]) -> Result<Vec<Uuid>> {
    let list: Vec<_> = bytes
        .chunks_exact(16)
        .map(|b| Uuid::from_slice(b).unwrap())
        .collect();
    let mut suffixes = std::collections::HashSet::new();
    for id in &list {
        if id.is_nil() {
            return Err(Error::InvalidPlaylist);
        }
        if !suffixes.insert(folder(*id)) {
            return Err(Error::SuffixCollision);
        }
    }
    Ok(list)
}
/// Repair must distinguish an unavailable inventory from absent story folders.
pub(super) fn require_content(root: &Path) -> Result<()> {
    let check = || -> Result<()> {
        let content = root.join(".content");
        safe(&content, true)?;
        for entry in fs::read_dir(content)? {
            entry?;
        }
        Ok(())
    };
    check().map_err(|_| Error::ContentUnavailable)
}
pub(super) fn directory_present(root: &Path, id: Uuid) -> Result<bool> {
    let content = root.join(".content");
    match content.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
        Ok(_) => safe(&content, true)?,
    }
    let path = content.join(folder(id));
    match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
        Ok(_) => safe(&path, true).map(|_| true),
    }
}
pub(super) fn has_missing_folders(root: &Path, list: &[Uuid]) -> Result<bool> {
    for id in list {
        if !directory_present(root, *id)? {
            return Ok(true);
        }
    }
    Ok(false)
}
pub(super) fn complete(path: &Path, version: u16) -> bool {
    check_complete(path, version, false).unwrap_or(false)
}
/// Mirror only: its recursive scan just validated every entry under the mutation lock.
pub(super) fn complete_scanned(path: &Path, version: u16) -> bool {
    check_complete(path, version, true).unwrap_or(false)
}
#[cfg(test)]
thread_local! {
    /// Test injection: the next completeness read of this folder fails (IO).
    pub(super) static FAIL_COMPLETE_READ: std::cell::RefCell<Option<PathBuf>> =
        const { std::cell::RefCell::new(None) };
}
pub(super) fn check_complete(path: &Path, version: u16, scanned: bool) -> Result<bool> {
    check_complete_with(path, version, scanned, false)
}
/// Three outcomes for an irreversible decision: `Ok(true)` complete,
/// `Ok(false)` structurally incomplete (missing entry, invalid layout) and
/// `Err` a read error (locked file, unplug) that must stay retryable.
pub(super) fn complete_or_read_error(path: &Path, version: u16) -> Result<bool> {
    match check_complete_with(path, version, false, true) {
        Ok(complete) => Ok(complete),
        Err(Error::UnsafePath | Error::IncompleteStory | Error::Verification) => Ok(false),
        Err(error) => Err(error),
    }
}
fn check_complete_with(path: &Path, version: u16, scanned: bool, strict: bool) -> Result<bool> {
    #[cfg(test)]
    if FAIL_COMPLETE_READ.with(|p| p.borrow().as_deref() == Some(path)) {
        FAIL_COMPLETE_READ.with(|p| p.borrow_mut().take());
        return Err(Error::Io);
    }
    // Strict: a missing entry is structural incompleteness, not a read error.
    let io = move |error: std::io::Error| {
        if strict && error.kind() == std::io::ErrorKind::NotFound {
            Error::IncompleteStory
        } else {
            Error::Io
        }
    };
    let present = move |path: &Path| -> Result<()> {
        if strict {
            fs::symlink_metadata(path).map_err(io)?;
        }
        Ok(())
    };
    for name in ["ni", "li", "ri", "si", "bt"] {
        if scanned {
            if !fs::metadata(path.join(name)).map_err(io)?.is_file() {
                return Ok(false);
            }
        } else {
            present(&path.join(name))?;
            safe(&path.join(name), false)?;
        }
    }
    let ni_path = path.join("ni");
    let len = fs::metadata(&ni_path).map_err(io)?.len();
    if !(512..=512 + 44 * 100_000).contains(&len) {
        return Ok(false);
    }
    let ni = fs::read(ni_path).map_err(io)?;
    let u32_at = |offset| u32::from_le_bytes(ni[offset..offset + 4].try_into().unwrap());
    let nodes = u32_at(12) as usize;
    if ni[0..2] != [1, 0]
        || u32_at(4) != 512
        || u32_at(8) != 44
        || nodes == 0
        || ni.len() != 512 + nodes * 44
    {
        return Ok(false);
    }
    // E6c: factory=0 is a valid story too; provenance is resolved from the
    // UUID, never this flag. This completeness check is shared by inspection
    // and every device operation.
    // ni is clear even when ri/si are encrypted. Use both counts and node
    // references; tolerate the observed sound-count undercount of one (§7.9).
    for (offset, media, field) in [(16, "rf", 0), (20, "sf", 4)] {
        let count = u32_at(offset);
        if count > 100_000 {
            return Ok(false);
        }
        let mut required = count;
        for node in ni[512..].chunks_exact(44) {
            let index = i32::from_le_bytes(node[field..field + 4].try_into().unwrap());
            if index < -1 {
                return Ok(false);
            }
            if index >= 0 {
                let end = index as u32 + 1;
                if end > count + u32::from(media == "sf") {
                    return Ok(false);
                }
                required = required.max(end);
            }
        }
        if required > 100_000 {
            return Ok(false);
        }
        let directory = path.join(media).join("000");
        if required == 0 && !directory.try_exists().map_err(io)? {
            continue;
        }
        present(&directory)?;
        if !scanned {
            safe(&directory, true)?;
        }
        let mut names = std::collections::HashSet::new();
        for entry in fs::read_dir(&directory).map_err(io)? {
            let entry = entry.map_err(io)?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if valid_media_name(&name) {
                if scanned {
                    if !entry.file_type().map_err(io)?.is_file() {
                        return Ok(false);
                    }
                } else {
                    safe(&entry.path(), false)?;
                }
                names.insert(name);
            }
        }
        if names.len() < required as usize {
            return Ok(false);
        }
        // Resolve exact paths only for recognizably clear indexes. For opaque
        // indexes ni provides counts/references, never encrypted media names;
        // completeness then means structural completeness, not crypto validity.
        let index_path = path.join(if media == "rf" { "ri" } else { "si" });
        if fs::metadata(&index_path).map_err(io)?.len() > 12 * 100_000 + 16 {
            return Ok(false);
        }
        let bytes = fs::read(index_path).map_err(io)?;
        let expected = required as usize * 12;
        if expected > 0 && bytes.starts_with(b"000\\") {
            if bytes.len() < expected {
                return Ok(false);
            }
            for record in bytes[..expected].chunks_exact(12) {
                if &record[..4] != b"000\\" {
                    return Ok(false);
                }
                let name = std::str::from_utf8(&record[4..]).map_err(|_| Error::IncompleteStory)?;
                if !valid_media_name(name) || !names.contains(name) {
                    return Ok(false);
                }
            }
        }
    }
    let bt_len = fs::metadata(path.join("bt")).map_err(io)?.len();
    Ok(match version {
        v if V2_METADATA_VERSIONS.contains(&v) => {
            let expected = fs::metadata(path.join("ri")).map_err(io)?.len().min(64);
            expected >= 8 && bt_len == expected
        }
        6 | 7 => bt_len == 32,
        _ => true,
    })
}

pub(super) fn hidden(root: &Path) -> Result<Vec<Uuid>> {
    let visible = playlist(root)?;
    Ok(state::normalized(root, &visible)
        .hidden
        .iter()
        .filter_map(|h| Uuid::parse_str(&h.uuid).ok())
        .collect())
}

pub(super) fn temporaries(root: &Path) -> Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if entry.file_name().to_str().is_some_and(|n| {
            n.strip_prefix(".story-studio-pi-")
                .is_some_and(|id| Uuid::parse_str(id).is_ok())
        }) {
            paths.push(entry.path());
        }
    }
    paths.sort();
    Ok(paths)
}
pub(super) fn recovery(root: &Path) -> Result<Option<RecoveryState>> {
    let temps = temporaries(root)?;
    Ok(if temps.is_empty() {
        None
    } else if root.join(".pi").symlink_metadata().is_ok() {
        if playlist(root).is_ok_and(|list| {
            temps
                .iter()
                .all(|p| playlist_file(p).is_ok_and(|v| v == list))
        }) {
            Some(RecoveryState::ResidueDiskCheckRecommended)
        } else {
            Some(RecoveryState::PlaylistAndTemporary)
        }
    } else {
        Some(RecoveryState::MissingPlaylist)
    })
}

/// Ephemeral transport tuple: deliberately no Debug or serialization wrapper.
type CipherMaterial = (Metadata, [u8; 16], [u8; 16], [u8; 32], [u8; 32]);
/// Lunii V2 counterpart: device key words and key block fingerprint.
type V2Material = (Metadata, [u32; 4], [u8; 32]);

/// Explicit opt-in to transport material; ordinary inspection never reads it.
impl Metadata {
    pub(crate) fn read_cipher_material(root: &Path) -> Result<CipherMaterial> {
        let _guard = platform::access_guard();
        use std::io::{Seek, SeekFrom};
        let path = root.join(".md");
        safe(&path, false)?;
        let mut file = fs::File::open(path)?;
        // Public metadata and secrets come from the same opened descriptor.
        let metadata = metadata_file(&mut file)?;
        if let Some(error) = metadata.read_only {
            return Err(error);
        }
        // A V2 has no AES material: its transport is `read_v2_material`.
        if metadata.is_v2() {
            return Err(Error::UnsupportedModel);
        }
        let expected = if metadata.version == 6 { 112 } else { 128 };
        if file.metadata()?.len() != expected {
            return Err(Error::MetadataSize);
        }
        file.seek(SeekFrom::Start(64))?;
        let mut block = [0; 32];
        file.read_exact(&mut block)?;
        let serial = metadata.serial().ok_or(Error::InvalidMetadata)?.as_bytes();
        let (mut key, mut iv) = Self::legacy_material(serial);
        let bt = if metadata.version == 6 {
            block
        } else {
            key.copy_from_slice(&block[..16]);
            iv.copy_from_slice(&block[16..]);
            let mut bt = [0; 32];
            bt[..14].copy_from_slice(serial);
            bt[24..].copy_from_slice(&serial[..8]);
            bt
        };
        for bytes in [&mut key, &mut iv] {
            for word in bytes.chunks_exact_mut(4) {
                word.reverse();
            }
        }
        use sha2::{Digest, Sha256};
        let fingerprint = Sha256::digest(block).into();
        Ok((metadata, key, iv, bt, fingerprint))
    }
    /// Writing to a Lunii V1/V2: its device key is the `.md` block at 0x100
    /// deciphered with the common key, halves swapped, read as little-endian
    /// words. The key block fingerprint lets a staged story check it still
    /// targets this device.
    pub(crate) fn read_v2_material(root: &Path) -> Result<V2Material> {
        let _guard = platform::access_guard();
        use std::io::{Seek, SeekFrom};
        let path = root.join(".md");
        safe(&path, false)?;
        let mut file = fs::File::open(path)?;
        let metadata = metadata_file(&mut file)?;
        if !metadata.is_v2() {
            return Err(metadata.read_only.unwrap_or(Error::UnknownFormat));
        }
        file.seek(SeekFrom::Start(0x100))?;
        let mut block = [0; 0x100];
        file.read_exact(&mut block)?;
        let plain =
            crate::support::xxtea::decipher_prefix(&block, &crate::support::xxtea::common_key());
        let mut key = [0; 16];
        key[..8].copy_from_slice(&plain[8..16]);
        key[8..].copy_from_slice(&plain[..8]);
        use sha2::{Digest, Sha256};
        let fingerprint = Sha256::digest(block).into();
        Ok((
            metadata,
            crate::support::xxtea::key_from_le(&key),
            fingerprint,
        ))
    }
    /// Raw v6 ingredients; the transport performs the common word reversal.
    pub(crate) fn legacy_material(serial: &[u8]) -> ([u8; 16], [u8; 16]) {
        let mut key = [0; 16];
        key[..14].copy_from_slice(serial);
        let mut iv = [0; 16];
        iv[8..].copy_from_slice(&serial[..8]);
        (key, iv)
    }
}
