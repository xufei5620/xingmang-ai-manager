//! One paid POST to the session route. Only the separate, unauthenticated
//! media GET may follow a link, under a fresh DNS pin at each redirect.
use super::{
    Encoded, ImageAccess, Picture, Problem, Reply, Stage,
    protocol::Endpoint,
    response::{MAX_RESPONSE, checked},
};
use crate::{
    chat_stream::ERROR_BYTES,
    transport::{Body, Route},
};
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
use xingmang_media::MAX_IMAGE_BYTES;
use zeroize::Zeroizing;

fn run<T>(future: impl Future<Output = Result<T, Problem>>) -> Result<T, Problem> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return Err(Problem::Busy);
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| Problem::Offline)?;
    let result = runtime.block_on(future);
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
        .timeout(budget)
        .connect_timeout(budget.min(Duration::from_secs(15)))
}

fn destination(route: Route, endpoint: Endpoint) -> Result<Url, Problem> {
    let host = route.host();
    let path = endpoint.path();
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

fn media_type(response: &Response) -> Result<String, Problem> {
    let mut values = response.headers().get_all(CONTENT_TYPE).iter();
    let value = match values.next() {
        Some(header) => header.to_str().map_err(|_| Problem::InvalidImage)?,
        None => "",
    };
    if values.next().is_some() {
        return Err(Problem::InvalidImage);
    }
    Ok(value
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase())
}

enum ReadError {
    Network,
    Limit,
}

async fn bounded(mut response: Response, limit: usize) -> Result<Body, ReadError> {
    if response
        .content_length()
        .is_some_and(|len| len > limit as u64)
    {
        return Err(ReadError::Limit);
    }
    let mut result = Body::default();
    while let Some(chunk) = response.chunk().await.map_err(|_| ReadError::Network)? {
        if chunk.len() > limit - result.len() {
            return Err(ReadError::Limit);
        }
        result.extend_from_slice(&chunk)
    }
    Ok(result)
}

pub(super) fn post(
    access: &ImageAccess,
    mut request: Encoded,
    deadline: Instant,
    begin: &mut dyn FnMut() -> Result<(), Problem>,
    emit: &mut dyn FnMut(Stage),
) -> Result<Reply, Problem> {
    let route = access.permit.owner.route;
    if route.realm != access.permit.account().realm()
        || route.line != access.permit.line()
        || access.key_id.is_none()
        || !access.permit.owner.wire.online()
    {
        return Err(Problem::Offline);
    }
    let url = destination(route, request.endpoint)?;
    let secret = Zeroizing::new(format!("Bearer {}", access.key.as_str()));
    let mut auth = HeaderValue::from_bytes(secret.as_bytes()).map_err(|_| Problem::Offline)?;
    auth.set_sensitive(true);
    run(async {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or(Problem::Timeout)?;
        let builder = client(remaining)
            .build()
            .map_err(|_| Problem::Offline)?
            .post(url.clone())
            .header(CONTENT_TYPE, request.content_type)
            .header(ACCEPT, "application/json")
            .header(CACHE_CONTROL, "no-store")
            .header(AUTHORIZATION, auth)
            .body(std::mem::take(&mut *request.body));
        // Recheck cancellation, login, key and deadline at the send boundary.
        begin()?;
        let response = builder.send().await.map_err(|err| {
            if err.is_connect() && !err.is_timeout() {
                Problem::Offline
            } else {
                Problem::Unconfirmed
            }
        })?;
        if response.url() != &url || response.status().is_redirection() {
            return Err(Problem::Unconfirmed);
        }
        emit(Stage::Processing);
        let status = response.status().as_u16();
        let relay_id = response
            .headers()
            .get("x-oneapi-request-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|v| relay_id_safe(v, access))
            .map(str::to_owned);
        let success = (200..300).contains(&status);
        if success {
            let kind = media_type(&response).map_err(|_| Problem::Unconfirmed)?;
            if kind != "application/json"
                && !(kind.starts_with("application/") && kind.ends_with("+json"))
            {
                return Err(Problem::Unconfirmed);
            }
        }
        emit(Stage::Downloading);
        let body = match bounded(response, if success { MAX_RESPONSE } else { ERROR_BYTES }).await {
            Ok(data) => data,
            Err(_) if (400..500).contains(&status) => Body::default(),
            Err(_) => return Err(Problem::Unconfirmed),
        };
        Ok(Reply {
            status,
            body,
            relay_id,
        })
    })
}

fn relay_id_safe(value: &str, access: &ImageAccess) -> bool {
    let key = access.key.strip_prefix("sk-").unwrap_or(&access.key);
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        && !value.to_ascii_lowercase().contains("sk-")
        && !value.contains(key)
        && access
            .permit
            .authorized()
            .is_ok_and(|auth| !value.contains(auth.token.as_str()))
}

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(address) => !matches!(
            address.octets(),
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
        IpAddr::V6(address) => {
            let [a, b, ..] = address.segments();
            (0x2000..=0x3fff).contains(&a)
                && !matches!(
                    (a, b),
                    (0x2001, 0..=0x1ff | 0xdb8) | (0x2002, _) | (0x3fff, 0..=0xfff)
                )
        }
    }
}

fn remote(raw: &str) -> Result<Url, Problem> {
    if raw.len() > 4096
        || !raw.starts_with("https://")
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(Problem::InvalidImage);
    }
    let url = Url::parse(raw).map_err(|_| Problem::InvalidImage)?;
    let host = url.host_str().ok_or(Problem::InvalidImage)?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.port().is_some()
        || url.as_str().len() > 4096
        || host.ends_with('.')
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host
            .trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .is_ok_and(|ip| !public(ip))
    {
        return Err(Problem::InvalidImage);
    }
    Ok(url)
}

