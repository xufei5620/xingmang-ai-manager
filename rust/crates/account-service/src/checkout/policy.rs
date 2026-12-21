//! A browser host may consult this policy for a specific window. It cannot
//! turn a user-provided address into a checkout or an external open request.
use super::{Failure, Target};
use url::{Host, Url};

const ACCOUNT: &str = "https://xm.solov.cc";
const CALLBACK: &str = "https://api.solov.cc";
const ALIPAY_GATEWAY: &str = "https://openapi.alipay.com";
const TITLE: &str = "安全支付 - 星芒AI";

/// Reject ambiguous separators and credential syntax before the URL parser can
/// discard them. In particular, an empty userinfo section must not be accepted.
fn parse(raw: &str, max: usize) -> Option<Url> {
    if raw.is_empty()
        || raw.len() > max
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let (_, tail) = raw.split_once("://")?;
    let authority = tail.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains(['@', '%']) || authority.ends_with(':') {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.port() == Some(0)
        || url.as_str().len() > max
    {
        return None;
    }
    Some(url)
}

fn https_target(raw: &str, max: usize) -> Option<Url> {
    let url = parse(raw, max)?;
    let Host::Domain(domain) = url.host()? else {
        return None;
    };
    if url.scheme() != "https"
        || !domain.contains('.')
        || domain.len() > 253
        || domain.split('.').any(|part| {
            part.is_empty()
                || part.len() > 63
                || part.starts_with('-')
                || part.ends_with('-')
                || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        || [
            ".localhost",
            ".local",
            ".internal",
            ".localdomain",
            ".home.arpa",
        ]
        .iter()
        .any(|suffix| domain.ends_with(suffix))
    {
        return None;
    }
    Some(url)
}

pub(super) fn https(raw: &str, fragment: bool) -> Option<Url> {
    let url = https_target(raw, 2048)?;
    (fragment || url.fragment().is_none()).then_some(url)
}

pub(super) fn qr_code(raw: &str) -> Option<Url> {
    let url = parse(raw, 4096)?;
    match url.scheme() {
        "weixin" if url.host().is_some() => Some(url),
        "https" => https_target(raw, 4096),
        _ => None,
    }
}

pub enum Request<'a> {
    MainFrame(&'a str),
    Redirect(&'a str),
    Resource(&'a str),
    Subframe,
    Popup,
    ExternalApplication,
    Device,
    Permission,
    Download,
    HostBridge,
    DragNavigation,
    DeveloperTools,
    PersistentStorage,
}

/// A separate sandboxed, ephemeral browser context per WindowId is required.
/// QR windows are local, script-free drawings. They need no remote requests.
pub struct WindowPolicy {
    origin: Option<String>,
}

impl WindowPolicy {
    pub(super) fn for_target(target: &Target) -> Result<Self, Failure> {
        let origin = match target {
            Target::Form { action, body } if !body.is_empty() => https(action, false),
            Target::Url(url) => https(url, true),
            Target::Qr { code, .. } if qr_code(code).is_some() => return Ok(Self { origin: None }),
            _ => None,
        }
        .ok_or(Failure::Network)?
        .origin()
        .ascii_serialization();
        Ok(Self {
            origin: Some(origin),
        })
    }

    fn permitted(&self, raw: &str, main: bool) -> Option<Url> {
        let source = self.origin.as_deref()?;
        let url = https_target(raw, 8192)?;
        let origin = url.origin().ascii_serialization();
        let allowed = origin == source
            || (main && matches!(origin.as_str(), ACCOUNT | CALLBACK))
            || (source == ALIPAY_GATEWAY
                && url.port().is_none()
                && url.host_str()?.ends_with(".alipay.com"));
        allowed.then_some(url)
    }

    pub fn allows(&self, request: Request<'_>) -> bool {
        match request {
            Request::MainFrame(raw) | Request::Redirect(raw) => self.permitted(raw, true).is_some(),
            Request::Resource(raw) => self.permitted(raw, false).is_some(),
            _ => false,
        }
    }

    /// No page title, path, query or fragment can reach the host title bar.
    pub fn title(&self, committed: &str) -> String {
        let Some(url) = self.permitted(committed, true) else {
            return TITLE.to_owned();
        };
        if matches!(url.host_str(), Some("xm.solov.cc" | "api.solov.cc")) {
            return TITLE.to_owned();
        }
        let host = &url[url::Position::BeforeHost..url::Position::AfterPort];
        format!("{TITLE}（当前网页：{host}）")
    }
}

pub(super) fn page_hint(snapshot: &str, armed: &mut bool) -> Option<super::CloseReason> {
    use super::CloseReason;
    let snapshot: String = snapshot
        .chars()
        .take(8192)
        .filter(|c| *c == '\n' || !c.is_whitespace())
        .collect();
    if snapshot.to_ascii_lowercase().contains("na:na") {
        return None;
    }
    if !*armed {
        *armed = snapshot.lines().any(has_countdown);
        if !*armed {
            return None;
        }
    }
    for line in snapshot.lines() {
        if matches!(line, "0:00" | "00:00" | "000:00") {
            return Some(CloseReason::PageExpired);
        }
        let Some((prefix, rest)) = ["订单", "支付", "二维码", "交易"]
            .iter()
            .find_map(|prefix| line.strip_prefix(prefix).map(|rest| (*prefix, rest)))
        else {
            continue;
        };
        let word = rest
            .strip_prefix('已')
            .unwrap_or(rest)
            .split(['，', '。', '!', '！', ':', '：'])
            .next()?;
        match (prefix, word) {
            ("交易" | "订单", "关闭") | ("订单" | "支付" | "二维码", "超时" | "过期" | "失效") =>
            {
                return Some(CloseReason::PageExpired);
            }
            ("支付" | "交易" | "订单", "失败") => return Some(CloseReason::PageFailed),
            _ => {}
        }
    }
    None
}

fn has_countdown(line: &str) -> bool {
    line.match_indices([':', '分']).any(|(idx, sep)| {
        let before = line[..idx]
            .bytes()
            .rev()
            .take_while(u8::is_ascii_digit)
            .count();
        if !(1..=3).contains(&before) {
            return false;
        }
        let tail = &line[idx + sep.len()..];
        let after = tail.bytes().take_while(u8::is_ascii_digit).count();
        if sep == ":" {
            after == 2
        } else {
            (1..=2).contains(&after) && tail[after..].starts_with('秒')
        }
    })
}
