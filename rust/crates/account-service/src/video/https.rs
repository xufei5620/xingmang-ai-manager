//! Paid requests are fixed to the authenticated video-capable site and line.
//! Only relay content GETs may redirect. Every follow-up is unauthenticated,
//! DNS pinned, and rejects private, local and non-HTTPS destinations.
use super::{
    Encoded, Grant, Problem, Reply, Target, Transfer,
    response::{MAX_JSON, valid_id},
};
use crate::transport::{Body, Route};
use reqwest::{
    Client, Response, Url,
    header::{ACCEPT, AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, HeaderValue, LOCATION},
};
use std::{
    future::Future,
    net::{IpAddr, SocketAddr},
    time::{Duration, Instant},
};
use tokio::time::timeout;
use zeroize::Zeroizing;

const TIMEOUT: Duration = Duration::from_secs(60);
const DOWNLOAD: Duration = Duration::from_secs(30 * 60);

fn run<T>(
    grant: &Grant<'_>,
    budget: Duration,
    failure: Problem,
    future: impl Future<Output = Result<T, Problem>>,
) -> Result<T, Problem> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return Err(Problem::Busy);
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| Problem::Busy)?;
    let result = runtime.block_on(async {
        let mut future = std::pin::pin!(future);
        let deadline = Instant::now() + budget;
        loop {
            let left = deadline
                .checked_duration_since(Instant::now())
                .ok_or(failure)?;
            if let Ok(result) = timeout(left.min(Duration::from_millis(75)), future.as_mut()).await
            {
                return result;
            }
            if let Err(problem) = grant.check(true) {
                return Err(if failure == Problem::Unconfirmed {
                    failure
                } else {
                    problem
                });
            }
        }
    });
    runtime.shutdown_background();
    result
}

fn client(budget: Duration) -> reqwest::ClientBuilder {
    Client::builder()
        .https_only(true)
        .no_proxy()
        .referer(false)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(15))
        .timeout(budget)
}

enum Operation<'a> {
    Submit,
    Status(&'a str),
    Content(&'a str),
}

fn destination(route: Route, op: Operation<'_>) -> Result<Url, Problem> {
    if !route.realm.supports_video() {
        return Err(Problem::Unsupported);
    }
    let host = route.host();
    let path = match op {
        Operation::Submit => "/v1/videos".into(),
        Operation::Status(id) | Operation::Content(id) if valid_id(id) => {
            let suffix = if matches!(op, Operation::Content(_)) {
                "/content"
            } else {
                ""
            };
            format!("/v1/videos/{}{suffix}", id.replace(':', "%3A"))
        }
        _ => return Err(Problem::Record),
    };
    let url = Url::parse(&format!("https://{host}{path}")).map_err(|_| Problem::Offline)?;
    if url.scheme() != "https"
        || url.host_str() != Some(host)
        || url.path() != path
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(Problem::Offline);
    }
    Ok(url)
}

fn authorization(grant: &Grant<'_>, sent: bool) -> Result<HeaderValue, Problem> {
    grant.check(sent)?;
    if grant.practice() || grant.access.key_id.is_none() {
        return Err(Problem::Unsupported);
    }
    let secret = Zeroizing::new(format!("Bearer {}", grant.access.key.as_str()));
    let mut value = HeaderValue::from_bytes(secret.as_bytes()).map_err(|_| Problem::Unsupported)?;
    value.set_sensitive(true);
    Ok(value)
}

fn content_type(response: &Response) -> Option<&str> {
    let mut entries = response.headers().get_all(CONTENT_TYPE).iter();
    let text = entries.next()?.to_str().ok()?;
    entries.next().is_none().then_some(text)
}

