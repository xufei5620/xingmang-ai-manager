use super::{MAX_ID, MAX_TIME, Problem, Realm, Result, decode};
use xingmang_cli_config::managed::ManagedQuota;

#[derive(Clone, PartialEq, Eq)]
pub enum Limit {
    Unlimited,
    Dollars(String),
}

impl Default for Limit {
    fn default() -> Self {
        Self::Dollars("10".into())
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum Expiry {
    #[default]
    Never,
    Days30,
    Days90,
    /// Unix seconds, after the host has resolved the user's local date.
    At(u64),
}

impl Expiry {
    pub fn resolve(self, now: u64) -> Result<Option<u64>> {
        let seconds = match self {
            Self::Never => return Ok(None),
            Self::At(t) => t,
            Self::Days30 => now.checked_add(30 * 86400).ok_or(Problem::Date)?,
            Self::Days90 => now.checked_add(90 * 86400).ok_or(Problem::Date)?,
        };
        if seconds <= now || seconds > MAX_TIME {
            return Err(Problem::Date);
        }
        Ok(Some(seconds))
    }
}

#[derive(Clone, Default)]
pub struct NewKey {
    pub name: String,
    pub group: String,
    pub limit: Limit,
    pub expiry: Expiry,
}

/// None means preserve the value from the *next* server read. In particular,
/// untouched text rounded for display can never become a replacement cap.
#[derive(Clone, Default)]
pub struct Changes {
    pub name: Option<String>,
    pub group: Option<String>,
    pub limit: Option<Limit>,
    pub expiry: Option<Expiry>,
}

pub(super) fn name(site: Realm, input: &str) -> Result<&str> {
    let value = input.trim();
    if site == Realm::Xingmang && value.len() > 50 {
        return Err(Problem::NameTooLong);
    }
    if !decode::label(value, 100) {
        return Err(Problem::Name);
    }
    Ok(value)
}

pub(super) fn group(input: &str) -> Result<&str> {
    let value = input.trim();
    decode::label(value, 128)
        .then_some(value)
        .ok_or(Problem::Group)
}

/// The caret is a UTF-8 byte offset into value (GPUI). Run on committed
/// replacements only, never on an IME's intermediate marked text.
pub struct NameEdit {
    pub value: String,
    pub caret: usize,
}

pub fn limit_name_edit(realm: Realm, previous: &str, next: &str) -> Option<NameEdit> {
    let width = |s: &str| {
        if realm == Realm::Xingmang {
            s.len()
        } else {
            s.encode_utf16().count()
        }
    };
    let limit = if realm == Realm::Xingmang { 50 } else { 100 };
    if width(next) <= limit {
        return None;
    }
    let mut head = previous
        .chars()
        .zip(next.chars())
        .take_while(|(x, y)| x == y)
        .map(|(c, _)| c.len_utf8())
        .sum::<usize>();
    let mut end = next.len()
        - previous[head..]
            .chars()
            .rev()
            .zip(next[head..].chars().rev())
            .take_while(|(x, y)| x == y)
            .map(|(c, _)| c.len_utf8())
            .sum::<usize>();
    if width(&next[..head]) + width(&next[end..]) > limit {
        head = 0;
        end = next.len();
    }
    let mut room = limit - width(&next[..head]) - width(&next[end..]);
    let mut caret = head;
    for c in next[head..end].chars() {
        let size = if realm == Realm::Xingmang {
            c.len_utf8()
        } else {
            c.len_utf16()
        };
        if size > room {
            break;
        }
        room -= size;
        caret += c.len_utf8();
    }
    Some(NameEdit {
        value: format!("{}{}", &next[..caret], &next[end..]),
        caret,
    })
}

impl Limit {
    // Keep the decimal exact up to the final new-api rounding boundary.
    // There is no conversion from an empty/partly typed amount to unlimited.
    #[cfg(test)]
    pub(super) fn quota(&self, site: Realm, unit: u64) -> Result<ManagedQuota> {
        self.with_unit(site, || Ok(unit))
    }

    pub(super) fn with_unit(
        &self,
        site: Realm,
        load: impl FnOnce() -> Result<u64>,
    ) -> Result<ManagedQuota> {
        let Self::Dollars(input) = self else {
            return Ok(ManagedQuota::Unlimited);
        };
        let text = input.trim();
        if text.is_empty() || text.len() > 64 || text.ends_with('.') {
            return Err(Problem::Amount);
        }
        let (whole, fractional) = text.split_once('.').unwrap_or((text, ""));
        if !whole
            .bytes()
            .chain(fractional.bytes())
            .all(|b| b.is_ascii_digit())
        {
            return Err(Problem::Amount);
        }
        let fraction = fractional.trim_end_matches('0');
        // The account service represents legacy balances in microdollars.
        // Refuse unsupported fractions instead of silently changing the cap.
        if fraction.len() > if site == Realm::Legacy { 6 } else { 18 } {
            return Err(Problem::Amount);
        }
        let integer = if whole.is_empty() {
            0
        } else {
            whole.parse::<u64>().map_err(|_| Problem::Amount)?
        };
        let tail = if fraction.is_empty() {
            0
        } else {
            fraction.parse::<u128>().map_err(|_| Problem::Amount)?
        };
        if integer == 0 && tail == 0 {
            return Err(Problem::Amount);
        }
        let unit = load()?;
        let divisor = 10u128.pow(fraction.len() as u32);
        let units = u128::from(integer) * u128::from(unit)
            + (tail * u128::from(unit) + divisor / 2) / divisor;
        if !(1..=u128::from(MAX_ID)).contains(&units) {
            return Err(Problem::Amount);
        }
        Ok(ManagedQuota::Remaining(units as u64))
    }
}
