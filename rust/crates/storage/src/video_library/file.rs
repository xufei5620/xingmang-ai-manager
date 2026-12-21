//! One atomic publication contains the original MP4, one SHA-256 per 256 KiB
//! block and a big-endian u64 MP4 length. The private index is at most 64 KiB
//! plus the length. Its account-scoped digest is the ID. This keeps a seek
//! independently verifiable without hashing a 512 MiB file on every read.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::time::SystemTime;
use tempfile::NamedTempFile;

const BLOCK: usize = 256 * 1024;
const HASH: usize = 32;

fn index_len(size: u64) -> Result<usize> {
    if !(16..=MAX_VIDEO_BYTES).contains(&size) {
        return Err(INVALID);
    }
    Ok((size as usize).div_ceil(BLOCK) * HASH)
}

fn asset_id(folder: &Folder, bytes: u64, hashes: &[u8]) -> String {
    let digest = Sha256::new()
        .chain_update(b"xingmang-video-v1\0")
        .chain_update(folder.path.as_os_str().as_encoded_bytes())
        .chain_update([0])
        .chain_update(bytes.to_be_bytes())
        .chain_update(hashes)
        .finalize();
    URL_SAFE_NO_PAD.encode(digest)
}

pub(super) struct Pending {
    folder: Folder,
    file: Option<NamedTempFile>,
}

impl Drop for Pending {
    fn drop(&mut self) {
        // Do not let cleanup unlink a replacement chosen by somebody else.
        if let Some(temp) = &mut self.file
            && (self.folder.check().is_err()
                || tools::same_file(temp.path(), temp.as_file()).is_err())
        {
            temp.disable_cleanup(true);
        }
    }
}

impl Pending {
    pub fn new(folder: Folder) -> Result<Self> {
        folder.check()?;
        let file = Some(NamedTempFile::new_in(&folder.path).map_err(io_error)?);
        let pending = Self { folder, file };
        pending.check()?;
        Ok(pending)
    }

    fn check(&self) -> Result<()> {
        self.folder.check()?;
        let file = self.file.as_ref().ok_or(CLOSED)?;
        tools::same_file(file.path(), file.as_file()).map_err(|_| CHANGED)
    }

    pub fn file_mut(&mut self) -> &mut File {
        self.file
            .as_mut()
            .expect("unpublished temporary file")
            .as_file_mut()
    }

    pub fn write_at(&mut self, offset: u64, bytes: &[u8]) -> Result<()> {
        self.check()?;
        let file = self.file_mut();
        file.seek(SeekFrom::Start(offset)).map_err(io_error)?;
        file.write_all(bytes).map_err(io_error)
    }

    pub fn sync(&mut self) -> Result<()> {
        self.file_mut().sync_all().map_err(io_error)?;
        self.check()
    }

    pub fn close_probe(mut self) -> Result<()> {
        self.sync()?;
        self.file.take().ok_or(CLOSED)?.close().map_err(io_error)?;
        self.folder.check()
    }

    pub fn install(mut self, target: &Path) -> crate::Result<()> {
        if local::parent(target)? != self.folder.path || self.check().is_err() {
            return Err(StorageError::Conflict);
        }
        let temp = self.file.take().ok_or(StorageError::Conflict)?;
        let installed = crate::install(temp, target, false)?;
        tools::same_file(target, &installed).map_err(|_| StorageError::Conflict)?;
        self.folder.check().map_err(|_| StorageError::Conflict)
    }

    pub fn commit(
        mut self,
        bytes: u64,
        expected: Option<[u8; 32]>,
        current: impl Fn() -> Result<()>,
    ) -> Result<VideoAsset> {
        let index_size = index_len(bytes)?;
        self.sync()?;
        let file = self.file_mut();
        let before = file.metadata().map_err(io_error)?;
        if before.len() != bytes {
            return Err(CHANGED);
        }
        let mut asset = mp4::inspect(file, bytes)?;
        // A muxer can patch earlier box lengths. Hash only the final byte order,
        // independent of write chunk boundaries and the order of those patches.
        file.rewind().map_err(io_error)?;
        let mut hashes = Vec::with_capacity(index_size);
        let mut whole = expected.map(|_| Sha256::new());
        let mut buf = vec![0; BLOCK];
        let mut remaining = bytes as usize;
        while remaining > 0 {
            current()?;
            let n = remaining.min(BLOCK);
            file.read_exact(&mut buf[..n]).map_err(io_error)?;
            if let Some(hash) = &mut whole {
                hash.update(&buf[..n]);
            }
            hashes.extend_from_slice(&Sha256::digest(&buf[..n]));
            remaining -= n;
        }
        if let (Some(hash), Some(expected)) = (whole, expected)
            && hash.finalize()[..] != expected
        {
            return Err(INVALID_VIDEO);
        }
        let after = file.metadata().map_err(io_error)?;
        if before.len() != after.len() || before.modified().ok() != after.modified().ok() {
            return Err(CHANGED);
        }
        self.check()?;
        let file = self.file_mut();
        file.write_all(&hashes).map_err(io_error)?;
        file.write_all(&bytes.to_be_bytes()).map_err(io_error)?;
        self.sync()?;
        if self.file_mut().metadata().map_err(io_error)?.len() != bytes + index_size as u64 + 8 {
            return Err(CHANGED);
        }
        let folder = self.folder.clone();
        asset.id = asset_id(&folder, bytes, &hashes);
        let target = folder.file(&asset.id)?;
        current()?;
        match self.install(&target) {
            Ok(()) => {}
            Err(StorageError::AlreadyExists) => {
                // A concurrent save or a retry after a ledger failure can win.
                // Never treat a name alone as proof of an intact previous copy.
                let mut old = Clip::open(&folder, &asset.id)?;
                if old.bytes != bytes || old.hashes != hashes {
                    return Err(INVALID);
                }
                old.copy(&mut std::io::sink(), &current)?;
            }
            Err(StorageError::Io(e)) => return Err(io_error(e)),
            Err(_) => return Err(CHANGED),
        }
        current()?;
        Ok(asset)
    }
}

