//! Decode only the answer for the selected account endpoint. The checkout
//! shape, method and navigation origins never come from an account UI event.
use super::*;
use serde::{Deserialize, Deserializer, de};
use serde_json::Value;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use url::form_urlencoded;

const MAX_RESPONSE: usize = 256 * 1024;
const MAX_FORM: usize = 64 * 1024;

#[derive(Deserialize)]
struct Envelope {
    #[serde(default, deserialize_with = "crate::provision::decode::present")]
    success: Option<bool>,
    message: Option<String>,
    #[serde(default, deserialize_with = "crate::provision::decode::present")]
    code: Option<i64>,
    url: Option<String>,
    method: Option<String>,
    #[serde(default, deserialize_with = "crate::provision::decode::present")]
    user_id: Option<u64>,
    #[serde(default, deserialize_with = "crate::provision::decode::present")]
    kind: Option<String>,
    data: Fields,
}

// Duplicate fields, particularly trade numbers, must not be interpreted
// differently by a JSON decoder and a payment form decoder. Keep input order.
struct Fields(Vec<(String, Value)>);

impl<'de> Deserialize<'de> for Fields {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> de::Visitor<'de> for Visitor {
            type Value = Fields;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("checkout fields")
            }
            fn visit_map<M: de::MapAccess<'de>>(self, mut map: M) -> Result<Fields, M::Error> {
                let mut items = Vec::new();
                while let Some(key) = map.next_key::<String>()? {
                    if items.len() == 128 || items.iter().any(|(k, _)| k == &key) {
                        return Err(de::Error::custom("invalid checkout fields"));
                    }
                    items.push((key, map.next_value()?));
                }
                Ok(Fields(items))
            }
        }
        d.deserialize_map(Visitor)
    }
}

impl Fields {
    fn get(&self, key: &str) -> Option<&Value> {
        self.0
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value)
    }

    fn text(&self, key: &str) -> Result<Option<&str>, Failure> {
        match self.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text)),
            _ => Err(Failure::Network),
        }
    }

    fn form(&self, action: &str) -> Result<Target, Failure> {
        let action = policy::https(action, false).ok_or(Failure::Network)?;
        if !(1..=64).contains(&self.0.len()) {
            return Err(Failure::Network);
        }
        let mut serializer = form_urlencoded::Serializer::new(String::new());
        let mut size = 0;
        for (key, value) in &self.0 {
            if !(1..=80).contains(&key.len())
                || !key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
            {
                return Err(Failure::Network);
            }
            let number;
            let text = match value {
                Value::String(text) => text.as_str(),
                Value::Number(n) => {
                    number = if n.is_f64() {
                        n.as_f64().ok_or(Failure::Network)?.to_string()
                    } else {
                        n.to_string()
                    };
                    &number
                }
                _ => return Err(Failure::Network),
            };
            size += key.len() + text.len();
            if size > MAX_FORM || text.encode_utf16().count() > 4096 {
                return Err(Failure::Network);
            }
            serializer.append_pair(key, text);
        }
        let body = Zeroizing::new(serializer.finish());
        if body.len() > MAX_FORM {
            return Err(Failure::Network);
        }
        Ok(Target::Form {
            action: Zeroizing::new(action.into()),
            body,
        })
    }

    fn qr(&self, fallback: Option<f64>) -> Result<Target, Failure> {
        let code = self
            .text("qr_code")?
            .and_then(policy::qr_code)
            .ok_or(Failure::Network)?;
        let amount = match self
            .get("pay_amount")
            .filter(|v| !v.is_null())
            .or_else(|| self.get("amount"))
        {
            Some(value) if !value.is_null() => value.as_f64(),
            _ => fallback,
        }
        .filter(|v| v.is_finite() && *v > 0.0 && *v <= 1_000_000.0)
        .ok_or(Failure::Network)?;
        let currency = self.text("currency")?.unwrap_or("CNY");
        if !(1..=8).contains(&currency.len()) || !currency.bytes().all(|b| b.is_ascii_alphabetic())
        {
            return Err(Failure::Network);
        }
        Ok(Target::Qr {
            code: Zeroizing::new(code.into()),
            amount,
            currency: currency.to_ascii_uppercase(),
        })
    }
}

