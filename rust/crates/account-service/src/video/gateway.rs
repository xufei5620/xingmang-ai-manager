use super::{Encoded, ImageAccess, Problem, Reply, SAMPLE_HASH, Target, Transfer, sample_clip};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

pub(super) struct Grant<'a> {
    pub access: ImageAccess,
    pub stop: &'a AtomicBool,
    receipt_filter: Option<(usize, [u8; 32])>,
}

impl<'a> Grant<'a> {
    pub fn new(access: ImageAccess, stop: &'a AtomicBool) -> Result<Self, Problem> {
        let auth = access.permit.authorized().map_err(|_| Problem::Stopped)?;
        let token = auth.token.strip_prefix("sk-").unwrap_or(&auth.token);
        // A receipt can arrive at the instant of logout. Retain no extra
        // strong reference or plaintext copy of the account bearer, but still
        // prevent an echoed credential from entering the old account's ledger.
        let receipt_filter = (1..=256)
            .contains(&token.len())
            .then(|| (token.len(), Sha256::digest(token.as_bytes()).into()));
        Ok(Self {
            access,
            stop,
            receipt_filter,
        })
    }

    pub fn safe_receipt(&self, id: &str) -> bool {
        if self.access.permit.current() {
            return self.safe(id);
        }
        let key = self
            .access
            .key
            .strip_prefix("sk-")
            .unwrap_or(&self.access.key);
        id.len() <= 256
            && (key.is_empty() || !id.contains(key))
            && self.receipt_filter.is_none_or(|(length, hash)| {
                !id.as_bytes()
                    .windows(length)
                    .any(|part| Sha256::digest(part)[..] == hash)
            })
    }

    pub fn practice(&self) -> bool {
        #[cfg(any(test, feature = "sample"))]
        {
            self.access.permit.owner.wire.chat_example()
                && self.access.key_id.is_none()
                && self.access.key.is_empty()
        }
        #[cfg(not(any(test, feature = "sample")))]
        false
    }

    pub fn check(&self, sent: bool) -> Result<(), Problem> {
        let permit = &self.access.permit;
        if self.stop.load(Ordering::Acquire)
            || !permit.current()
            || !permit.account().realm().supports_video()
            || self
                .access
                .key_id
                .is_some_and(|id| !permit.provisioning.key_current(id))
        {
            return Err(if sent {
                Problem::StoppedAfterSend
            } else {
                Problem::Stopped
            });
        }
        if !self.practice() {
            let route = permit.owner.route;
            if self.access.key_id.is_none()
                || route.line != permit.line()
                || !permit.owner.wire.online()
                || crate::Call::Models(permit.account().realm(), &self.access.key)
                    .validate(route)
                    .is_err()
            {
                return Err(if sent {
                    Problem::PollRejected
                } else {
                    Problem::Offline
                });
            }
        }
        Ok(())
    }

    pub fn safe(&self, text: &str) -> bool {
        let echoes = |secret: &str| {
            let bare = secret.strip_prefix("sk-").unwrap_or(secret);
            !bare.is_empty() && text.contains(bare)
        };
        !echoes(&self.access.key)
            && self
                .access
                .permit
                .authorized()
                .is_ok_and(|auth| !echoes(&auth.token))
    }
}

pub(super) trait Gateway: Send + Sync {
    fn post(
        &self,
        grant: &Grant<'_>,
        encoded: Encoded,
        mark: &mut dyn FnMut() -> Result<(), Problem>,
    ) -> Result<Reply, Problem>;
    fn poll(&self, grant: &Grant<'_>, id: &str) -> Result<Reply, Problem>;
    fn download(
        &self,
        grant: &Grant<'_>,
        target: Target<'_>,
        output: &mut Transfer<'_>,
    ) -> Result<(), Problem>;
    fn wait(&self, grant: &Grant<'_>, delay: Duration) -> Result<(), Problem> {
        let deadline = Instant::now() + delay;
        loop {
            grant.check(true)?;
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                return Ok(());
            };
            std::thread::sleep(left.min(Duration::from_millis(50)));
        }
    }
}

pub(super) struct Native;

fn sample(data: serde_json::Value) -> Result<Reply, Problem> {
    Ok(Reply {
        status: 200,
        body: crate::encode(&data).map_err(|_| Problem::Offline)?,
        relay_id: None,
    })
}

impl Gateway for Native {
    fn post(
        &self,
        grant: &Grant<'_>,
        encoded: Encoded,
        mark: &mut dyn FnMut() -> Result<(), Problem>,
    ) -> Result<Reply, Problem> {
        if grant.practice() {
            mark()?;
            let id = format!(
                "sample-{}",
                URL_SAFE_NO_PAD.encode(Sha256::digest(encoded.request_id.as_bytes()))
            );
            return sample(json!({"id":id}));
        }
        #[cfg(feature = "https")]
        return super::https::post(grant, encoded, mark);
        #[cfg(not(feature = "https"))]
        Err(Problem::Offline)
    }

    fn poll(&self, grant: &Grant<'_>, id: &str) -> Result<Reply, Problem> {
        if grant.practice() {
            self.wait(grant, Duration::from_millis(180))?;
            return sample(json!({
                "id":id,"status":"completed","content_type":"video/mp4",
                "size_bytes":sample_clip().len(),"sha256":SAMPLE_HASH,
            }));
        }
        #[cfg(feature = "https")]
        return super::https::poll(grant, id);
        #[cfg(not(feature = "https"))]
        Err(Problem::PollInterrupted)
    }

    fn download(
        &self,
        grant: &Grant<'_>,
        target: Target<'_>,
        output: &mut Transfer<'_>,
    ) -> Result<(), Problem> {
        if grant.practice() {
            match target {
                Target::Content(id) if id.starts_with("sample-") => {
                    output.start("video/mp4", Some(sample_clip().len() as u64))?;
                    return output.push(sample_clip());
                }
                Target::Signed(url) => {
                    let _ = url;
                    return Err(Problem::Download);
                }
                _ => return Err(Problem::Download),
            }
        }
        #[cfg(feature = "https")]
        return super::https::download(grant, target, output);
        #[cfg(not(feature = "https"))]
        Err(Problem::Download)
    }
}