async fn json(mut response: Response, url: &Url, failure: Problem) -> Result<Reply, Problem> {
    let status = response.status().as_u16();
    if response.url() != url
        || response.status().is_redirection()
        || response
            .content_length()
            .is_some_and(|n| n > MAX_JSON as u64)
    {
        return Err(failure);
    }
    let mime = content_type(&response)
        .ok_or(failure)?
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if !(mime == "application/json"
        || (mime.starts_with("application/") && mime.ends_with("+json")))
    {
        return Err(failure);
    }
    let mut ids = response.headers().get_all("x-oneapi-request-id").iter();
    let relay_id = ids
        .next()
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| s.len() <= 64 && ids.next().is_none())
        .map(str::to_owned);
    let mut body = Body::default();
    while let Some(chunk) = response.chunk().await.map_err(|_| failure)? {
        if chunk.len() > MAX_JSON - body.len() {
            return Err(failure);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(Reply {
        status,
        body,
        relay_id,
    })
}

pub(super) fn post(
    grant: &Grant<'_>,
    mut encoded: Encoded,
    mark: &mut dyn FnMut() -> Result<(), Problem>,
) -> Result<Reply, Problem> {
    let url = destination(grant.access.permit.owner.route, Operation::Submit)?;
    let auth = authorization(grant, false)?;
    if !encoded.valid() {
        return Err(Problem::Source);
    }
    // Allow one megabit per second for the upload before waiting for a reply.
    let budget =
        TIMEOUT + Duration::from_millis((encoded.body.len() as u64 * 1000).div_ceil(128 * 1024));
    run(grant, budget, Problem::Unconfirmed, async {
        let client = client(budget).build().map_err(|_| Problem::Offline)?;
        let mut request = client
            .post(url.clone())
            .header(CONTENT_TYPE, encoded.content_type)
            .header(ACCEPT, "application/json")
            .header(CACHE_CONTROL, "no-store")
            .header(AUTHORIZATION, auth)
            .body(std::mem::take(&mut *encoded.body));
        if encoded.idempotent {
            request = request.header("Idempotency-Key", encoded.request_id);
        }
        let request = request.build().map_err(|_| Problem::Offline)?;
        mark()?;
        let response = client.execute(request).await.map_err(|e| {
            if e.is_connect() && !e.is_timeout() {
                Problem::Offline
            } else {
                Problem::Unconfirmed
            }
        })?;
        json(response, &url, Problem::Unconfirmed).await
    })
}

pub(super) fn poll(grant: &Grant<'_>, id: &str) -> Result<Reply, Problem> {
    let url = destination(grant.access.permit.owner.route, Operation::Status(id))?;
    let auth = authorization(grant, true)?;
    run(grant, TIMEOUT, Problem::PollInterrupted, async {
        let request = client(TIMEOUT)
            .build()
            .map_err(|_| Problem::PollInterrupted)?
            .get(url.clone())
            .header(ACCEPT, "application/json")
            .header(CACHE_CONTROL, "no-store")
            .header(AUTHORIZATION, auth);
        grant.check(true)?;
        let response = request.send().await.map_err(|_| Problem::PollInterrupted)?;
        json(response, &url, Problem::PollInterrupted).await
    })
}

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => !matches!(
            ip.octets(),
            [0 | 10 | 127 | 224..=255, ..]
                | [100, 64..=127, ..]
                | [169, 254, ..]
                | [172, 16..=31, ..]
                | [192, 0, 0 | 2, _]
                | [192, 88, 99, _]
                | [192, 168, ..]
                | [198, 18 | 19, ..]
                | [198, 51, 100, _]
                | [203, 0, 113, _]
        ),
        IpAddr::V6(ip) => {
            let [a, b, ..] = ip.segments();
            (0x2000..=0x3fff).contains(&a)
                && !matches!(
                    (a, b),
                    (0x2001, 0..=0x1ff | 0xdb8) | (0x2002, _) | (0x3fff, 0..=0xfff)
                )
        }
    }
}

fn remote(raw: &str) -> Result<Url, Problem> {
    let authority = raw
        .strip_prefix("https://")
        .and_then(|s| s.split(['/', '?', '#']).next())
        .ok_or(Problem::Download)?;
    if raw.len() > 8192
        || raw.contains('\\')
        || authority.is_empty()
        || authority.contains('@')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(Problem::Download);
    }
    let url = Url::parse(raw).map_err(|_| Problem::Download)?;
    let host = url.host_str().ok_or(Problem::Download)?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.port().is_some()
        || url.as_str().len() > 8192
        || host.ends_with('.')
        || !host.contains('.')
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.trim_matches(['[', ']']).parse::<IpAddr>().is_ok()
    {
        return Err(Problem::Download);
    }
    Ok(url)
}

async fn addresses(host: &str) -> Result<Vec<SocketAddr>, Problem> {
    let addresses: Vec<_> = timeout(TIMEOUT, tokio::net::lookup_host((host, 443)))
        .await
        .map_err(|_| Problem::Download)?
        .map_err(|_| Problem::Download)?
        .take(33)
        .collect();
    if addresses.is_empty() || addresses.len() > 32 || addresses.iter().any(|a| !public(a.ip())) {
        return Err(Problem::Download);
    }
    Ok(addresses)
}

