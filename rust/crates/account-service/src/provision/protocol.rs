//! Closed set of account-service operations. None of the path components
//! (including the numeric ID) are accepted from a text field or a response URL.
use super::decode::{self, Groups, Row};
use crate::{AccountId, Failure, Realm, encode, transport::Body};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::borrow::Cow;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use xingmang_cli_config::managed::{ManagedCreation, ManagedLimits, ManagedQuota};
use zeroize::Zeroizing;

const MAX_ID: u64 = 9_007_199_254_740_991;

pub(crate) enum Op {
    Groups,
    Page(usize),
    Create(Realm, Body),
    EndTime(u64, Body),
    Detail(u64),
}
impl Op {
    pub(crate) fn path(&self, site: Realm) -> Result<Cow<'static, str>, Failure> {
        use Realm::*;
        match (site, self) {
            (_, Self::Page(n)) if !(1..=1000).contains(n) => Err(Failure::InvalidIdentifier),
            (_, Self::Detail(n) | Self::EndTime(n, _)) if !(1..=MAX_ID).contains(n) => {
                Err(Failure::InvalidIdentifier)
            }
            (_, Self::EndTime(_, b) | Self::Create(_, b)) if b.is_empty() || b.len() > 8192 => {
                Err(Failure::InvalidIdentifier)
            }
            (_, Self::Create(expected, _)) if site != *expected => Err(Failure::WrongRealm),
            (Xingmang, Self::Groups) => Ok("/api/user/self/groups".into()),
            (Legacy, Self::Groups) => Ok("/api/v1/groups/available".into()),
            (Xingmang, Self::Page(_) | Self::Create(..)) => Ok("/api/token/".into()),
            (Legacy, Self::Page(_) | Self::Create(..)) => Ok("/api/v1/keys".into()),
            (Legacy, Self::EndTime(id, _) | Self::Detail(id)) => {
                Ok(format!("/api/v1/keys/{id}").into())
            }
            (Xingmang, Self::Detail(id)) => Ok(format!("/api/token/{id}/key").into()),
            (Xingmang, Self::EndTime(..)) => Err(Failure::WrongRealm),
        }
    }
    #[cfg(any(test, feature = "https"))]
    pub(crate) fn query(&self, site: Realm) -> Vec<(&'static str, String)> {
        match self {
            Self::Page(n) => vec![
                (
                    if site == Realm::Legacy { "page" } else { "p" },
                    n.to_string(),
                ),
                ("page_size", "100".into()),
            ],
            _ => vec![],
        }
    }
    #[cfg(feature = "https")]
    pub(crate) fn method(&self, site: Realm) -> reqwest::Method {
        match self {
            Self::Create(..) => reqwest::Method::POST,
            Self::Detail(_) if site == Realm::Xingmang => reqwest::Method::POST,
            Self::EndTime(..) => reqwest::Method::PUT,
            _ => reqwest::Method::GET,
        }
    }
    #[cfg(feature = "https")]
    pub(crate) fn body(self) -> Option<Body> {
        match self {
            Self::Create(_, body) | Self::EndTime(_, body) => Some(body),
            _ => None,
        }
    }
}

fn remaining(quota: ManagedQuota) -> Result<u64, Failure> {
    match quota {
        ManagedQuota::Unlimited => Ok(0),
        ManagedQuota::Remaining(n) if (1..=MAX_ID).contains(&n) => Ok(n),
        _ => Err(Failure::Restricted),
    }
}

// Historical balances are microdollars inside this service. Emit an exact
// decimal JSON number. Never round a customer's cap upward via a float.
pub(crate) fn dollars(quota: ManagedQuota) -> Result<Box<RawValue>, Failure> {
    let n = remaining(quota)?;
    let value = if n == 0 {
        "0".to_owned()
    } else {
        format!("{}.{:06}", n / 1_000_000, n % 1_000_000)
    };
    RawValue::from_string(value).map_err(|_| Failure::InvalidIdentifier)
}

pub(super) fn create(
    site: Realm,
    groups: &Groups,
    request: &ManagedCreation,
    now: u64,
) -> Result<Op, Failure> {
    create_key(
        site,
        groups,
        &request.name,
        &request.group,
        request.limits,
        now,
    )
}

pub(crate) fn create_key(
    site: Realm,
    groups: &Groups,
    name: &str,
    group: &str,
    limits: ManagedLimits,
    now: u64,
) -> Result<Op, Failure> {
    if name.trim().is_empty()
        || name.chars().any(char::is_control)
        || name.encode_utf16().count() > if site == Realm::Legacy { 100 } else { 50 }
        || group.is_empty()
        || group.encode_utf16().count() > 128
        || !groups.candidates.iter().any(|c| c.name == group)
    {
        return Err(Failure::InvalidIdentifier);
    }
    let end = limits.expires_at;
    if end.is_some_and(|end| end <= now || end > 253_402_300_799) {
        return Err(Failure::Restricted);
    }
    let body = match site {
        Realm::Xingmang => {
            #[derive(Serialize)]
            struct New<'a> {
                name: &'a str,
                group: &'a str,
                remain_quota: u64,
                unlimited_quota: bool,
                expired_time: i64,
            }
            encode(&New {
                name,
                group,
                remain_quota: remaining(limits.quota)?,
                unlimited_quota: limits.quota == ManagedQuota::Unlimited,
                expired_time: end.map_or(-1, |n| n as i64),
            })?
        }
        Realm::Legacy => {
            #[derive(Serialize)]
            struct Legacy<'a> {
                name: &'a str,
                group_id: u64,
                quota: Box<RawValue>,
                #[serde(skip_serializing_if = "Option::is_none")]
                expires_in_days: Option<u64>,
            }
            let days = end.map(|t| (t - now).div_ceil(86400));
            if days.is_some_and(|n| n > 365000) {
                return Err(Failure::Restricted);
            }
            encode(&Legacy {
                name,
                group_id: groups.legacy_id(group).ok_or(Failure::WrongRealm)?,
                quota: dollars(limits.quota)?,
                expires_in_days: days,
            })?
        }
    };
    Ok(Op::Create(site, body))
}

