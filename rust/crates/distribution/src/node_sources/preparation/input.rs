//! Every redirect is checked against the same resource before a new GET.
//! Metadata and package bodies share the size, length and cancellation checks.

use super::{BLOCK, Result, running, tools};
use crate::{Order, node_sources::Resource, transfer};
use std::{fs::File, io::Read, path::Path, sync::atomic::AtomicBool, time::Duration};
use tokio::time::timeout;

pub(super) const NETWORK: &str = "未能从当前来源读取 Node.js 安装文件，请检查网络。";
const RESPONSE: &str = "Node.js 来源返回了非预期的文件或重定向。";
const FILE: &str = "无法读取完整的 Node.js 安装文件。";
const LENGTH: &str = "Node.js 文件大小超出限制或与声明不一致。";
const HEADER: Duration = Duration::from_secs(30);
const IDLE: Duration = Duration::from_secs(180);

#[derive(Clone, Copy)]
pub(super) enum Input<'a> {
    Online(Order),
    Local(&'a Path),
    #[cfg(test)]
    Fixture {
        mirror: &'a Path,
        official: &'a Path,
    },
}

struct Body<'a> {
    max: u64,
    total: Option<u64>,
    bytes: u64,
    cancel: &'a AtomicBool,
}

impl<'a> Body<'a> {
    fn new(item: &Resource, total: Option<u64>, cancel: &'a AtomicBool) -> Result<Self> {
        let max = item.max_bytes as u64;
        if total.is_some_and(|len| len == 0 || len > max) {
            return Err(LENGTH);
        }
        Ok(Self {
            max,
            total,
            bytes: 0,
            cancel,
        })
    }

    fn push(&mut self, bytes: &[u8]) -> Result<()> {
        running(self.cancel)?;
        let limit = self.total.unwrap_or(self.max);
        if bytes.len() as u64 > limit - self.bytes {
            return Err(LENGTH);
        }
        self.bytes += bytes.len() as u64;
        Ok(())
    }

    fn finish(self) -> Result<Option<u64>> {
        running(self.cancel)?;
        if self.bytes == 0 || self.total.is_some_and(|n| n != self.bytes) {
            return Err(LENGTH);
        }
        Ok(self.total)
    }
}

impl Input<'_> {
    pub(super) fn metadata(self, item: Resource, cancel: &AtomicBool) -> Result<Vec<u8>> {
        let mut raw = Vec::new();
        self.receive(&item, cancel, |chunk, _| {
            raw.extend_from_slice(chunk);
            Ok(())
        })?;
        Ok(raw)
    }

    pub(super) fn receive(
        self,
        item: &Resource,
        cancel: &AtomicBool,
        mut sink: impl FnMut(&[u8], Option<u64>) -> Result<()>,
    ) -> Result<Option<u64>> {
        running(cancel)?;
        match self {
            #[cfg(test)]
            Self::Fixture { mirror, official } => {
                let root = if item.url().starts_with(crate::node_sources::MIRROR) {
                    mirror
                } else if item.url().starts_with(crate::node_sources::OFFICIAL) {
                    official
                } else {
                    panic!("unexpected Node.js source")
                };
                Self::Local(root).receive(item, cancel, sink)
            }
            Self::Local(root) => {
                tools::check_directory(root)?;
                let filename = item
                    .url()
                    .rsplit('/')
                    .next()
                    .filter(|s| crate::unpack::valid_component(s))
                    .ok_or(FILE)?;
                let path = root.join(filename);
                let mut file: File = tools::open_source(&path)?;
                let total = Some(file.metadata().map_err(|_| FILE)?.len());
                let mut body = Body::new(item, total, cancel)?;
                let mut buffer = vec![0; BLOCK];
                loop {
                    running(cancel)?;
                    let n = file.read(&mut buffer).map_err(|_| FILE)?;
                    if n == 0 {
                        break;
                    }
                    body.push(&buffer[..n])?;
                    sink(&buffer[..n], total)?;
                }
                tools::same_file(&path, &file)?;
                body.finish()
            }
            Self::Online(_) => transfer::run(cancel, async {
                timeout(item.timeout(), async {
                    let mut stream = timeout(HEADER, response(item))
                        .await
                        .map_err(|_| NETWORK)??;
                    let mut body = Body::new(item, stream.content_length(), cancel)?;
                    loop {
                        let chunk = timeout(IDLE, stream.chunk())
                            .await
                            .map_err(|_| NETWORK)?
                            .map_err(|_| NETWORK)?;
                        let Some(chunk) = chunk else { break };
                        body.push(&chunk)?;
                        sink(&chunk, body.total)?;
                    }
                    body.finish()
                })
                .await
                .map_err(|_| NETWORK)?
            }),
        }
    }
}

