use super::{Action, Problem, Result, Session, now, object, receipt};
use crate::{Failure, Realm};
use serde::Deserialize;
use serde_json::value::RawValue;
use std::{
    collections::HashSet,
    net::IpAddr,
    sync::{Arc, Weak},
};
use zeroize::Zeroizing;

pub(super) struct Page {
    generation: Arc<()>,
    can_revoke: bool,
}

/// UI rows are safe to display. Only a non-current row has a revocation
/// target, and it is usable only on the page and login that issued it.
#[derive(Clone)]
pub struct Device {
    pub current: bool,
    pub kind: String,
    ip: Option<IpAddr>,
    last_active: Option<u64>,
    target: Option<Arc<Zeroizing<String>>>,
    page: Weak<()>,
}

impl Device {
    pub fn activity(&self) -> String {
        self.activity_at(now() / 1000)
    }

    fn activity_at(&self, seconds: u64) -> String {
        if self.current {
            return "正在使用".into();
        }
        let elapsed = self.last_active.map(|at| seconds.saturating_sub(at));
        let when = elapsed.map(|n| match n {
            0..300 => "刚刚活动".into(),
            300..3600 => format!("{} 分钟前活动", n / 60),
            3600..86400 => format!("{} 小时前活动", n / 3600),
            _ => format!("{} 天前活动", n / 86400),
        });
        [when, self.ip.map(|ip| ip.to_string())]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" · ")
    }
}

pub(super) fn valid_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && matches!(bytes[14], b'1'..=b'8')
        && matches!(bytes[19].to_ascii_lowercase(), b'8' | b'9' | b'a' | b'b')
        && bytes.iter().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                *b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

// Render only fixed labels. A user-agent may contain untrusted or private
// text, and an IP field is displayed only after strict address parsing.
fn label(agent: &str) -> String {
    let agent = agent.trim().to_ascii_lowercase();
    let has = |patterns: &[&str]| patterns.iter().any(|s| agent.contains(s));
    let client = if has(&["xingmang-ai-manager"]) {
        "星芒AI管理工具"
    } else if has(&["micromessenger"]) {
        "微信"
    } else if has(&["qqbrowser/"]) {
        "QQ 浏览器"
    } else if has(&["edge/", "edg/", "edga/", "edgios/"]) {
        "Edge 浏览器"
    } else if has(&["opr/"]) {
        "Opera 浏览器"
    } else if has(&["firefox/", "fxios/"]) {
        "Firefox 浏览器"
    } else if has(&["chrome/", "crios/"]) {
        "Chrome 浏览器"
    } else if has(&["version/"]) && has(&["safari/"]) {
        "Safari 浏览器"
    } else if agent.starts_with("mozilla/") {
        "浏览器"
    } else {
        return "其他设备".into();
    };
    let system = [
        ("iphone", "iPhone"),
        ("ipad", "iPad"),
        ("android", "安卓手机"),
        ("windows", "Windows 电脑"),
        ("macintosh", "Mac"),
        ("mac os x", "Mac"),
        ("cros", "Chromebook"),
        ("linux", "Linux 电脑"),
    ]
    .into_iter()
    .find_map(|(token, label)| agent.contains(token).then_some(label));
    system.map_or_else(|| client.into(), |os| format!("{client} · {os}"))
}

#[derive(Deserialize)]
struct Row<'a> {
    sid: &'a str,
    current: bool,
    #[serde(borrow)]
    user_agent: Option<&'a RawValue>,
    #[serde(borrow)]
    ip: Option<&'a RawValue>,
    #[serde(borrow)]
    last_active_at: Option<&'a RawValue>,
}

fn string(raw: Option<&RawValue>, limit: usize) -> Option<Zeroizing<String>> {
    let data = raw?.get();
    if data.len() > 6 * limit + 2 {
        return None;
    }
    serde_json::from_str::<String>(data)
        .ok()
        .map(Zeroizing::new)
        .filter(|s| s.len() <= limit)
}

fn count(raw: &RawValue) -> Option<u64> {
    let data = raw.get();
    let number = data
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(data);
    if number.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    number.parse().ok().filter(|n| *n < 1_u64 << 53)
}

