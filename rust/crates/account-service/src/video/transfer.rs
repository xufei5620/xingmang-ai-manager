use super::{
    Grant, Problem,
    response::{Descriptor, mime_type},
};
use sha2::{Digest, Sha256};
use xingmang_storage::video_library::{
    INVALID_VIDEO, MAX_CHUNK_BYTES, MAX_VIDEO_BYTES, PaidSave, VideoAsset, VideoWriter,
};

pub(super) enum Target<'a> {
    Signed(&'a str),
    Content(&'a str),
}

pub(super) struct Transfer<'a> {
    descriptor: &'a Descriptor,
    paid: &'a PaidSave,
    writer: Option<VideoWriter>,
    length: Option<u64>,
    bytes: u64,
    digest: Sha256,
}

impl<'a> Transfer<'a> {
    fn new(descriptor: &'a Descriptor, paid: &'a PaidSave) -> Self {
        Self {
            descriptor,
            paid,
            writer: None,
            length: None,
            bytes: 0,
            digest: Sha256::new(),
        }
    }

    pub fn start(&mut self, mime: &str, length: Option<u64>) -> Result<(), Problem> {
        let kind = mime_type(mime)?;
        if self.writer.is_some()
            || self.descriptor.mime.as_ref().is_some_and(|s| s != &kind)
            || length.is_some_and(|n| {
                !(1..=MAX_VIDEO_BYTES).contains(&n)
                    || self.descriptor.size.is_some_and(|size| n != size)
            })
        {
            return Err(Problem::Download);
        }
        self.length = length.or(self.descriptor.size);
        self.writer = Some(self.paid.begin().map_err(|_| Problem::Save)?);
        Ok(())
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<(), Problem> {
        if chunk.len() as u64 > self.length.unwrap_or(MAX_VIDEO_BYTES) - self.bytes {
            return Err(Problem::Download);
        }
        let writer = self.writer.as_mut().ok_or(Problem::Download)?;
        for part in chunk.chunks(MAX_CHUNK_BYTES) {
            writer.write_chunk(part).map_err(|_| Problem::Save)?;
            self.digest.update(part);
            self.bytes += part.len() as u64;
        }
        Ok(())
    }

    fn verified(self) -> Result<(VideoWriter, [u8; 32]), Problem> {
        let digest: [u8; 32] = self.digest.finalize().into();
        if self.bytes == 0
            || self.length.is_some_and(|n| n != self.bytes)
            || self
                .descriptor
                .digest
                .is_some_and(|expected| expected != digest)
        {
            return Err(Problem::Download);
        }
        Ok((self.writer.ok_or(Problem::Download)?, digest))
    }
}

/// An unavailable, expired or corrupt signed download may fall back to the
/// original task's content endpoint. Each attempt owns a fresh staging file.
/// A disk failure or lost permission never triggers another network request.
pub(super) fn fetch(
    gateway: &dyn super::Gateway,
    grant: &Grant<'_>,
    id: &str,
    descriptor: &Descriptor,
    paid: &PaidSave,
    emit: &mut dyn FnMut(super::Stage),
) -> Result<VideoAsset, Problem> {
    let mut attempt = |target| {
        grant.check(true)?;
        let mut output = Transfer::new(descriptor, paid);
        gateway.download(grant, target, &mut output)?;
        grant.check(true)?;
        let (writer, hash) = output.verified()?;
        emit(super::Stage::Saving);
        grant.check(true)?;
        writer.finish_checked(hash).map_err(|error| match error {
            INVALID_VIDEO => Problem::Download,
            _ => Problem::Save,
        })
    };
    if let Some(link) = descriptor.link.as_ref() {
        match attempt(Target::Signed(link)) {
            Err(Problem::Download) => {}
            other => return other,
        }
    }
    attempt(Target::Content(id))
}
