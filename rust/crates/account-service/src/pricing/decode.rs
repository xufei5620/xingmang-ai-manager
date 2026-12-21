//! Match new-api's authenticated group_ratio and account-price-list. Keep
//! only bounded model/group labels and numbers. Billing expressions are never
//! executed, stored, logged or sent to a caller.
use super::{Bearer, Directory, Failure, Instant, MAX_BYTES, PriceKind, PriceRow, Realm};
use crate::provision::decode::{label, present};
use serde::{
    Deserialize, Deserializer,
    de::{Error, IgnoredAny, MapAccess, SeqAccess, Visitor},
};
use serde_json::value::RawValue;
use std::{collections::HashSet, fmt};

const MAX_MODELS: usize = 2_000;
const MAX_GROUPS: usize = 64;
const MAX_ROWS: usize = 1_000;

// A large directory can contain many fields we do not use. Bound allocations
// before expanding "all", including for arrays of millions of tiny values.
struct Prefix<'a, const N: usize>(Vec<&'a RawValue>);

impl<'de, const N: usize> Deserialize<'de> for Prefix<'de, N> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct First<const N: usize>;
        impl<'de, const N: usize> Visitor<'de> for First<N> {
            type Value = Prefix<'de, N>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("price array")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut entries = Vec::new();
                while entries.len() < N {
                    let Some(entry) = seq.next_element::<&RawValue>()? else {
                        return Ok(Prefix(entries));
                    };
                    entries.push(entry);
                }
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(Prefix(entries))
            }
        }
        deserializer.deserialize_seq(First::<N>)
    }
}

struct Ratios(Vec<(String, f64)>);

impl<'de> Deserialize<'de> for Ratios {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Entries;
        impl<'de> Visitor<'de> for Entries {
            type Value = Ratios;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("group ratios")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Ratios, A::Error> {
                let mut seen = HashSet::new();
                let mut out = Vec::new();
                for _ in 0..MAX_MODELS {
                    let Some((name, raw)) = map.next_entry::<String, &RawValue>()? else {
                        return Ok(Ratios(out));
                    };
                    if !seen.insert(name.clone()) {
                        return Err(A::Error::custom("ambiguous group ratio"));
                    }
                    if let Some(ratio) = nonnegative(Some(raw)) {
                        out.push((name, ratio));
                    }
                }
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(Ratios(out))
            }
        }
        deserializer.deserialize_map(Entries)
    }
}

#[derive(Deserialize)]
struct Envelope<'a> {
    success: bool,
    code: Option<i64>,
    #[serde(default, deserialize_with = "present")]
    user_id: Option<u64>,
    #[serde(borrow)]
    data: &'a RawValue,
    #[serde(borrow)]
    group_ratio: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Entry<'a> {
    model_name: String,
    #[serde(borrow)]
    quota_type: &'a RawValue,
    #[serde(borrow)]
    model_price: &'a RawValue,
    #[serde(borrow)]
    model_ratio: Option<&'a RawValue>,
    #[serde(borrow)]
    completion_ratio: Option<&'a RawValue>,
    #[serde(borrow)]
    enable_groups: Option<&'a RawValue>,
    #[serde(borrow)]
    billing_mode: Option<&'a RawValue>,
    #[serde(borrow)]
    billing_expr: Option<&'a RawValue>,
    #[serde(borrow)]
    billing_plugin_variants: Option<&'a RawValue>,
}

enum Amount {
    Tiered,
    Call(f64),
    Token { model: f64, completion: f64 },
}

struct Model {
    name: String,
    groups: HashSet<String>,
    amount: Amount,
}

fn number(raw: &RawValue) -> Option<f64> {
    let value = serde_json::from_str::<f64>(raw.get()).ok()?;
    if value == 0.0 {
        // Floating point underflow (e.g. 1e-500) is not a zero price.
        let mantissa = raw.get().split(['e', 'E']).next()?;
        return (!mantissa.bytes().any(|byte| matches!(byte, b'1'..=b'9'))).then_some(0.0);
    }
    value.is_finite().then_some(value)
}

fn nonnegative(raw: Option<&RawValue>) -> Option<f64> {
    number(raw?).filter(|&value| value >= 0.0)
}

fn nonempty(raw: Option<&RawValue>) -> bool {
    raw.and_then(|value| serde_json::from_str::<String>(value.get()).ok())
        .is_some_and(|value| !value.trim().is_empty())
}

