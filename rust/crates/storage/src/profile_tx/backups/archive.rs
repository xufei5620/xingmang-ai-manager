//! A single private, no-clobber file makes publication atomic without another
//! recovery journal. The five slots are fixed by ConfigStore, never by a name
//! in the archive. The checksum detects mistakes, not a hostile same-user writer.

use super::*;

const HEADER: &[u8] = b"XM-TRIAL-MANUAL-1\n";
const HASH: usize = 32;
const ABSENT: u32 = u32::MAX;
const OVERHEAD: usize = HEADER.len() + SLOTS * 4 + HASH;
const MAX_ARCHIVE: usize = OVERHEAD + SLOTS * LIMIT;
const MAX_ENTRIES: usize = 2_000;
pub(super) const MAX_MANUAL: usize = 200;

#[derive(Clone, Copy, Eq, PartialEq, Ord, PartialOrd, Hash)]
pub(super) enum Key {
    Previous,
    Manual { millis: u64, sequence: u16 },
}

impl Key {
    pub(super) fn name(self) -> Option<String> {
        match self {
            Self::Previous => None,
            Self::Manual { millis, sequence } => {
                Some(format!("xm-manual-{millis:015}-{sequence:03}.xmb"))
            }
        }
    }

    fn parse(name: &str) -> Option<Self> {
        let (millis, sequence) = name
            .strip_prefix("xm-manual-")?
            .strip_suffix(".xmb")?
            .split_once('-')?;
        if millis.len() != 15
            || sequence.len() != 3
            || !millis
                .bytes()
                .chain(sequence.bytes())
                .all(|c| c.is_ascii_digit())
        {
            return None;
        }
        Some(Self::Manual {
            millis: millis.parse().ok()?,
            sequence: sequence.parse().ok()?,
        })
    }

    pub(super) fn reason(self) -> BackupReason {
        match self {
            Self::Manual { .. } => BackupReason::Manual,
            Self::Previous => BackupReason::Previous,
        }
    }

    pub(super) fn broken(self, error: &'static str) -> BackupSummary {
        BackupSummary {
            id: BackupId {
                key: self,
                stamp: [0; HASH],
            },
            reason: self.reason(),
            created_at_ms: match self {
                Self::Manual { millis, .. } => Some(millis),
                Self::Previous => None,
            },
            file_count: 0,
            existing_file_count: 0,
            total_size: 0,
            valid: false,
            error: Some(error),
            can_restore: false,
            restore_blocked: Some(error),
        }
    }
}

pub(super) fn manual_keys(root: &Path) -> Result<Vec<Key>> {
    local::check_directory(root).map_err(storage)?;
    let mut keys = Vec::new();
    for (n, entry) in fs::read_dir(root)
        .map_err(|e| storage(e.into()))?
        .enumerate()
    {
        if n >= MAX_ENTRIES {
            return Err("试用配置备份目录的条目太多，请检查后重试。");
        }
        let name = entry.map_err(|e| storage(e.into()))?.file_name();
        if let Some(key) = name.to_str().and_then(Key::parse) {
            if keys.len() >= MAX_MANUAL {
                return Err(FULL);
            }
            keys.push(key);
        }
    }
    Ok(keys)
}

fn add_identity(hash: &mut Sha256, id: Identity) {
    hash.update(id.0.to_le_bytes());
    hash.update(id.1.to_le_bytes());
}

impl View<'_> {
    fn domain(&self, key: Key) -> Result<Sha256> {
        let mut hash = Sha256::new();
        hash.update(HEADER);
        hash.update(self.store.kind.name().as_bytes());
        for id in self.directories {
            add_identity(&mut hash, id);
        }
        add_identity(
            &mut hash,
            local::identity(&self.guard.file).map_err(storage)?,
        );
        if let Some(name) = key.name() {
            hash.update(name.as_bytes());
        }
        Ok(hash)
    }

    pub(super) fn previous_id(&self, state: &Snapshot) -> Result<BackupId> {
        let key = Key::Previous;
        let mut hash = self.domain(key)?;
        // The already verified manifest binds the bytes and absent slots.
        hash.update(state.content(MANIFEST).ok_or(BAD_BACKUP)?);
        for file in state.files[..MAIN].iter().flatten() {
            add_identity(&mut hash, file.id);
        }
        Ok(BackupId {
            key,
            stamp: hash.finalize().into(),
        })
    }

    pub(super) fn read_archive(&self, key: Key) -> Result<Option<Version>> {
        let Some(name) = key.name() else {
            return Ok(None);
        };
        let version = read_version(&self.root.join(name), MAX_ARCHIVE)
            .map_err(|_| BAD_BACKUP)?
            .ok_or(BAD_BACKUP)?;
        Ok(Some(version))
    }

    pub(super) fn encode(&self, key: Key, files: Contents<'_>) -> Result<Zeroizing<Vec<u8>>> {
        let capacity = OVERHEAD + files.iter().flatten().map(|b| b.len()).sum::<usize>();
        let mut bytes = Zeroizing::new(Vec::with_capacity(capacity));
        bytes.extend_from_slice(HEADER);
        for file in files {
            let size = file.map_or(ABSENT, |b| b.len() as u32);
            bytes.extend_from_slice(&size.to_le_bytes());
            if let Some(data) = file {
                bytes.extend_from_slice(data);
            }
        }
        let mut hash = self.domain(key)?;
        hash.update(bytes.as_slice());
        bytes.extend_from_slice(&hash.finalize());
        Ok(bytes)
    }

    pub(super) fn decode<'a>(
        &self,
        key: Key,
        version: &'a Version,
    ) -> Result<(Contents<'a>, BackupId)> {
        let (body, digest) = version.data.split_last_chunk::<HASH>().ok_or(BAD_BACKUP)?;
        let mut input = body.strip_prefix(HEADER).ok_or(BAD_BACKUP)?;
        let mut hash = self.domain(key)?;
        hash.update(body);
        if hash.finalize().as_slice() != digest {
            return Err(BAD_BACKUP);
        }
        let mut files = [None; SLOTS];
        for value in &mut files {
            let (len, rest) = input.split_first_chunk::<4>().ok_or(BAD_BACKUP)?;
            let len = u32::from_le_bytes(*len);
            input = rest;
            if len != ABSENT {
                if len as usize > LIMIT {
                    return Err(BAD_BACKUP);
                }
                let (data, rest) = input.split_at_checked(len as usize).ok_or(BAD_BACKUP)?;
                std::str::from_utf8(data).map_err(|_| BAD_BACKUP)?;
                *value = Some(data);
                input = rest;
            }
        }
        if !input.is_empty() || self.store.kind != Profile::Codex && files[OLD_AUTH].is_some() {
            return Err(BAD_BACKUP);
        }
        validate_source(self.store.kind, files)?;
        let mut stamp = Sha256::new();
        add_identity(&mut stamp, version.id);
        stamp.update(digest);
        Ok((
            files,
            BackupId {
                key,
                stamp: stamp.finalize().into(),
            },
        ))
    }
}
