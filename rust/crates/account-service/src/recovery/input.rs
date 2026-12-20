use super::{RECOVERY_ORIGIN, Secret};
use xingmang_account_core::{
    Confirmation, Failure, RecoveryError, RecoverySource, normalize_login_identifier,
    recovery_email, validate_new_password, validate_recovery_code,
};
use zeroize::Zeroizing;

pub(super) fn address(input: &str) -> Result<Secret, Failure> {
    let invalid = Failure::InvalidRecoveryEmail;
    if input.len() > 1024 || input.chars().any(char::is_control) {
        return Err(invalid);
    }
    let email = recovery_email(input).ok_or(invalid)?.to_lowercase();
    if email.encode_utf16().count() > 254 || email.len() > 320 {
        return Err(invalid);
    }
    Ok(Secret::new(email))
}

pub(super) fn chosen(password: &str, confirm: &str) -> Result<Secret, Failure> {
    let confirmation = if confirm.is_empty() {
        Confirmation::Empty
    } else if confirm == password {
        Confirmation::Matches
    } else {
        Confirmation::Different
    };
    if !validate_new_password(password.encode_utf16().count(), confirmation).is_empty()
        || password.chars().any(char::is_control)
    {
        return Err(Failure::InvalidIdentifier);
    }
    Ok(Secret::new(password.to_owned()))
}

// account-core deliberately returns no secret. After its origin and uniqueness
// checks, extract the sole form-encoded parameter without navigating the link.
// Never infer the reset address from an email= parameter.
pub(super) fn token(input: &str) -> Result<Secret, RecoveryError> {
    if input.len() > 8192 {
        return Err(RecoveryError::InvalidCode);
    }
    let source = validate_recovery_code(input, RECOVERY_ORIGIN)?;
    let input = input.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let value = match source {
        RecoverySource::Code => Secret::new(input.to_owned()),
        RecoverySource::Link => {
            let (_, query) = input.split_once('?').ok_or(RecoveryError::MissingCode)?;
            let query = query.split('#').next().unwrap_or_default();
            let raw = query
                .split('&')
                .find_map(|pair| {
                    let (key, value) = pair.split_once('=')?;
                    (decode(key)?.as_str() == "token").then_some(value)
                })
                .ok_or(RecoveryError::MissingCode)?;
            decode(raw).ok_or(RecoveryError::InvalidCode)?
        }
    };
    if value.encode_utf16().count() > 256 {
        return Err(RecoveryError::InvalidCode);
    }
    Ok(value)
}

fn decode(raw: &str) -> Option<Secret> {
    let mut source = raw.bytes();
    let mut data = Zeroizing::new(Vec::with_capacity(raw.len()));
    while let Some(byte) = source.next() {
        data.push(match byte {
            b'+' => b' ',
            b'%' => {
                let hi = char::from(source.next()?).to_digit(16)?;
                let lo = char::from(source.next()?).to_digit(16)?;
                (hi * 16 + lo) as u8
            }
            _ => byte,
        });
    }
    Some(Secret::new(std::str::from_utf8(&data).ok()?.to_owned()))
}

pub(super) fn same_address(email: &str, other: Option<&str>) -> bool {
    other.is_some_and(|value| normalize_login_identifier(value).is_ok_and(|id| id == email))
}