fn clean(auth: &Bearer, text: &str, limit: usize) -> bool {
    if !label(text, limit) || text.contains(auth.token.as_str()) {
        return false;
    }
    let lower = text.to_ascii_lowercase();
    ![
        "api_key=",
        "api-key=",
        "access_token=",
        "authorization:",
        "cookie:",
        "password=",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
}

fn model(auth: &Bearer, raw: &RawValue, seen: &mut HashSet<String>) -> Option<Model> {
    if !raw.get().starts_with('{') {
        return None;
    }
    let item: Entry<'_> = serde_json::from_str(raw.get()).ok()?;
    let quota_type = number(item.quota_type)?;
    let model_price = number(item.model_price)?;
    let name = item.model_name.trim();
    if !clean(auth, name, 200) || !seen.insert(name.to_owned()) {
        return None;
    }
    let enabled = serde_json::from_str::<Prefix<MAX_GROUPS>>(item.enable_groups?.get()).ok()?;
    let groups: HashSet<_> = enabled
        .0
        .into_iter()
        .filter_map(|raw| serde_json::from_str::<String>(raw.get()).ok())
        .filter(|group| clean(auth, group, 128))
        .map(|group| group.trim().to_owned())
        .collect();
    if groups.is_empty() {
        return None;
    }
    let tiered = nonempty(item.billing_expr)
        || nonempty(item.billing_mode)
        || item.billing_plugin_variants.is_some_and(|raw| {
            raw.get()
                .strip_prefix('[')
                .is_some_and(|tail| !tail.trim_start().starts_with(']'))
        });
    let amount = if tiered {
        Amount::Tiered
    } else if quota_type == 1.0 && model_price >= 0.0 {
        Amount::Call(model_price)
    } else if quota_type == 0.0 {
        Amount::Token {
            model: nonnegative(item.model_ratio)?,
            completion: nonnegative(item.completion_ratio).unwrap_or(1.0),
        }
    } else {
        return None;
    };
    Some(Model {
        name: name.to_owned(),
        groups,
        amount,
    })
}

pub(super) fn rounded(value: f64) -> f64 {
    let result = (value * 1e10).round() / 1e10;
    // Preserve a tiny positive amount rather than making it look free.
    if result == 0.0 && value > 0.0 {
        value
    } else {
        result
    }
}

fn multiplied(base: f64, ratio: f64, limit: f64) -> Option<f64> {
    let value = base * ratio;
    if value == 0.0 && base > 0.0 && ratio > 0.0 {
        return None;
    }
    (value.is_finite() && (0.0..=limit).contains(&value)).then(|| rounded(value))
}

impl Amount {
    fn price(&self, ratio: f64) -> Option<PriceKind> {
        Some(match *self {
            Self::Tiered => PriceKind::Tiered,
            Self::Call(one) => PriceKind::Call {
                per_call: multiplied(one, ratio, 1_000.0)?,
            },
            Self::Token { model, completion } => {
                // new-api ratio 1 is USD 0.002 per thousand tokens.
                let input = multiplied(model * 2.0, ratio, 10_000.0)?;
                let output = multiplied(input, completion, 10_000.0)?;
                PriceKind::Token { input, output }
            }
        })
    }
}

fn chinese_first(value: &str) -> (bool, String) {
    let cjk = value.starts_with(|c| matches!(c, '\u{3400}'..='\u{9fff}' | '\u{f900}'..='\u{faff}'));
    (!cjk, value.to_lowercase())
}

pub(super) fn directory(auth: &Bearer, bytes: &[u8]) -> Result<Directory, Failure> {
    if auth.account.realm() != Realm::Xingmang {
        return Err(Failure::WrongRealm);
    }
    if bytes.len() > MAX_BYTES || !bytes.trim_ascii_start().starts_with(b"{") {
        return Err(Failure::Network);
    }
    let env: Envelope<'_> = serde_json::from_slice(bytes).map_err(|_| Failure::Network)?;
    if !env.success || env.code.is_some() {
        return Err(Failure::Network);
    }
    if env.user_id.is_some_and(|id| id != auth.account.user_id()) {
        return Err(Failure::Stale);
    }
    let items =
        serde_json::from_str::<Prefix<MAX_MODELS>>(env.data.get()).map_err(|_| Failure::Network)?;
    let mut ratios = match env.group_ratio {
        Some(raw) if raw.get().starts_with('{') => {
            serde_json::from_str::<Ratios>(raw.get())
                .map_err(|_| Failure::Network)?
                .0
        }
        _ => Vec::new(),
    };
    ratios.retain(|(group, _)| clean(auth, group, 128) && group.trim() == group);
    ratios.sort_by_cached_key(|(name, _)| chinese_first(name));
    let mut seen = HashSet::new();
    let mut models: Vec<_> = items
        .0
        .into_iter()
        .filter_map(|row| model(auth, row, &mut seen))
        .collect();
    models.sort_by_cached_key(|m| m.name.to_lowercase());

    // Sorted traversal limits memory to the published rows even if thousands
    // of "all" models are enabled for thousands of different groups.
    let mut rows = Vec::new();
    let mut groups = Vec::new();
    'groups: for (group, ratio) in ratios {
        let first = rows.len();
        for model in &models {
            if !model.groups.contains("all") && !model.groups.contains(&group) {
                continue;
            }
            let Some(kind) = model.amount.price(ratio) else {
                continue;
            };
            if rows.len() == first {
                groups.push(group.clone());
            }
            rows.push(PriceRow {
                model: model.name.clone(),
                group: group.clone(),
                ratio,
                kind,
            });
            if rows.len() == MAX_ROWS {
                break 'groups;
            }
        }
    }
    Ok(Directory {
        account: auth.account,
        rows,
        groups,
        loaded: Instant::now(),
    })
}
