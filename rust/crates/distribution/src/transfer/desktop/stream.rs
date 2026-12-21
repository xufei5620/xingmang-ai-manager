//! One transfer owns one file, hash state, total and resource validator.
//! A retry may renew a signed URL for that object, never switch products,
//! re-resolve a redirect or reuse bytes from a different source.
use super::*;
use reqwest::header::{
    CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, ETAG, HeaderMap, HeaderName,
    LAST_MODIFIED, LOCATION, TRANSFER_ENCODING,
};

const CEILING: Duration = Duration::from_secs(1200);
const HEADER_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_RESUMES: usize = 6;
const INTERRUPTED: &str = "下载连接中断，请检查网络后重试。";
const DENIED: &str = super::super::DENIED;

pub(super) type Range<'a> = Option<(u64, Option<&'a str>)>;

pub(super) trait Body {
    fn status(&self) -> u16;
    fn headers(&self) -> &HeaderMap;
    fn reported_url(&self) -> Option<&str> {
        None
    }
    async fn next(&mut self) -> Result<Option<impl AsRef<[u8]>>>;
}

impl Body for reqwest::Response {
    fn reported_url(&self) -> Option<&str> {
        Some(self.url().as_str())
    }
    fn status(&self) -> u16 {
        self.status().as_u16()
    }
    fn headers(&self) -> &HeaderMap {
        self.headers()
    }
    async fn next(&mut self) -> Result<Option<impl AsRef<[u8]>>> {
        self.chunk().await.map_err(|_| OFFLINE)
    }
}

pub(super) trait Http {
    type Reply: Body;
    async fn send(
        &self,
        url: &str,
        budget: Duration,
        accept: &'static str,
        range: Range<'_>,
    ) -> Result<Self::Reply>;
    async fn wait(&self, delay: Duration) {
        tokio::time::sleep(delay).await;
    }
}

pub(super) struct Network;
impl Http for Network {
    type Reply = reqwest::Response;
    async fn send(
        &self,
        url: &str,
        budget: Duration,
        accept: &'static str,
        range: Range<'_>,
    ) -> Result<Self::Reply> {
        // get_range enforces the exact response URL and disables redirects.
        get_range(url, budget, accept, range).await
    }
}

pub(super) fn single(headers: &HeaderMap, name: HeaderName) -> Result<Option<&str>> {
    let mut values = headers.get_all(name).iter();
    let value = values
        .next()
        .map(|s| s.to_str().map_err(|_| BAD_SOURCE))
        .transpose()?;
    if values.next().is_some() {
        return Err(BAD_SOURCE);
    }
    Ok(value)
}

pub(super) fn length(headers: &HeaderMap) -> Result<Option<u64>> {
    if single(headers, CONTENT_ENCODING)?.is_some_and(|s| !s.eq_ignore_ascii_case("identity"))
        || (headers.contains_key(TRANSFER_ENCODING) && headers.contains_key(CONTENT_LENGTH))
    {
        return Err(BAD_SOURCE);
    }
    single(headers, CONTENT_LENGTH)?
        .map(|v| {
            if !v.bytes().all(|b| b.is_ascii_digit()) {
                return Err(BAD_SOURCE);
            }
            v.parse::<u64>().map_err(|_| BAD_SOURCE)
        })
        .transpose()
}

pub(super) async fn official<H: Http>(
    http: &H,
    req: &mut Request,
    range: Range<'_>,
) -> Result<H::Reply> {
    let budget = Duration::from_secs(req.timeout_secs);
    if range.is_some() {
        req.pin_resume();
    }
    timeout(budget, async {
        loop {
            let lifetime = if req.kind == Resource::Manifest {
                budget
            } else {
                CEILING
            };
            let reply = http.send(req.url(), lifetime, "*/*", range).await?;
            let location = single(reply.headers(), LOCATION).map_err(|_| NO_TRUST)?;
            if !req.response(reply.status(), reply.reported_url(), location)? {
                return Ok(reply);
            }
        }
    })
    .await
    .map_err(|_| OFFLINE)?
}

