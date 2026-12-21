use super::{Grant, Problem, Stage};
use crate::transport::Body;
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use xingmang_storage::video_library::MAX_VIDEO_BYTES;
use zeroize::Zeroizing;

pub(super) const MAX_JSON: usize = 2 * 1024 * 1024;
pub(super) struct Reply {
    pub status: u16,
    pub body: Body,
    pub relay_id: Option<String>,
}

// Reject duplicate protocol fields, but tolerate new, unrelated metadata.
// The upstream error, prompt and URLs never become user-facing text.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Packet {
    id: Option<String>,
    status: Option<String>,
    progress: Value,
    progress_detail: Value,
    error: Value,
    url: Value,
    url_expires_at: Value,
    asset_expires_at: Value,
    content_type: Value,
    size_bytes: Value,
    sha256: Value,
}

pub(super) struct Descriptor {
    pub link: Option<Zeroizing<String>>,
    pub mime: Option<String>,
    pub size: Option<u64>,
    pub digest: Option<[u8; 32]>,
}

pub(super) enum State {
    Waiting { progress: Option<u8>, delayed: bool },
    Done(Descriptor),
    Failed(Problem),
}

pub(super) fn valid_id(value: &str) -> bool {
    value.len() <= 256
        && value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        && !value
            .to_ascii_lowercase()
            .split(['.', ':', '_'])
            .any(|part| part.starts_with("sk-"))
}

impl Reply {
    fn packet(&self) -> Option<Packet> {
        if self.body.is_empty()
            || self.body.len() > MAX_JSON
            || self.body.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{')
        {
            return None;
        }
        serde_json::from_slice(&self.body).ok()
    }

    fn definite_refusal(&self) -> bool {
        (400..=499).contains(&self.status)
            && !matches!(self.status, 408 | 425)
            && self.packet().is_some_and(|p| p.id.is_none())
    }

    pub fn receipt(self, grant: &Grant<'_>) -> Result<(String, Option<String>), Problem> {
        if self.definite_refusal() {
            return Err(Problem::Rejected(self.status));
        }
        if !(200..300).contains(&self.status) {
            return Err(Problem::Unconfirmed);
        }
        let id = self
            .packet()
            .filter(|p| p.error.is_null())
            .and_then(|p| p.id)
            .filter(|id| valid_id(id) && grant.safe_receipt(id))
            .ok_or(Problem::Unconfirmed)?;
        let relay = self
            .relay_id
            .filter(|id| id.len() <= 64 && valid_id(id) && grant.safe(id));
        Ok((id, relay))
    }

    pub fn state(&self, grant: &Grant<'_>, expected: &str) -> Result<State, Problem> {
        if self.status != 429 && self.definite_refusal() {
            return Err(Problem::PollRejected);
        }
        if !(200..300).contains(&self.status) {
            return Err(Problem::PollInterrupted);
        }
        let data = self.packet().ok_or(Problem::PollInterrupted)?;
        if data.id.as_deref() != Some(expected) {
            return Err(Problem::PollRejected);
        }
        match data
            .status
            .as_deref()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "completed" if data.error.is_null() => Ok(State::Done(data.descriptor(grant)?)),
            "failed" => Ok(State::Failed(Problem::Failed)),
            "cancelled" | "canceled" => Ok(State::Failed(Problem::Cancelled)),
            "queued" | "in_progress" | "processing" | "submitted" => {
                let progress = data.progress.as_f64().map(|v| v.clamp(0., 100.) as u8);
                let delayed = data.progress_detail["health"].as_str() == Some("delayed");
                Ok(State::Waiting { progress, delayed })
            }
            _ => Err(Problem::PollRejected),
        }
    }
}

fn expiry_ms(raw: &Value) -> Option<u64> {
    fn epoch(n: u64) -> u64 {
        if n < 10_000_000_000 { n * 1000 } else { n }
    }
    if let Some(n) = raw.as_u64() {
        return Some(epoch(n));
    }
    let s = raw.as_str()?.trim();
    if let Ok(n) = s.parse::<u64>() {
        return Some(epoch(n));
    }
    let instant = OffsetDateTime::parse(s, &Rfc3339).ok()?;
    u64::try_from(instant.unix_timestamp_nanos() / 1_000_000).ok()
}

pub(super) fn mime_type(text: &str) -> Result<String, Problem> {
    let kind = text
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if !matches!(kind.as_str(), "video/mp4" | "application/octet-stream") {
        return Err(Problem::Download);
    }
    Ok(kind)
}

