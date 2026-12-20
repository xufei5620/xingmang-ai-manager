//! Decode only the contents of the pinned tarball, into a new private root.
//! npm is invoked through bin/node and its JS entry, never a link or a shell
//! shim from the archive. Preserve regular files, never materialize links.
use super::{BLOCK, CHANGED, File, Package, Read, Result, SAVE, Write, running, tools};
use crate::unpack::{Kind, Names, Source, invalid_path_field, valid_component};
use flate2::bufread::GzDecoder;
use sha2::{Digest, Sha256};
use std::{
    fs::OpenOptions,
    io::{self, BufRead, BufReader},
    path::Path,
    sync::atomic::AtomicBool,
};
use tar::EntryType;

pub(super) const EXPANDED: u64 = 512 * 1024 * 1024;
pub(super) const ENTRIES: usize = 16384;
const BAD: &str = "Node.js 压缩包内容不完整或不符合当前平台的布局。";
const NODE: &str = "bin/node";
const NPM: &str = "lib/node_modules/npm/bin/npm-cli.js";
const MANIFEST: &str = "lib/node_modules/npm/package.json";
const PATH_LIMIT: usize = 1024;

// Hash the exact stream from which we create files, not an earlier snapshot.
struct Reader<R> {
    inner: R,
    bytes: u64,
    hash: Sha256,
}

impl<R: Read> Read for Reader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buffer)?;
        self.bytes += n as u64;
        self.hash.update(&buffer[..n]);
        Ok(n)
    }
}

fn name(raw: &[u8]) -> Result<&str> {
    if raw.len() > PATH_LIMIT || invalid_path_field(raw) {
        return Err(BAD);
    }
    std::str::from_utf8(raw.split(|b| *b == 0).next().unwrap_or_default()).map_err(|_| BAD)
}

fn relative<'a>(raw: &'a [u8], top: &str, directory: bool) -> Result<&'a str> {
    let path = name(raw)?;
    let path = if directory {
        path.strip_suffix('/').unwrap_or(path)
    } else {
        path
    };
    if directory && path == top {
        return Ok("");
    }
    let rel = path
        .strip_prefix(top)
        .and_then(|s| s.strip_prefix('/'))
        .ok_or(BAD)?;
    if rel.split('/').count() > 24 || !rel.split('/').all(valid_component) {
        return Err(BAD);
    }
    Ok(rel)
}

fn internal_link(path: &str, raw: &[u8]) -> Result<()> {
    let mut depth = path.split('/').count() - 1;
    for part in name(raw)?.split('/') {
        match part {
            ".." if depth > 0 => depth -= 1,
            "." => {}
            component if valid_component(component) => depth += 1,
            _ => return Err(BAD),
        }
    }
    Ok(())
}

pub(super) fn extract(
    source: &mut File,
    package: &Package,
    expected: u64,
    root: &Path,
    top: &str,
    cancel: &AtomicBool,
) -> Result<[u8; 32]> {
    let mut source = Reader {
        inner: Source(source.take(expected + 1), cancel),
        bytes: 0,
        hash: Sha256::new(),
    };
    let mut gzip = GzDecoder::new(BufReader::with_capacity(BLOCK, &mut source));
    let mut archive = tar::Archive::new(&mut gzip);
    let mut files = Names::default();
    let mut left = EXPANDED;
    let mut buffer = vec![0; BLOCK];
    let mut long_path = None;
    let mut long_link = None;
    let mut node = None;
    for (i, item) in archive.entries().map_err(|_| BAD)?.raw(true).enumerate() {
        running(cancel)?;
        if i >= ENTRIES {
            return Err(BAD);
        }
        let mut item = item.map_err(|_| BAD)?;
        let ty = item.header().entry_type();
        let size = item.size();
        if size > left {
            return Err(BAD);
        }
        left -= size;
        if ty == EntryType::new(b'L') || ty == EntryType::new(b'K') {
            let slot = if ty == EntryType::new(b'L') {
                &mut long_path
            } else {
                &mut long_link
            };
            if slot.is_some() || !(1..=PATH_LIMIT as u64).contains(&size) {
                return Err(BAD);
            }
            let mut text = vec![0; size as usize];
            item.read_exact(&mut text).map_err(|_| BAD)?;
            if text.last() != Some(&0) {
                return Err(BAD);
            }
            *slot = Some(text);
            continue;
        }
        let header = item.header();
        let raw = header.as_old();
        if invalid_path_field(&raw.name)
            || header
                .as_ustar()
                .is_some_and(|u| invalid_path_field(&u.prefix))
        {
            return Err(BAD);
        }
        let path = long_path.take();
        let short = header.path_bytes().into_owned();
        let relative = relative(path.as_deref().unwrap_or(&short), top, ty.is_dir())?;
        let link = long_link.take();
        if matches!(relative, NODE | NPM | MANIFEST) && (!ty.is_file() || size == 0) {
            return Err(BAD);
        }
        if ty == EntryType::new(b'2') && size == 0 {
            internal_link(relative, link.as_deref().unwrap_or(&raw.linkname))?;
            files.reserve(root, relative, Kind::File)?;
            continue;
        }
        if link.is_some() || raw.linkname.iter().any(|b| *b != 0) {
            return Err(BAD);
        }
        if ty.is_dir() && size == 0 {
            files.reserve(root, relative, Kind::Directory)?;
            continue;
        }
        if !ty.is_file() {
            return Err(BAD);
        }
        files.reserve(root, relative, Kind::File)?;
        let path = root.join(relative);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut output = options.open(&path).map_err(|_| SAVE)?;
        let mut hash = (relative == NODE).then(Sha256::new);
        let mut remaining = size;
        while remaining > 0 {
            running(cancel)?;
            let length = remaining.min(BLOCK as u64) as usize;
            let chunk = &mut buffer[..length];
            item.read_exact(chunk).map_err(|_| BAD)?;
            output.write_all(chunk).map_err(|_| SAVE)?;
            if let Some(hasher) = &mut hash {
                hasher.update(chunk);
            }
            remaining -= length as u64;
        }
        if let Some(hash) = hash {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                output
                    .set_permissions(std::fs::Permissions::from_mode(0o700))
                    .map_err(|_| SAVE)?;
            }
            node = Some(hash.finalize().into());
        }
        tools::same_file(&path, &output)?;
    }
    if long_path.is_some()
        || long_link.is_some()
        || !files.contains(NPM, true)
        || !files.contains(MANIFEST, true)
    {
        return Err(BAD);
    }
    // The raw iterator consumes the first zero block. Demand the second,
    // verify the gzip trailer, and reject any concatenated member or payload.
    let mut padding = 0;
    loop {
        running(cancel)?;
        let n = gzip.read(&mut buffer).map_err(|_| BAD)?;
        if n == 0 {
            break;
        }
        padding += n;
        if padding > 1024 * 1024 || buffer[..n].iter().any(|v| *v != 0) {
            return Err(BAD);
        }
    }
    if padding < 512
        || !padding.is_multiple_of(512)
        || !gzip.into_inner().fill_buf().map_err(|_| BAD)?.is_empty()
    {
        return Err(BAD);
    }
    package
        .verify_digest(source.bytes, Some(expected), &source.hash.finalize())
        .map_err(|_| CHANGED)?;
    node.ok_or(BAD)
}