#[derive(Debug, Eq, PartialEq)]
enum GetFailure {
    Transient,
    Expired,
    Invalid,
}

async fn addresses(url: &Url) -> Result<Vec<SocketAddr>, GetFailure> {
    let host = url
        .host_str()
        .ok_or(GetFailure::Invalid)?
        .trim_matches(['[', ']']);
    let addresses: Vec<_> = tokio::net::lookup_host((host, 443))
        .await
        .map_err(|_| GetFailure::Transient)?
        .take(33)
        .collect();
    if addresses.is_empty() || addresses.len() > 32 || addresses.iter().any(|a| !public(a.ip())) {
        return Err(GetFailure::Invalid);
    }
    Ok(addresses)
}

fn status_failure(status: u16, manual: bool) -> GetFailure {
    match status {
        403 | 404 | 410 if manual => GetFailure::Expired,
        403 | 404 | 408 | 425 | 429 | 500..=599 => GetFailure::Transient,
        410 => GetFailure::Expired,
        _ => GetFailure::Invalid,
    }
}

async fn fetch(url: &Url, manual: bool, budget: Duration) -> Result<Picture, GetFailure> {
    let mut url = url.clone();
    let mut visited = Vec::new();
    for hop in 0..=3 {
        if visited.contains(&url) {
            return Err(GetFailure::Invalid);
        }
        visited.push(url.clone());
        let host = url.host_str().ok_or(GetFailure::Invalid)?;
        let approved = addresses(&url).await?;
        let response = client(budget)
            .resolve_to_addrs(host, &approved)
            .build()
            .map_err(|_| GetFailure::Invalid)?
            .get(url.clone())
            .header(ACCEPT, "image/png,image/jpeg,image/webp")
            .send()
            .await
            .map_err(|_| GetFailure::Transient)?;
        if response.url() != &url
            || !response
                .remote_addr()
                .is_some_and(|a| approved.contains(&a))
        {
            return Err(GetFailure::Invalid);
        }
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) && hop < 3 {
            let mut targets = response.headers().get_all(LOCATION).iter();
            let target = targets
                .next()
                .and_then(|v| v.to_str().ok())
                .ok_or(GetFailure::Invalid)?;
            if targets.next().is_some()
                || target.len() > 4096
                || target.contains('\\')
                || target.chars().any(|c| c.is_control() || c.is_whitespace())
            {
                return Err(GetFailure::Invalid);
            }
            let next = url.join(target).map_err(|_| GetFailure::Invalid)?;
            url = remote(next.as_str()).map_err(|_| GetFailure::Invalid)?;
            continue;
        }
        if status != 200 {
            return Err(status_failure(status, manual));
        }
        let kind = media_type(&response).map_err(|_| GetFailure::Invalid)?;
        let mime = match kind.as_str() {
            "" | "application/octet-stream" => None,
            "image/jpg" => Some("image/jpeg"),
            "image/png" | "image/jpeg" | "image/webp" => Some(kind.as_str()),
            _ => return Err(GetFailure::Invalid),
        };
        let mut bytes = bounded(response, MAX_IMAGE_BYTES)
            .await
            .map_err(|e| match e {
                ReadError::Limit => GetFailure::Invalid,
                ReadError::Network => GetFailure::Transient,
            })?;
        if bytes.is_empty() {
            return Err(GetFailure::Transient);
        }
        return checked(std::mem::take(&mut *bytes), mime).map_err(|_| GetFailure::Invalid);
    }
    Err(GetFailure::Invalid)
}