impl Packet {
    fn descriptor(&self, grant: &Grant<'_>) -> Result<Descriptor, Problem> {
        let expiry = if self.url_expires_at.is_null() {
            &self.asset_expires_at
        } else {
            &self.url_expires_at
        };
        let fresh = expiry.is_null() || expiry_ms(expiry).is_some_and(|n| n > crate::now());
        let link = self
            .url
            .as_str()
            .filter(|s| fresh && s.len() <= 8192 && s.starts_with("https://") && grant.safe(s))
            .map(|s| Zeroizing::new(s.to_owned()));
        let size = if self.size_bytes.is_null() {
            None
        } else {
            Some(
                self.size_bytes
                    .as_u64()
                    .filter(|n| (1..=MAX_VIDEO_BYTES).contains(n))
                    .ok_or(Problem::Download)?,
            )
        };
        let mime = if self.content_type.is_null() {
            None
        } else {
            Some(mime_type(
                self.content_type.as_str().ok_or(Problem::Download)?,
            )?)
        };
        let digest = if self.sha256.is_null() {
            None
        } else {
            let text = self
                .sha256
                .as_str()
                .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                .ok_or(Problem::Download)?;
            let mut bytes = [0; 32];
            for (i, b) in bytes.iter_mut().enumerate() {
                *b = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16)
                    .map_err(|_| Problem::Download)?;
            }
            Some(bytes)
        };
        Ok(Descriptor {
            link,
            size,
            mime,
            digest,
        })
    }
}

const REQUEST: Duration = Duration::from_secs(60);
const MAX_WAIT: Duration = Duration::from_secs(30 * 60);
const MAX_OUTAGE: Duration = Duration::from_secs(5 * 60);

// Do not count a laptop's entire sleep as waiting for a paid job.
fn awake(span: Duration, expected: Duration) -> Duration {
    if span > expected * 3 { expected } else { span }
}

pub(super) fn poll(
    gateway: &dyn super::Gateway,
    grant: &Grant<'_>,
    id: &str,
    emit: &mut dyn FnMut(Stage),
) -> Result<Descriptor, Problem> {
    let mut delay = Duration::from_secs(2);
    let mut waited = Duration::ZERO;
    let mut outage = Duration::ZERO;
    loop {
        grant.check(true)?;
        let started = std::time::Instant::now();
        let answer = gateway.poll(grant, id);
        grant.check(true)?;
        let elapsed = awake(started.elapsed(), REQUEST);
        waited += elapsed;
        match answer.and_then(|v| v.state(grant, id)) {
            Ok(State::Done(descriptor)) => return Ok(descriptor),
            Ok(State::Failed(problem)) => return Err(problem),
            Ok(State::Waiting { progress, delayed }) => {
                outage = Duration::ZERO;
                if let Some(n) = progress {
                    emit(Stage::Progress(n));
                }
                grant.check(true)?;
                if delayed {
                    emit(Stage::Delayed)
                }
            }
            Err(Problem::PollInterrupted) => {
                if outage.is_zero() {
                    emit(Stage::Delayed)
                }
                outage += elapsed + delay;
                if outage >= MAX_OUTAGE {
                    return Err(Problem::PollInterrupted);
                }
            }
            Err(e) => return Err(e),
        }
        if waited >= MAX_WAIT {
            return Err(Problem::PollInterrupted);
        }
        grant.check(true)?;
        let sleeping = std::time::Instant::now();
        gateway.wait(grant, delay)?;
        waited += awake(sleeping.elapsed(), delay).max(delay);
        delay = (delay * 2).min(Duration::from_secs(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn identifiers_expiry_and_sleep_accounting_are_bounded() {
        for bad in ["", ".", "../x", "a/b", "a%2fb", "sk-do-not-repeat", "a\nb"] {
            assert!(!valid_id(bad));
        }
        assert!(valid_id("task-1.a:2_b"));
        assert!(!valid_id(&"a".repeat(257)));
        assert_eq!(
            expiry_ms(&json!("2026-01-01T00:00:00Z")),
            Some(1767225600000)
        );
        assert_eq!(expiry_ms(&json!(1767225600)), Some(1767225600000));
        assert_eq!(expiry_ms(&json!("1767225600000")), Some(1767225600000));
        assert_eq!(expiry_ms(&json!("never")), None);
        assert_eq!(awake(Duration::from_secs(3600), REQUEST), REQUEST);
    }
}