fn validator(headers: &HeaderMap) -> Result<Option<&str>> {
    if let Some(etag) = single(headers, ETAG)?
        && etag.len() <= 512
        && etag.len() >= 2
        && etag.starts_with('"')
        && etag.ends_with('"')
        && etag.as_bytes()[1..etag.len() - 1]
            .iter()
            .all(|&b| b == b'!' || (b'#'..=b'~').contains(&b))
    {
        return Ok(Some(etag));
    }
    Ok(single(headers, LAST_MODIFIED)?
        .filter(|v| v.len() == 29 && v.ends_with(" GMT") && jiff::fmt::rfc2822::parse(v).is_ok()))
}

fn mime(headers: &HeaderMap) -> Result<&str> {
    Ok(single(headers, CONTENT_TYPE)?
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim())
}

struct Partial {
    sink: Sink,
    validator: Option<String>,
    mime: String,
}

impl Partial {
    fn range(&self) -> (u64, Option<&str>) {
        (self.sink.bytes, self.validator.as_deref())
    }

    fn continuation(&self, reply: &impl Body) -> Result<()> {
        let (offset, saved) = self.range();
        let total = self.sink.expected;
        let h = reply.headers();
        let exact = format!("bytes {offset}-{}/{total}", total - 1);
        let kind = mime(h)?;
        if reply.status() != 206
            || offset == 0
            || offset >= total
            || !single(h, CONTENT_RANGE)?.is_some_and(|s| s.eq_ignore_ascii_case(&exact))
            || length(h)?.is_some_and(|n| n != total - offset)
            || saved.is_some() && validator(h)? != saved
            || !kind.is_empty() && !kind.eq_ignore_ascii_case(&self.mime)
        {
            return Err(INVALID);
        }
        Ok(())
    }
}

impl Sink {
    fn check(&self, path: &Path) -> Result<()> {
        tools::same_file(path, &self.file).map_err(|_| SAVE)?;
        if self.file.metadata().map_err(write_error)?.len() != self.bytes {
            return Err(SAVE);
        }
        Ok(())
    }

    async fn consume(
        &mut self,
        mut reply: impl Body,
        cancel: &AtomicBool,
        tick: &mut dyn FnMut(u64, u64),
    ) -> Result<()> {
        let idle = Duration::from_secs(PACKAGE_IDLE_TIMEOUT_SECS);
        let mut until = tokio::time::Instant::now() + idle;
        loop {
            running(cancel)?;
            if tokio::time::Instant::now() >= until {
                return Err(INTERRUPTED);
            }
            let block = tokio::time::timeout_at(until, reply.next())
                .await
                .map_err(|_| INTERRUPTED)?
                .map_err(|_| INTERRUPTED)?;
            running(cancel)?;
            let Some(block) = block else {
                return (self.bytes == self.expected)
                    .then_some(())
                    .ok_or(INTERRUPTED);
            };
            if block.as_ref().is_empty() {
                tokio::task::yield_now().await;
                continue;
            }
            self.push(block.as_ref())?;
            until = tokio::time::Instant::now() + idle;
            tick(self.bytes, self.expected);
        }
    }
}