pub(super) struct Clip {
    folder: Folder,
    id: String,
    file: File,
    modified: SystemTime,
    bytes: u64,
    hashes: Vec<u8>,
}

impl Clip {
    pub fn open(folder: &Folder, id: &str) -> Result<Self> {
        folder.check()?;
        let path = folder.file(id)?;
        let mut file = local::open(&path, false).map_err(|_| MISSING)?;
        tools::same_file(&path, &file).map_err(|_| CHANGED)?;
        let info = file.metadata().map_err(io_error)?;
        let modified = info.modified().map_err(io_error)?;
        if !(56..=MAX_VIDEO_BYTES + index_len(MAX_VIDEO_BYTES)? as u64 + 8).contains(&info.len()) {
            return Err(INVALID);
        }
        file.seek(SeekFrom::End(-8)).map_err(io_error)?;
        let mut size = [0; 8];
        file.read_exact(&mut size).map_err(io_error)?;
        let bytes = u64::from_be_bytes(size);
        let count = index_len(bytes)?;
        if info.len() != bytes + count as u64 + 8 {
            return Err(INVALID);
        }
        let mut hashes = vec![0; count];
        file.seek(SeekFrom::Start(bytes)).map_err(io_error)?;
        file.read_exact(&mut hashes).map_err(io_error)?;
        if asset_id(folder, bytes, &hashes) != id {
            return Err(INVALID);
        }
        let clip = Self {
            folder: folder.clone(),
            id: id.to_owned(),
            file,
            modified,
            bytes,
            hashes,
        };
        clip.check()?;
        Ok(clip)
    }

    fn check(&self) -> Result<()> {
        self.folder.check()?;
        let info = self.file.metadata().map_err(io_error)?;
        if info.len() != self.bytes + self.hashes.len() as u64 + 8
            || info.modified().ok() != Some(self.modified)
        {
            return Err(CHANGED);
        }
        tools::same_file(&self.folder.file(&self.id)?, &self.file).map_err(|_| CHANGED)
    }

    pub fn metadata(&mut self) -> Result<VideoAsset> {
        let mut asset = mp4::inspect(&mut self.file, self.bytes)?;
        self.check()?;
        asset.id = self.id.clone();
        Ok(asset)
    }

    fn blocks(
        &mut self,
        start: usize,
        end: usize,
        mut consume: impl FnMut(&[u8]) -> Result<()>,
    ) -> Result<()> {
        if start < end {
            let first = start / BLOCK;
            let last = (end - 1) / BLOCK;
            let mut buf = vec![0; BLOCK];
            self.file
                .seek(SeekFrom::Start((first * BLOCK) as u64))
                .map_err(io_error)?;
            for block in first..=last {
                let offset = block * BLOCK;
                let n = BLOCK.min(self.bytes as usize - offset);
                let data = &mut buf[..n];
                self.file.read_exact(data).map_err(io_error)?;
                if Sha256::digest(&*data)[..] != self.hashes[block * HASH..(block + 1) * HASH] {
                    return Err(INVALID);
                }
                consume(&data[start.saturating_sub(offset)..n.min(end - offset)])?;
            }
        }
        self.check()
    }

    pub fn range(&mut self, offset: u64, len: usize) -> Result<Vec<u8>> {
        let left = self.bytes.checked_sub(offset).ok_or(INVALID)?;
        let len = len.min(left as usize);
        let mut result = Vec::with_capacity(len);
        self.blocks(offset as usize, offset as usize + len, |part| {
            result.extend_from_slice(part);
            Ok(())
        })?;
        Ok(result)
    }

    pub fn copy(&mut self, out: &mut impl Write, current: impl Fn() -> Result<()>) -> Result<()> {
        self.blocks(0, self.bytes as usize, |part| {
            current()?;
            out.write_all(part).map_err(io_error)
        })
    }
}
