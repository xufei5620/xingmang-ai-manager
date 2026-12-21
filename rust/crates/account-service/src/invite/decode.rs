//! Select only bounded display fields from the account-specific envelope.
//! Never expose a server message, unmasked address, or raw account response.
use super::{
    Available, Bearer, Details, Failure, Invitee, Problem, Realm, Result,
    amount::{SAFE_MAX, decimal, dollars},
};
use crate::{
    Line, Route,
    provision::decode::{label, present},
};
use serde::Deserialize;
use serde_json::value::RawValue;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use url::form_urlencoded;
use xingmang_billing_core::calendar::Calendar;

#[derive(Deserialize)]
struct Envelope<'a> {
    #[serde(default, deserialize_with = "present")]
    success: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    code: Option<i64>,
    #[serde(default, deserialize_with = "present")]
    user_id: Option<u64>,
    #[serde(default, borrow, deserialize_with = "present")]
    data: Option<&'a RawValue>,
}

fn envelope<'a>(auth: &Bearer, raw: &'a str) -> Result<Option<&'a RawValue>> {
    if !raw.trim_start().starts_with('{') {
        return Err(Failure::Network.into());
    }
    let env: Envelope<'_> = serde_json::from_str(raw).map_err(|_| Failure::Network)?;
    if env.user_id.is_some_and(|id| id != auth.account.user_id()) {
        return Err(Failure::Stale.into());
    }
    match (auth.account.realm(), env.success, env.code) {
        (Realm::Xingmang, Some(true), None) => Ok(env.data),
        (Realm::Legacy, None, Some(0)) if env.data.is_some() => Ok(env.data),
        (Realm::Xingmang, Some(false), None) => Err(Problem::Refused),
        (Realm::Legacy, None, Some(code)) if code != 0 => Err(Problem::Refused),
        _ => Err(Failure::Network.into()),
    }
}