impl Package<'_> {
    fn start(&self, reply: &impl Body, path: &Path) -> Result<Partial> {
        let h = reply.headers();
        if reply.status() != 200 || h.contains_key(CONTENT_RANGE) {
            return Err(BAD_SOURCE);
        }
        let kind = mime(h)?;
        let declared = length(h)?;
        let expected = match &self.endpoint {
            Endpoint::Official(request) => request.package_length(200, kind, declared)?,
            Endpoint::Bucket { object, .. } => {
                if declared != Some(object.bytes)
                    || !(kind.eq_ignore_ascii_case(object.content_type)
                        || kind.eq_ignore_ascii_case("application/octet-stream"))
                {
                    return Err(INVALID);
                }
                object.bytes
            }
        };
        if declared.is_some_and(|n| n != expected) {
            return Err(INVALID);
        }
        let validator = validator(h)?.map(str::to_owned);
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(path).map_err(write_error)?;
        tools::same_file(path, &file).map_err(|_| SAVE)?;
        Ok(Partial {
            sink: Sink {
                file,
                bytes: 0,
                expected,
                sha: Sha256::new(),
                large: self.sha512.as_ref().map(|_| Sha512::new()),
            },
            validator,
            mime: kind.to_owned(),
        })
    }

    async fn open<H: Http>(
        &mut self,
        http: &H,
        ticket: Option<&crate::tickets::Ticket>,
        range: Range<'_>,
    ) -> Result<H::Reply> {
        match &mut self.endpoint {
            Endpoint::Official(req) => official(http, req, range).await,
            Endpoint::Bucket { object, .. } => {
                let url = if let Some(ticket) = ticket {
                    if ticket.expires_at_ms() <= jiff::Timestamp::now().as_millisecond() {
                        return Err(DENIED);
                    }
                    ticket.url().as_str()
                } else {
                    object.url.as_str()
                };
                let response = timeout(HEADER_TIMEOUT, http.send(url, CEILING, "*/*", range))
                    .await
                    .map_err(|_| OFFLINE)??;
                if response.headers().contains_key(LOCATION)
                    || (300..400).contains(&response.status())
                {
                    return Err(NO_TRUST);
                }
                if response.status() == 403 {
                    return Err(DENIED);
                }
                Ok(response)
            }
        }
    }

    pub(super) fn transfer(
        &mut self,
        http: &impl Http,
        path: &Path,
        cancel: &AtomicBool,
        tick: &mut dyn FnMut(u64, u64),
    ) -> Result<(u64, [u8; 32])> {
        let started = std::time::Instant::now();
        let mut partial: Option<Partial> = None;
        let (mut resumes, mut stalled, mut renewals) = (0, 0, 0);
        let mut signed = false;
        loop {
            running(cancel)?;
            let before = partial.as_ref().map_or(0, |p| p.sink.bytes);
            let ticket = match &self.endpoint {
                Endpoint::Official(_) => None,
                Endpoint::Bucket { client, object, .. } => {
                    client.issue(object, renewals > 0, !signed)?
                }
            };
            signed |= ticket.is_some();
            let remaining = CEILING.checked_sub(started.elapsed()).ok_or(OFFLINE)?;
            let result = run(cancel, async {
                timeout(remaining, async {
                    let range = partial.as_ref().map(Partial::range);
                    let reply = self.open(http, ticket.as_ref(), range).await?;
                    running(cancel)?;
                    let progress = if let Some(p) = &mut partial {
                        p.continuation(&reply)?;
                        p.sink.check(path)?;
                        p
                    } else {
                        let p = self.start(&reply, path)?;
                        tick(0, p.sink.expected);
                        partial.insert(p)
                    };
                    progress.sink.consume(reply, cancel, tick).await
                })
                .await
                .map_err(|_| OFFLINE)?
            });
            if let Endpoint::Bucket { client, .. } = &self.endpoint {
                client.check()?;
            }
            if result == Err(DENIED) && ticket.is_some() && renewals < 2 {
                renewals += 1;
                continue;
            }
            match result {
                Ok(()) => break,
                Err(INTERRUPTED | OFFLINE) => (),
                Err(error) => return Err(error),
            }
            let Some(progress) = &partial else {
                return Err(OFFLINE);
            };
            let offset = progress.sink.bytes;
            stalled = if offset > before { 0 } else { stalled + 1 };
            if offset == 0
                || offset >= progress.sink.expected
                || resumes >= MAX_RESUMES
                || stalled >= 2
                || started.elapsed() >= CEILING
                || (progress.validator.is_none() && self.sha256.is_none() && self.sha512.is_none())
            {
                return Err(INTERRUPTED);
            }
            resumes += 1;
            let delay = Duration::from_secs(if stalled == 0 { 3 } else { 10 });
            run(cancel, async {
                http.wait(delay.min(CEILING.saturating_sub(started.elapsed())))
                    .await;
                Ok(())
            })?;
            if started.elapsed() >= CEILING {
                return Err(OFFLINE);
            }
        }
        let mut sink = partial.ok_or(BAD_SOURCE)?.sink;
        sink.file.flush().map_err(write_error)?;
        sink.file.sync_all().map_err(write_error)?;
        sink.check(path)?;
        let bytes = sink.bytes;
        let digest = sink.finish(self.sha256.as_deref(), self.sha512.as_deref())?;
        running(cancel)?;
        Ok((bytes, digest))
    }
}
