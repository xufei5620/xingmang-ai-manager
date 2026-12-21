//! Retain the legacy server's decimal literal. New API amounts only round
//! once, to the nearest whole quota unit, before review and submission.
use super::{Problem, Transfer};
use serde_json::value::RawValue;

pub(super) const SAFE_MAX: u64 = (1 << 53) - 1;

#[derive(PartialEq, Eq)]
pub(super) enum Available {
    Quota { units: u64, per_dollar: u64 },
    Dollars(String),
}

pub(super) struct Selection {
    pub transfer: Transfer,
    pub dollars: String,
    pub exceeds: bool,
}

impl Available {
    pub fn matches_remainder(&self, transfer: Transfer, after: &Self) -> bool {
        match (self, transfer, after) {
            (
                Self::Quota { units, per_dollar },
                Transfer::Quota(sent),
                Self::Quota {
                    units: left,
                    per_dollar: refreshed,
                },
            ) => per_dollar == refreshed && units.checked_sub(sent) == Some(*left),
            (Self::Dollars(_), Transfer::Legacy, Self::Dollars(left)) => left == "0",
            _ => false,
        }
    }

    pub fn dollars(&self) -> String {
        match self {
            Self::Dollars(value) => value.clone(),
            Self::Quota { units, per_dollar } => dollars(*units, *per_dollar),
        }
    }

    pub fn select(&self, input: &str) -> Result<Selection, Problem> {
        match self {
            Self::Dollars(value) => {
                if value == "0" {
                    return Err(Problem::Empty);
                }
                // Sub2API only accepts an empty JSON object. The disabled
                // amount field is never authoritative, even if edited.
                Ok(Selection {
                    transfer: Transfer::Legacy,
                    dollars: value.clone(),
                    exceeds: false,
                })
            }
            Self::Quota { units, per_dollar } => {
                if *units == 0 {
                    return Err(Problem::Empty);
                }
                let (quota, exceeds) =
                    convert(input, *per_dollar, *units).ok_or(Problem::Amount)?;
                Ok(Selection {
                    transfer: Transfer::Quota(quota),
                    dollars: dollars(quota, *per_dollar),
                    exceeds,
                })
            }
        }
    }
}

fn convert(input: &str, unit: u64, available: u64) -> Option<(u64, bool)> {
    if input.len() > 64 || !(1..=SAFE_MAX).contains(&unit) {
        return None;
    }
    let text = input.trim();
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
    if text.is_empty()
        || text.ends_with('.')
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let whole = if whole.is_empty() {
        0
    } else {
        whole.parse::<u64>().ok()?
    };
    let fraction = fraction.trim_end_matches('0');
    if fraction.len() > 18 {
        return None;
    }
    let tail = if fraction.is_empty() {
        0
    } else {
        fraction.parse::<u128>().ok()?
    };
    let scale = 10u128.pow(fraction.len() as u32);
    let integer = whole.checked_mul(unit)?;
    if integer > SAFE_MAX {
        return None;
    }
    let exact = u128::from(integer) * scale + tail * u128::from(unit);
    let rounded = u64::try_from((exact + scale / 2) / scale).ok()?;
    (1..=SAFE_MAX)
        .contains(&rounded)
        .then_some((rounded, exact > u128::from(available) * scale))
}

pub(super) fn dollars(quota: u64, unit: u64) -> String {
    // 18 decimal places round-trip even a 53-bit conversion factor. For
    // recurring fractions truncate on the affordable side, never above it.
    let quotient = quota / unit;
    let remainder = u128::from(quota % unit);
    if remainder == 0 {
        return quotient.to_string();
    }
    let fraction = remainder * 10u128.pow(18) / u128::from(unit);
    format!("{quotient}.{fraction:018}")
        .trim_end_matches('0')
        .to_owned()
}

/// RawValue has already validated the JSON number grammar. Normalize
/// exponent and trailing zeros before comparing two whole-balance reads.
/// Bound expansion independently of the size of the HTTP reply.
pub(super) fn decimal(raw: &RawValue) -> Option<String> {
    let literal = raw.get();
    if literal.len() > 128 || !literal.as_bytes().first()?.is_ascii_digit() {
        return None;
    }
    let (base, exponent) = match literal.split_once(['e', 'E']) {
        Some((base, power)) => (base, power.parse::<i32>().ok()?),
        None => (literal, 0),
    };
    let (whole, fraction) = base.split_once('.').unwrap_or((base, ""));
    let mut digits = format!("{whole}{fraction}");
    if digits.bytes().all(|b| b == b'0') {
        return Some("0".into());
    }
    let point = (whole.len() as i32).checked_add(exponent)?;
    if !(-128..=128).contains(&point) {
        return None;
    }
    if point <= 0 {
        digits.insert_str(
            0,
            &format!("0.{}", "0".repeat(point.unsigned_abs() as usize)),
        );
    } else if point as usize >= digits.len() {
        digits.push_str(&"0".repeat(point as usize - digits.len()));
    } else {
        digits.insert(point as usize, '.');
    }
    let (integer, fractional) = digits.split_once('.').unwrap_or((&digits, ""));
    let integer = integer.trim_start_matches('0');
    let integer = if integer.is_empty() { "0" } else { integer };
    let fractional = fractional.trim_end_matches('0');
    Some(if fractional.is_empty() {
        integer.to_owned()
    } else {
        format!("{integer}.{fractional}")
    })
}