pub(super) fn download(link: &str, manual: bool) -> Result<Picture, Problem> {
    let url = remote(link)?;
    let budget = Duration::from_secs(120);
    run(async {
        timeout(budget, async {
            let mut delays = [2, 5, 10, 20].into_iter();
            loop {
                match fetch(&url, manual, budget).await {
                    Ok(picture) => return Ok(picture),
                    Err(GetFailure::Invalid) => return Err(Problem::InvalidImage),
                    Err(GetFailure::Expired) => return Err(Problem::DownloadExpired),
                    Err(GetFailure::Transient) => {
                        if manual {
                            return Err(Problem::DownloadHeld);
                        }
                        let delay = delays.next().ok_or(Problem::DownloadHeld)?;
                        tokio::time::sleep(Duration::from_secs(delay)).await;
                    }
                }
            }
        })
        .await
        .unwrap_or(Err(Problem::DownloadHeld))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Realm;
    use xingmang_route_policy::Line;

    #[test]
    fn endpoint_is_fixed_to_the_authenticated_site_line_and_operation() {
        for (realm, line, host) in [
            (Realm::Xingmang, Line::Primary, "xm.solov.cc"),
            (Realm::Xingmang, Line::Direct, "xm-direct.solov.cc"),
            (Realm::Legacy, Line::Primary, "api.solov.cc"),
            (Realm::Legacy, Line::Direct, "api-direct.solov.cc"),
        ] {
            for endpoint in [Endpoint::Generations, Endpoint::Edits, Endpoint::Chat] {
                let url = destination(Route { realm, line }, endpoint).unwrap();
                assert_eq!(url.as_str(), format!("https://{host}{}", endpoint.path()))
            }
        }
    }

    #[test]
    fn download_rechecks_public_https_address_and_has_no_implicit_paid_retry() {
        for url in [
            "http://example.test",
            "https://localhost",
            "https://sub.localhost/a",
            "https://xn.test:444",
            "https://u:p@xn.test",
            "https://127.0.0.1",
            "https://[::1]",
            "https://[::ffff:127.0.0.1]",
            "https://xn.test/a#fragment",
            "https://169.254.169.254",
            "https://2130706433",
            "https://10.0.0.1",
            "https://[2001:db8::1]",
        ] {
            assert!(remote(url).is_err(), "{url}");
        }
        assert!(remote("https://assets.example.test/item?q=sample").is_ok());
        for ip in [
            "198.18.1.2",
            "100.65.0.1",
            "172.21.0.1",
            "224.0.0.9",
            "192.168.2.4",
            "198.51.100.2",
            "203.0.113.24",
            "fd00::1",
            "fe80::1",
            "2002:1:2::1",
        ] {
            assert!(!public(ip.parse().unwrap()))
        }
        assert!(public("8.8.8.8".parse().unwrap()));
        for code in [403, 404, 410] {
            assert_eq!(status_failure(code, true), GetFailure::Expired);
        }
    }
}