pub(super) fn receipt(auth: &Bearer, raw: &str) -> Result<()> {
    let data = envelope(auth, raw).map_err(|error| match error {
        Problem::Refused => error,
        _ => Problem::Unconfirmed,
    })?;
    if let Some(data) = data.filter(|value| value.get().starts_with('{')) {
        #[derive(Deserialize)]
        struct Receipt {
            #[serde(default, deserialize_with = "present")]
            user_id: Option<u64>,
        }
        let receipt: Receipt =
            serde_json::from_str(data.get()).map_err(|_| Problem::Unconfirmed)?;
        if receipt
            .user_id
            .is_some_and(|id| id != auth.account.user_id())
        {
            return Err(Problem::Unconfirmed);
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct Affiliate<'a> {
    #[serde(default, deserialize_with = "present")]
    id: Option<u64>,
    #[serde(default, deserialize_with = "present")]
    user_id: Option<u64>,
    #[serde(borrow)]
    aff_code: Option<&'a RawValue>,
    aff_count: Option<u64>,
    #[serde(borrow)]
    aff_quota: Option<&'a RawValue>,
    #[serde(borrow)]
    aff_history_quota: Option<&'a RawValue>,
    #[serde(borrow)]
    effective_rebate_rate_percent: Option<&'a RawValue>,
    #[serde(borrow)]
    invitees: Option<&'a RawValue>,
}

fn text(auth: &Bearer, raw: Option<&RawValue>, max: usize) -> Option<String> {
    let value: String = serde_json::from_str(raw?.get()).ok()?;
    let clean = value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    (label(clean, max) && !clean.contains(auth.token.as_str())).then(|| clean.to_owned())
}

fn link(realm: Realm, code: &str) -> String {
    // Sharing always uses the public site, including for a direct-line login.
    let host = Route {
        realm,
        line: Line::Primary,
    }
    .host();
    let mut query = form_urlencoded::Serializer::new(String::new());
    query.append_pair("aff", code);
    format!("https://{host}/register?{}", query.finish())
}

fn units(raw: Option<&RawValue>) -> Result<u64> {
    let Some(value) = raw else {
        return Ok(0);
    };
    let quota: u64 = serde_json::from_str(value.get()).map_err(|_| Failure::Network)?;
    (quota <= SAFE_MAX)
        .then_some(quota)
        .ok_or_else(|| Failure::Network.into())
}

fn usd(raw: Option<&RawValue>) -> Result<String> {
    match raw {
        None => Ok("0".into()),
        Some(value) => decimal(value).ok_or_else(|| Failure::Network.into()),
    }
}

pub(super) fn details(auth: &Bearer, raw: &str, unit: u64) -> Result<Details> {
    let data = envelope(auth, raw)?.ok_or(Failure::Network)?;
    if !data.get().starts_with('{') {
        return Err(Failure::Network.into());
    }
    let row: Affiliate<'_> = serde_json::from_str(data.get()).map_err(|_| Failure::Network)?;
    let account = auth.account;
    let realm = account.realm();
    if (realm == Realm::Xingmang && row.id != Some(account.user_id()))
        || row.user_id.is_some_and(|id| id != account.user_id())
    {
        return Err(Failure::Stale.into());
    }
    let count = row.aff_count.unwrap_or_default();
    if count > SAFE_MAX || !(1..=SAFE_MAX).contains(&unit) {
        return Err(Failure::Network.into());
    }
    let (amount, history, invitees) = match realm {
        Realm::Xingmang => (
            Available::Quota {
                units: units(row.aff_quota)?,
                per_dollar: unit,
            },
            dollars(units(row.aff_history_quota)?, unit),
            Vec::new(),
        ),
        Realm::Legacy => (
            Available::Dollars(usd(row.aff_quota)?),
            usd(row.aff_history_quota)?,
            records(auth, row.invitees),
        ),
    };
    let code = text(auth, row.aff_code, 32);
    let link = code.as_deref().map(|code| link(realm, code));
    Ok(Details {
        account,
        code,
        link,
        count,
        available: amount.dollars(),
        amount,
        history,
        rate_percent: row
            .effective_rebate_rate_percent
            .and_then(decimal)
            .filter(|s| s != "0"),
        invitees,
    })
}

fn mask(value: &str) -> String {
    if crate::is_email(value)
        && let Some((name, domain)) = value.split_once('@')
    {
        let mut chars = name.chars();
        if let (Some(first), Some(last)) = (chars.next(), chars.next_back()) {
            return format!("{first}***{last}@{domain}");
        }
    }
    "***".into()
}

fn records(auth: &Bearer, raw: Option<&RawValue>) -> Vec<Invitee> {
    #[derive(Deserialize)]
    struct Entry<'a> {
        user_id: u64,
        #[serde(borrow)]
        email: Option<&'a RawValue>,
        #[serde(borrow)]
        username: Option<&'a RawValue>,
        #[serde(borrow)]
        created_at: Option<&'a RawValue>,
        #[serde(borrow)]
        total_rebate: Option<&'a RawValue>,
    }
    let Some(items) = raw.and_then(|v| serde_json::from_str::<Vec<&RawValue>>(v.get()).ok()) else {
        return Vec::new();
    };
    let clock = Calendar::local((crate::now() / 1000) as i64).ok();
    items
        .into_iter()
        .take(100)
        .filter_map(|item| {
            if !item.get().starts_with('{') {
                return None;
            }
            let row: Entry<'_> = serde_json::from_str(item.get()).ok()?;
            if !(1..=SAFE_MAX).contains(&row.user_id) {
                return None;
            }
            let created_at = text(auth, row.created_at, 64).and_then(|value| {
                let date = OffsetDateTime::parse(&value, &Rfc3339).ok()?;
                clock.as_ref()?.date(date.unix_timestamp())
            });
            Some(Invitee {
                user_id: row.user_id,
                email: text(auth, row.email, 320).map(|email| mask(&email)),
                username: text(auth, row.username, 128).map(|name| {
                    if name.contains('@') {
                        mask(&name)
                    } else {
                        name
                    }
                }),
                created_at,
                total_rebate: usd(row.total_rebate).ok()?,
            })
        })
        .collect()
}
