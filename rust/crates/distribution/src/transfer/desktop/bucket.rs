//! Account credentials stay in BucketAccess. The index and package share only
//! the validated, unsigned object identity; never expose the signed query.
use super::stream::{Body, Http, Network, single};
use super::*;
use crate::desktop_sources::{BUCKET_INDEX_TIMEOUT_SECS, BucketEntry, Plan, Release, object_key};
use crate::tickets::{Reply, Ticket};
use jiff::Timestamp;
use reqwest::header::{CONTENT_RANGE, DATE, LOCATION};

const ACCOUNT: &str = "当前账号无法使用星芒下载源。";
const TICKET: &str = "无法取得本次安装包的临时下载地址。";
const WRONG_SOURCE: &str = "当前安装步骤不允许使用这个下载源。";

/// Build only after the host's installation gate. The predicate must check
/// the original account, not just whether *some* account is still eligible.
pub struct DesktopBucket<'a> {
    pub target: Target,
    pub broker: &'a dyn crate::BucketAccess,
    pub authorized: &'a dyn Fn() -> bool,
    pub cancel: &'a AtomicBool,
}

impl DesktopBucket<'_> {
    pub(super) fn check(&self) -> Result<()> {
        running(self.cancel)?;
        let allowed = (self.authorized)();
        running(self.cancel)?;
        allowed.then_some(()).ok_or(ACCOUNT)
    }

    /// Read only the small index. No ticket, package GET or file operation.
    /// A stale entry can inform version comparisons, never authorize a GET.
    pub fn inspect(&self) -> Checked<BucketEntry> {
        self.inspect_with(&Network)
    }

    pub(super) fn inspect_with(&self, http: &impl Http) -> Checked<BucketEntry> {
        self.check()?;
        let index = self.target.bucket_index();
        let budget = Duration::from_secs(BUCKET_INDEX_TIMEOUT_SECS);
        let entry = run(self.cancel, async {
            timeout(budget, async {
                running(self.cancel)?;
                let mut reply = http
                    .send(&index.url, budget, "application/json", None)
                    .await?;
                let headers = reply.headers();
                if reply.status() != 200
                    || headers.contains_key(LOCATION)
                    || headers.contains_key(CONTENT_RANGE)
                    || stream::length(headers)?.is_some_and(|n| n > index.max_bytes as u64)
                {
                    return Err(BAD_SOURCE);
                }
                let now = single(headers, DATE)?
                    .and_then(|text| jiff::fmt::rfc2822::parse(text).ok())
                    .map_or_else(Timestamp::now, |date| date.timestamp())
                    .as_second();
                let mut data = Vec::new();
                while let Some(block) = reply.next().await? {
                    running(self.cancel)?;
                    let bytes = block.as_ref();
                    if bytes.is_empty() {
                        tokio::task::yield_now().await;
                        continue;
                    }
                    if bytes.len() > index.max_bytes - data.len() {
                        return Err(BAD_SOURCE);
                    }
                    data.extend_from_slice(bytes);
                }
                if stream::length(reply.headers())?.is_some_and(|n| n != data.len() as u64) {
                    return Err(BAD_SOURCE);
                }
                self.target.parse_bucket(&data, now)
            })
            .await
            .map_err(|_| OFFLINE)?
        })?;
        self.check()?;
        Ok(entry)
    }

    /// Always read the index again, including on the last stale route.
    /// Callers cannot inject a previous, modified or cross-account entry.
    pub fn download(
        &self,
        plan: &Plan,
        installed: Option<&str>,
        staging: &Path,
        mut tick: impl FnMut(u64, u64),
    ) -> Checked<DesktopArchive> {
        self.download_with(plan, installed, staging, &mut tick, &Network, || {
            super::super::desktop_release(self.target, None, None, self.cancel)
        })
    }

    pub(super) fn download_with(
        &self,
        plan: &Plan,
        installed: Option<&str>,
        staging: &Path,
        tick: &mut dyn FnMut(u64, u64),
        http: &impl Http,
        google: impl FnOnce() -> Result<Release>,
    ) -> Checked<DesktopArchive> {
        self.check()?;
        let Some(source @ (Source::Bucket | Source::StaleBucket)) = plan.current() else {
            return Err(WRONG_SOURCE.into());
        };
        if self.target != plan.target() {
            return Err(WRONG_SOURCE.into());
        }
        tools::check_directory(staging).map_err(DesktopBucketError::local)?;
        let entry = self.inspect_with(http)?;
        entry
            .check_eligibility(plan, installed)
            .map_err(|failure| {
                let message = match failure {
                    Failure::StaleIndex => "星芒下载清单超过一天没有更新，先尝试其他来源。",
                    Failure::NotNewer => "星芒下载源没有可用的更新版本。",
                    _ => WRONG_SOURCE,
                };
                DesktopBucketError::new(failure, message)
            })?;
        let object = entry.artifact;
        object_key(&object)?;
        // Never fabricate a Google feed digest from the bytes being verified.
        let sha512 = if matches!(self.target.identity(), Identity::GoogleNsis { .. }) {
            self.check()?;
            let release = google()?;
            if release.version != object.version || release.bytes != Some(object.bytes) {
                return Err(INVALID.into());
            }
            Some(release.sha512.ok_or(INVALID)?)
        } else {
            None
        };
        self.check()?;
        Package {
            target: self.target,
            endpoint: Endpoint::Bucket {
                client: self,
                object: &object,
                source,
            },
            version: Some(object.version.clone()),
            sha256: Some(object.sha256.clone()),
            sha512,
        }
        .stage(http, staging, self.cancel, tick)
    }

    /// Runs outside the HTTP runtime. The account service owns its own
    /// transport and clock correction. Never propagate arbitrary broker text.
    pub(super) fn issue(
        &self,
        object: &crate::buckets::Artifact,
        renew: bool,
        allow_public: bool,
    ) -> Result<Option<Ticket>> {
        self.check()?;
        let reply = self.broker.issue(object_key(object)?, renew, self.cancel);
        self.check()?;
        match reply.map_err(|_| TICKET)? {
            Reply::Rejected(denial) => Err(denial.message()),
            Reply::Unavailable(_) if allow_public && !renew => Ok(None),
            Reply::Unavailable(_) => Err(TICKET),
            Reply::Issued(ticket) => {
                if ticket.expires_at_ms() <= Timestamp::now().as_millisecond()
                    || ticket.url().as_str().split_once('?').map(|p| p.0)
                        != Some(object.url.as_str())
                {
                    return Err(TICKET);
                }
                Ok(Some(ticket))
            }
        }
    }
}