fn link(raw: Option<&str>) -> Result<Target, Failure> {
    let url = raw
        .and_then(|v| policy::https(v, true))
        .ok_or(Failure::Network)?;
    Ok(Target::Url(Zeroizing::new(url.into())))
}

fn deadline(text: &str) -> Result<u64, Failure> {
    if text.len() > 64 {
        return Err(Failure::Network);
    }
    let date = OffsetDateTime::parse(text, &Rfc3339).map_err(|_| Failure::Network)?;
    let millis = date.unix_timestamp_nanos() / 1_000_000;
    if !(1..=32_503_680_000_000).contains(&millis) {
        return Err(Failure::Network);
    }
    Ok(millis as u64)
}

pub(super) fn parse(
    account: AccountId,
    active: &Weak<()>,
    raw: &str,
    purpose: Purpose,
    provider: &str,
    fallback: Option<f64>,
) -> Result<Ticket, Failure> {
    if active.strong_count() == 0 {
        return Err(Failure::Stale);
    }
    if raw.len() > MAX_RESPONSE {
        return Err(Failure::Network);
    }
    let response: Envelope = serde_json::from_str(raw).map_err(|_| Failure::Network)?;
    let data = &response.data;
    if response.user_id.is_some_and(|id| id != account.user_id())
        || data
            .get("user_id")
            .is_some_and(|v| v.as_u64() != Some(account.user_id()))
    {
        return Err(Failure::Stale);
    }
    let realm = account.realm();
    let (target, trade_key) = match realm {
        Realm::Xingmang => {
            let success = response.success.unwrap_or_else(|| {
                response
                    .message
                    .as_deref()
                    .is_some_and(|m| m.eq_ignore_ascii_case("success"))
            });
            if !success || response.code.is_some() {
                return Err(Failure::Network);
            }
            if provider == "epay" {
                let action = response.url.as_deref().ok_or(Failure::Network)?;
                (data.form(action)?, "out_trade_no")
            } else {
                let key = match provider {
                    "stripe" => "pay_link",
                    "creem" | "waffo-pancake" => "checkout_url",
                    _ => return Err(Failure::InvalidIdentifier),
                };
                (link(data.text(key)?)?, "order_id")
            }
        }
        Realm::Legacy => {
            let order_type = match purpose {
                Purpose::Topup => "balance",
                Purpose::Subscription => "subscription",
            };
            if response.code != Some(0)
                || response.success.is_some()
                || provider != "epay"
                || data.text("order_type")?.is_some_and(|v| v != order_type)
            {
                return Err(Failure::Network);
            }
            let target = match data.text("pay_url")?.filter(|text| !text.is_empty()) {
                Some(raw) => link(Some(raw))?,
                None => data.qr(fallback)?,
            };
            (target, "out_trade_no")
        }
    };
    let (kind, method) = match &target {
        Target::Form { .. } => ("form", Some("POST")),
        Target::Url(_) => ("url", Some("GET")),
        Target::Qr { .. } => ("qrcode", None),
    };
    if response.kind.as_deref().is_some_and(|v| v != kind)
        || data.text("kind")?.is_some_and(|v| v != kind)
        || response
            .method
            .as_deref()
            .is_some_and(|v| Some(v) != method)
        || (kind != "form" && response.url.is_some())
    {
        return Err(Failure::Network);
    }
    let trade_no = data.text(trade_key)?;
    if trade_no.is_some_and(|v| match realm {
        Realm::Xingmang => !valid_trade_no(v),
        Realm::Legacy => !valid_legacy_trade_no(v),
    }) {
        return Err(Failure::Network);
    }
    let expires_at = data.text("expires_at")?;
    let deadline_ms = expires_at.map(deadline).transpose()?;
    if active.strong_count() == 0 {
        return Err(Failure::Stale);
    }
    Ok(Ticket {
        account,
        active: active.clone(),
        purpose,
        trade_no: trade_no.map(str::to_owned),
        expires_at: expires_at.map(str::to_owned),
        deadline_ms,
        target,
    })
}