async fn fetch(
    grant: &Grant<'_>,
    target: Target<'_>,
    output: &mut Transfer<'_>,
) -> Result<(), Problem> {
    let content = matches!(target, Target::Content(_));
    let mut url = match target {
        Target::Content(id) => {
            destination(grant.access.permit.owner.route, Operation::Content(id))?
        }
        Target::Signed(raw) => remote(raw)?,
    };
    let mut visited = Vec::new();
    for hop in 0..=3 {
        grant.check(true)?;
        if visited.contains(&url)
            || !grant.safe(url.as_str())
            || url
                .query_pairs()
                .any(|(key, value)| !grant.safe(&key) || !grant.safe(&value))
        {
            return Err(Problem::Download);
        }
        visited.push(url.clone());
        let authenticated = content && hop == 0;
        let host = url.host_str().ok_or(Problem::Download)?;
        let mut builder = client(DOWNLOAD).read_timeout(TIMEOUT);
        let approved = if authenticated {
            None
        } else {
            let ips = addresses(host).await?;
            builder = builder.resolve_to_addrs(host, &ips);
            Some(ips)
        };
        let mut request = builder
            .build()
            .map_err(|_| Problem::Download)?
            .get(url.clone())
            .header(ACCEPT, "video/mp4")
            .header(CACHE_CONTROL, "no-store");
        if authenticated {
            request = request.header(AUTHORIZATION, authorization(grant, true)?);
        }
        grant.check(true)?;
        let mut response = timeout(TIMEOUT, request.send())
            .await
            .map_err(|_| Problem::Download)?
            .map_err(|_| Problem::Download)?;
        if response.url() != &url
            || approved
                .as_ref()
                .is_some_and(|ips| response.remote_addr().is_none_or(|a| !ips.contains(&a)))
        {
            return Err(Problem::Download);
        }
        let status = response.status().as_u16();
        if content && hop < 3 && matches!(status, 301 | 302 | 303 | 307 | 308) {
            let mut locations = response.headers().get_all(LOCATION).iter();
            let raw = locations
                .next()
                .and_then(|v| v.to_str().ok())
                .ok_or(Problem::Download)?;
            if locations.next().is_some()
                || raw.len() > 8192
                || raw.contains('\\')
                || raw.chars().any(|c| c.is_control() || c.is_whitespace())
            {
                return Err(Problem::Download);
            }
            let next = url.join(raw).map_err(|_| Problem::Download)?;
            url = remote(next.as_str())?;
            continue;
        }
        if status != 200 {
            return Err(Problem::Download);
        }
        grant.check(true)?;
        output.start(
            content_type(&response).ok_or(Problem::Download)?,
            response.content_length(),
        )?;
        while let Some(chunk) = response.chunk().await.map_err(|_| Problem::Download)? {
            grant.check(true)?;
            output.push(&chunk)?;
        }
        return Ok(());
    }
    Err(Problem::Download)
}

pub(super) fn download(
    grant: &Grant<'_>,
    target: Target<'_>,
    output: &mut Transfer<'_>,
) -> Result<(), Problem> {
    if grant.practice() {
        return Err(Problem::Unsupported);
    }
    run(
        grant,
        DOWNLOAD,
        Problem::Download,
        fetch(grant, target, output),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Line, Realm};

    #[test]
    fn only_the_current_video_site_accepts_fixed_operations() {
        for (line, host) in [
            (Line::Primary, "xm.solov.cc"),
            (Line::Direct, "xm-direct.solov.cc"),
        ] {
            let route = Route {
                realm: Realm::Xingmang,
                line,
            };
            for (op, path) in [
                (Operation::Submit, "/v1/videos"),
                (Operation::Status("T:1"), "/v1/videos/T%3A1"),
                (Operation::Content("T:1"), "/v1/videos/T%3A1/content"),
            ] {
                assert_eq!(
                    destination(route, op).unwrap().as_str(),
                    format!("https://{host}{path}")
                );
            }
            assert!(
                destination(
                    Route {
                        realm: Realm::Legacy,
                        line
                    },
                    Operation::Submit
                )
                .is_err()
            );
            for id in ["..", "x/y", "x?y", "x#fragment", "x%2fy", "x\n"] {
                assert!(destination(route, Operation::Status(id)).is_err());
            }
        }
    }

    #[test]
    fn remote_downloads_reject_literals_local_hosts_and_reserved_networks_without_dns() {
        for raw in [
            "http://media.test/a",
            "https://u:p@media.test/a",
            "https://@media.test/a",
            "https://media.test/a#x",
            "https://media.test:444",
            "https://127.0.0.1",
            "https://2130706433",
            "https://[::1]",
            "https://8.8.8.8",
            "https://a.local",
            "https://localhost",
            "https://x.internal",
            "https://a.localhost",
            "https://media.test./",
            "https:///media.test/a",
            "https://media.test/a\\b",
        ] {
            assert!(remote(raw).is_err(), "{raw}");
        }
        assert!(remote("https://media.example.test/clip?signature=demo").is_ok());
        for ip in [
            "127.0.0.1",
            "192.168.1.1",
            "198.18.1.2",
            "10.1.2.3",
            "100.64.1.1",
            "169.254.169.254",
            "224.0.0.1",
            "0.0.0.0",
            "::1",
            "::ffff:127.0.0.1",
            "fd00::1",
            "fe80::1",
            "2001:db8::1",
            "2002:1:2::1",
        ] {
            assert!(!public(ip.parse().unwrap()));
        }
        assert!(public("8.8.8.8".parse().unwrap()));
    }
}