fn next(
    item: &Resource,
    status: u16,
    headers: &reqwest::header::HeaderMap,
    redirects: usize,
) -> Result<Option<String>> {
    use reqwest::header::{CONTENT_ENCODING, CONTENT_RANGE, LOCATION};
    let mut locations = headers.get_all(LOCATION).iter();
    let location = locations.next();
    if locations.next().is_some() {
        return Err(RESPONSE);
    }
    match status {
        200 if location.is_none()
            && !headers.contains_key(CONTENT_RANGE)
            && headers
                .get_all(CONTENT_ENCODING)
                .iter()
                .all(|v| v.as_bytes().eq_ignore_ascii_case(b"identity")) =>
        {
            Ok(None)
        }
        301 | 302 | 303 | 307 | 308 => {
            let raw = location.and_then(|v| v.to_str().ok()).ok_or(RESPONSE)?;
            item.validate_url(raw, redirects + 1)?;
            Ok(Some(raw.to_owned()))
        }
        _ => Err(RESPONSE),
    }
}

async fn response(item: &Resource) -> Result<reqwest::Response> {
    let mut url = item.url().to_owned();
    for redirects in 0..=2 {
        item.validate_url(&url, redirects)?;
        let reply = transfer::get(&url, item.timeout(), "*/*")
            .await
            .map_err(|_| NETWORK)?;
        item.validate_url(reply.url().as_str(), redirects)?;
        let Some(target) = next(item, reply.status().as_u16(), reply.headers(), redirects)? else {
            return Ok(reply);
        };
        url = target;
    }
    Err(RESPONSE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::node_sources::{Platform, Target};
    use reqwest::header::{CONTENT_ENCODING, HeaderMap, LOCATION};

    fn item() -> Resource {
        Target::new(Platform::Windows, "x64")
            .unwrap()
            .downloads(Order::MirrorFirst)[0]
            .index()
            .unwrap()
    }

    #[test]
    fn headers_are_bound_to_a_complete_identity_response_and_one_exact_redirect() {
        let item = item();
        let mut headers = HeaderMap::new();
        assert_eq!(next(&item, 200, &headers, 0), Ok(None));
        assert!(next(&item, 206, &headers, 0).is_err());
        headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
        assert!(next(&item, 200, &headers, 0).is_err());
        let cdn = "https://cdn.npmmirror.com/binaries/node/index.json";
        headers.clear();
        headers.insert(LOCATION, cdn.parse().unwrap());
        assert_eq!(next(&item, 302, &headers, 0), Ok(Some(cdn.to_owned())));
        assert!(next(&item, 302, &headers, 2).is_err());
        headers.append(LOCATION, cdn.parse().unwrap());
        assert!(next(&item, 302, &headers, 0).is_err());
        headers.insert(
            LOCATION,
            "https://other.invalid/index.json".parse().unwrap(),
        );
        assert!(next(&item, 302, &headers, 0).is_err());
    }

    #[test]
    fn rejects_a_short_or_oversized_stream_before_untrusted_data_reaches_the_sink() {
        let cancel = AtomicBool::new(false);
        let item = item();
        assert!(Body::new(&item, Some(item.max_bytes as u64 + 1), &cancel).is_err());
        let mut body = Body::new(&item, Some(3), &cancel).unwrap();
        body.push(b"ab").unwrap();
        assert_eq!(body.push(b"cd"), Err(LENGTH));
        assert_eq!(body.finish(), Err(LENGTH));
        let mut body = Body::new(&item, None, &cancel).unwrap();
        assert!(body.push(&vec![0; item.max_bytes + 1]).is_err());
    }
}