/// The older site creates in days and requires a second, exact expiration
/// write. Only the freshly returned ID can be amended by this operation.
pub(super) fn end_time(
    row: &Row,
    requested: &ManagedCreation,
    now: u64,
) -> Result<Option<Op>, Failure> {
    precise_expiry(
        row,
        &requested.name,
        &requested.group,
        requested.limits,
        now,
    )
}

pub(crate) fn precise_expiry(
    row: &Row,
    name: &str,
    group: &str,
    limits: ManagedLimits,
    now: u64,
) -> Result<Option<Op>, Failure> {
    let Some(end) = limits.expires_at else {
        return Ok(None);
    };
    if row.account.realm() != Realm::Legacy
        || row.name != name
        || row.group != group
        || row.limits.quota != limits.quota
        || end <= now
        || end > 253_402_300_799
    {
        return Err(Failure::Restricted);
    }
    #[derive(Serialize)]
    struct Adjust<'a> {
        name: &'a str,
        group_id: u64,
        quota: Box<RawValue>,
        expires_at: String,
    }
    let expires_at = OffsetDateTime::from_unix_timestamp(end as i64)
        .map_err(|_| Failure::InvalidIdentifier)?
        .format(&Rfc3339)
        .map_err(|_| Failure::InvalidIdentifier)?;
    let body = encode(&Adjust {
        name: &row.name,
        group_id: row.group_id.ok_or(Failure::InvalidIdentifier)?,
        quota: dollars(limits.quota)?,
        expires_at,
    })?;
    Ok(Some(Op::EndTime(row.id, body)))
}

pub(crate) fn new_receipt(account: AccountId, raw: &[u8]) -> Result<(), Failure> {
    #[derive(Deserialize)]
    struct Receipt {
        success: bool,
        code: Option<i64>,
        user_id: Option<u64>,
    }
    let result: Receipt = serde_json::from_slice(raw).map_err(|_| Failure::Network)?;
    if account.realm() != Realm::Xingmang
        || !result.success
        || result.code.is_some()
        || result.user_id.is_some_and(|id| id != account.user_id())
    {
        return Err(Failure::Restricted);
    }
    Ok(())
}

pub(crate) fn legacy_receipt(
    account: AccountId,
    groups: &Groups,
    raw: &[u8],
) -> Result<Row, Failure> {
    if account.realm() != Realm::Legacy {
        return Err(Failure::WrongRealm);
    }
    decode::legacy_row(account, groups, decode::payload(account, raw)?)
}

pub(crate) fn credential(
    groups: &Groups,
    checked: &Row,
    raw: &[u8],
    now: u64,
) -> Result<Zeroizing<String>, Failure> {
    let data = decode::payload(checked.account, raw)?;
    let legacy = checked.account.realm() == Realm::Legacy;
    if legacy {
        let again = decode::legacy_row(checked.account, groups, data)?;
        if again.id != checked.id
            || again.group_id != checked.group_id
            || again.group != checked.group
            || again.name != checked.name
            || again.status != checked.status
            || again.restricted
            || again.limits != checked.limits
            || again.limits.expires_at.is_some_and(|n| n <= now)
            || matches!(
                again.limits.quota,
                ManagedQuota::Remaining(0) | ManagedQuota::Unknown
            )
        {
            return Err(Failure::Restricted);
        }
    }
    selected_secret(checked.account, checked.id, data)
}

pub(crate) fn selected_secret(
    account: AccountId,
    id: u64,
    data: &RawValue,
) -> Result<Zeroizing<String>, Failure> {
    let legacy = account.realm() == Realm::Legacy;
    #[derive(Deserialize)]
    struct Detail<'a> {
        key: &'a str,
        id: Option<u64>,
        user_id: Option<u64>,
    }
    let text = if !legacy && data.get().starts_with('"') {
        serde_json::from_str::<&str>(data.get()).map_err(|_| Failure::Network)?
    } else {
        let item: Detail<'_> = serde_json::from_str(data.get()).map_err(|_| Failure::Network)?;
        if item.id.is_some_and(|given| given != id)
            || item.user_id.is_some_and(|uid| uid != account.user_id())
        {
            return Err(Failure::Stale);
        }
        item.key
    };
    let text = if legacy { text } else { text.trim() };
    if !(8..=4096).contains(&text.len())
        || text.contains('*')
        || text.contains("...")
        || !text.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(Failure::Restricted);
    }
    let mut key = Zeroizing::new(String::with_capacity(text.len() + 3));
    if !legacy && !text.starts_with("sk-") {
        key.push_str("sk-");
    }
    key.push_str(text);
    if key.len() > 4096 {
        return Err(Failure::Restricted);
    }
    Ok(key)
}
