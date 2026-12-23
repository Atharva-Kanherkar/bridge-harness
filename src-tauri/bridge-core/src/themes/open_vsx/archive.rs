//! Reads single files out of a VS Code extension package, never to disk and
//! without trusting what the package says about itself. Every entry is checked
//! before the first one is read: one unsafe entry refuses the package.

use std::io::{Cursor, Read};

use zip::ZipArchive;

pub const MAX_ENTRIES: usize = 5_000;
pub const MAX_UNPACKED: u64 = 100 * 1024 * 1024;
pub const MAX_RATIO: u64 = 200;
const MAX_NAME: usize = 1_024;

/// Why a package was not read, as a sentence for the person.
pub type Refused = &'static str;

const BROKEN: Refused = "That theme package is damaged.";

pub struct Archive<'a>(ZipArchive<Cursor<&'a [u8]>>);

/// A plain path inside the package.
fn safe_name(name: &[u8]) -> bool {
    std::str::from_utf8(name).is_ok_and(|name| {
        !name.is_empty() && name.len() <= MAX_NAME && !name.starts_with('/') && !name.contains(['\\', '\0', ':']) && !name.split('/').any(|part| part == "..")
    })
}

impl<'a> Archive<'a> {
    pub fn open(bytes: &'a [u8]) -> Result<Self, Refused> {
        let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(|_| BROKEN)?;
        if archive.len() > MAX_ENTRIES {
            return Err("That theme package has too many files.");
        }
        let mut unpacked: u64 = 0;
        for index in 0..archive.len() {
            let entry = archive.by_index_raw(index).map_err(|_| BROKEN)?;
            if !safe_name(entry.name_raw()) || entry.is_symlink() {
                return Err("That theme package has a file that points outside it.");
            }
            if entry.encrypted() {
                return Err("That theme package is encrypted.");
            }
            unpacked = unpacked.saturating_add(entry.size());
            if unpacked > MAX_UNPACKED {
                return Err("That theme package is too large when unpacked.");
            }
            if entry.size() > entry.compressed_size().saturating_mul(MAX_RATIO) {
                return Err("That theme package has a file that is packed far too tightly to be safe.");
            }
        }
        Ok(Self(archive))
    }

    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.0.file_names()
    }

    /// One file, if it is `limit` bytes or smaller. What is really unpacked is
    /// counted, not what the package says.
    pub fn read(&mut self, name: &str, limit: u64) -> Result<Vec<u8>, Refused> {
        let entry = self.0.by_name(name).map_err(|_| "A theme file is missing from that package.")?;
        let mut content = Vec::new();
        entry.take(limit + 1).read_to_end(&mut content).map_err(|_| BROKEN)?;
        if content.len() as u64 > limit {
            return Err("A theme file in that package is too large.");
        }
        Ok(content)
    }
}