fn rows(data: &RawValue, page: &Arc<()>) -> Result<Vec<Device>> {
    let raw: Vec<&RawValue> =
        serde_json::from_str(data.get()).map_err(|_| Problem::InvalidDevices)?;
    if raw.len() > 100 {
        return Err(Problem::InvalidDevices);
    }
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for raw in raw {
        let Some(row) = object::<Row<'_>>(raw) else {
            continue;
        };
        let sid = row.sid.trim();
        if !valid_id(sid) {
            continue;
        }
        if !seen.insert(sid.to_ascii_lowercase()) {
            return Err(Problem::InvalidDevices);
        }
        result.push(Device {
            current: row.current,
            kind: label(
                string(row.user_agent, 512)
                    .as_deref()
                    .map_or("", String::as_str),
            ),
            ip: string(row.ip, 128).and_then(|text| text.trim().parse().ok()),
            last_active: row
                .last_active_at
                .and_then(count)
                .filter(|n| (1..=253_402_300_799).contains(n)),
            target: (!row.current).then(|| Arc::new(Zeroizing::new(sid.to_owned()))),
            page: Arc::downgrade(page),
        });
    }
    Ok(result)
}

impl Session {
    fn check_device_access(&self) -> Result<()> {
        if self.personal_auth()?.account.realm() != Realm::Xingmang {
            return Err(Problem::DevicesUnsupported);
        }
        Ok(())
    }

    pub(super) fn forget_devices(&mut self) {
        if let Ok(page) = self.personal.devices.get_mut() {
            *page = None;
        }
    }

    pub fn devices(&self) -> Result<Vec<Device>> {
        self.check_device_access()?;
        let page = Arc::new(());
        *self.personal.devices.lock().map_err(|_| Failure::Busy)? = Some(Page {
            generation: page.clone(),
            can_revoke: false,
        });
        let response = self.personal_call(Action::List)?;
        self.check_device_access()?;
        let data = receipt(Realm::Xingmang, &response, false)?.ok_or(Problem::InvalidDevices)?;
        let list = rows(data, &page)?;
        let mut current = self.personal.devices.lock().map_err(|_| Failure::Busy)?;
        let entry = current
            .as_mut()
            .filter(|entry| Arc::ptr_eq(&entry.generation, &page))
            .ok_or(Failure::Stale)?;
        entry.can_revoke = list.iter().any(|device| !device.current);
        Ok(list)
    }

    /// Call only after the user has confirmed the selected row. A rejected
    /// or ambiguous write also consumes the selection. Re-read before retry.
    pub fn revoke_device(&mut self, device: &Device) -> Result<u64> {
        #[derive(Deserialize)]
        struct Removed<'a> {
            revoked_sid: &'a str,
            current: bool,
        }
        self.check_device_access()?;
        let id = device.target.as_deref().ok_or(Problem::CurrentDevice)?;
        if device.current {
            return Err(Problem::CurrentDevice);
        }
        let page = self.personal.devices.get_mut().map_err(|_| Failure::Busy)?;
        if !page.as_ref().is_some_and(|p| {
            p.can_revoke && Weak::ptr_eq(&Arc::downgrade(&p.generation), &device.page)
        }) {
            return Err(Failure::Stale.into());
        }
        *page = None;
        let response = self.personal_call(Action::One(id))?;
        let removed: Removed<'_> = receipt(Realm::Xingmang, &response, true)?
            .and_then(object)
            .ok_or(Problem::Unconfirmed)?;
        if removed.current {
            self.retire_login();
            return Err(Failure::SessionLost.into());
        }
        if removed.revoked_sid != id.as_str() {
            return Err(Problem::Unconfirmed);
        }
        Ok(1)
    }

    /// A successful list with at least one other device and explicit host
    /// confirmation are prerequisites for this all-other-devices operation.
    pub fn revoke_other_devices(&mut self) -> Result<u64> {
        #[derive(Deserialize)]
        struct Removed<'a> {
            #[serde(borrow)]
            revoked_count: &'a RawValue,
        }
        self.check_device_access()?;
        self.personal
            .devices
            .get_mut()
            .map_err(|_| Failure::Busy)?
            .take()
            .filter(|p| p.can_revoke)
            .ok_or(Failure::Stale)?;
        let response = self.personal_call(Action::Others)?;
        let removed: Removed<'_> = receipt(Realm::Xingmang, &response, true)?
            .and_then(object)
            .ok_or(Problem::Unconfirmed)?;
        count(removed.revoked_count).ok_or(Problem::Unconfirmed)
    }
}
