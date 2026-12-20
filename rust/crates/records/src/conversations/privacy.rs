//! Persistent/exported text goes through the same pass, including attachment
//! names, attachment text and generated titles. Live prompts remain untouched.
use serde::Serializer;
use std::borrow::Cow;

pub(super) fn serialize<S: Serializer>(s: &str, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&redact(s))
}

fn prefix(s: &str, start: &str) -> bool {
    s.get(..start.len())
        .is_some_and(|part| part.eq_ignore_ascii_case(start))
}

fn token(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~' | '+' | '/' | '=')
}

// Keep unambiguous code references without exempting arbitrary word-like
// credentials, quoted passwords or URL query values. The outer scanner will
// still inspect the expression for independently recognizable secret shapes.
fn code_reference(name: &str, raw: &str) -> bool {
    if raw.len() > 256 {
        return false;
    }
    let quote = raw
        .chars()
        .next()
        .filter(|c| matches!(c, '"' | '\'' | '\u{60}'));
    let word = if let Some(quote) = quote {
        let Some(inner) = raw[1..].strip_suffix(quote) else {
            return false;
        };
        inner
    } else {
        raw.trim_end_matches([')', '}', '"', '\'', '\u{60}', ',', ';'])
    };
    let word = word.strip_prefix("Bearer ").unwrap_or(word);
    let identifier = |s: &str| {
        s.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    };
    if word.is_empty() && quote.is_some()
        || word.strip_prefix('$').is_some_and(|s| {
            identifier(s)
                || s.starts_with(['{', '('])
                || s.strip_prefix("env:").is_some_and(identifier)
        })
        || word
            .strip_prefix('%')
            .and_then(|s| s.strip_suffix('%'))
            .is_some_and(identifier)
        || word
            .strip_prefix('<')
            .and_then(|s| s.strip_suffix('>'))
            .is_some_and(identifier)
        || word.starts_with("{{")
    {
        return true;
    }
    if quote.is_some() {
        return false;
    }
    if (raw.ends_with(')') && word.eq_ignore_ascii_case(name))
        || matches!(
            word,
            "string" | "String" | "str" | "Uint8Array" | "boolean" | "bool" | "await"
        )
    {
        return true;
    }
    let head = word.split(['(', '[', '<']).next().unwrap_or_default();
    if head != word
        && matches!(
            head,
            "input"
                | "getenv"
                | "os.getenv"
                | "os.environ"
                | "Optional"
                | "request.cookies.get"
                | "document.getElementById"
        )
    {
        return true;
    }
    word.split_once('.').is_some_and(|(base, path)| {
        matches!(
            base,
            "req" | "request" | "process" | "os" | "config" | "settings" | "self" | "this"
        ) && path.split('.').all(identifier)
    })
}

fn field(s: &str, query: bool) -> Option<(usize, usize)> {
    let name = [
        "authorization",
        "api_key",
        "api-key",
        "apikey",
        "password",
        "access_token",
        "refresh_token",
        "accesstoken",
        "refreshtoken",
        "token",
        "secret",
    ]
    .into_iter()
    .find(|name| prefix(s, name))?;
    let after_name = s[name.len()..].trim_start_matches(['"', '\'']).trim_start();
    let mut value = after_name.strip_prefix([':', '='])?.trim_start();
    if prefix(value, "bearer") && value[6..].starts_with(char::is_whitespace) {
        value = value[6..].trim_start();
    }
    let start = s.len() - value.len();
    let end = match value.chars().next()? {
        quote @ ('"' | '\'' | '\u{60}') => {
            let mut escaped = false;
            let mut end = value.len();
            for (i, c) in value.char_indices().skip(1) {
                if c == quote && !escaped {
                    end = i + 1;
                    break;
                }
                escaped = c == '\\' && !escaped;
            }
            end
        }
        _ => value
            .find(|c: char| c.is_whitespace() || ",;&".contains(c))
            .unwrap_or(value.len()),
    };
    if !query && code_reference(name, &value[..end]) {
        return None;
    }
    (end > 0).then_some((start, start + end))
}

fn secret(s: &str, query: bool) -> Option<(usize, usize)> {
    if let Some(body) = s.strip_prefix("-----BEGIN ") {
        let head = &body[..body.floor_char_boundary(body.len().min(80))];
        if let Some((label, _)) = head.split_once("-----")
            && (label.ends_with("PRIVATE KEY") || label.ends_with("PRIVATE KEY BLOCK"))
            && !label.contains(['\n', '\r'])
        {
            let end = format!("-----END {label}-----");
            return Some((0, s.find(&end).map_or(s.len(), |i| i + end.len())));
        }
    }
    if prefix(s, "blob:") || prefix(s, "xingmang-asset://") {
        let end = s
            .find(|c: char| c.is_whitespace() || ")]}>\"'".contains(c))
            .unwrap_or(s.len());
        return Some((0, end));
    }
    if prefix(s, "data:") {
        let header = &s[..s.floor_char_boundary(s.len().min(128))];
        if let Some((type_name, _)) = header.split_once(',')
            && !type_name.contains(char::is_whitespace)
            && type_name.to_ascii_lowercase().ends_with(";base64")
        {
            let start = type_name.len() + 1;
            let tail = &s[start..];
            return Some((0, start + tail.find(|c| !token(c)).unwrap_or(tail.len())));
        }
    }
    if let Some(rest) = s.strip_prefix("://") {
        let authority = rest
            .split(['/', '?', '#'])
            .next()?
            .split_whitespace()
            .next()?;
        if let Some(at) = authority.rfind('@')
            && at > 0
        {
            return Some((3, 3 + at));
        }
    }
    if prefix(s, "bearer") && s.get(6..)?.starts_with(char::is_whitespace) {
        let tail = s[6..].trim_start();
        let len = tail.find(|c| !token(c)).unwrap_or(tail.len());
        let start = s.len() - tail.len();
        return (len != 0).then_some((start, start + len));
    }
    if let Some((_, min)) = [
        ("sk-", 9),
        ("xai-", 24),
        ("AIza", 39),
        ("ghp_", 24),
        ("gho_", 24),
        ("ghu_", 24),
        ("ghs_", 24),
        ("ghr_", 24),
        ("github_pat_", 31),
        ("glpat-", 26),
        ("AKIA", 20),
        ("ASIA", 20),
        ("LTAI", 16),
        ("AKID", 36),
    ]
    .into_iter()
    .find(|(p, _)| prefix(s, p))
    {
        let len = s.find(|c| !token(c)).unwrap_or(s.len());
        if len >= min {
            return Some((0, len));
        }
    }
    if s.starts_with("eyJ") {
        // Stop at the first non-base64url character. Repeated "-eyJ"
        // prefixes inside a long encoded text must not rescan its tail.
        let segment = |s: &str| {
            s.bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                .count()
        };
        let header = segment(s);
        if header >= 13
            && let Some(after) = s[header..].strip_prefix('.')
        {
            let payload = segment(after);
            if payload > 0
                && let Some(last) = after[payload..].strip_prefix('.')
            {
                let signature = segment(last);
                if signature > 0 {
                    return Some((0, header + payload + signature + 2));
                }
            }
        }
    }
    field(s, query)
}

pub(super) fn redact(value: &str) -> Cow<'_, str> {
    let mut output = String::new();
    let mut cursor = 0;
    let mut i = 0;
    while i < value.len() {
        let b = value.as_bytes()[i];
        let boundary = i == 0 || !value.as_bytes()[i - 1].is_ascii_alphanumeric();
        let embedded_jwt = b == b'e'
            && i > 0
            && matches!(value.as_bytes()[i - 1], b'-' | b'_')
            && value[i..].starts_with("eyJ");
        if (b.is_ascii_alphabetic() && boundary && !embedded_jwt || matches!(b, b':' | b'-'))
            && let Some((start, end)) = secret(
                &value[i..],
                i > 0 && matches!(value.as_bytes()[i - 1], b'?' | b'&'),
            )
        {
            output.push_str(&value[cursor..i + start]);
            // Masking even a one-character value must not invalidate a
            // previously valid file-name, draft or message length limit.
            let label = if prefix(&value[i..], "data:") {
                "[图片数据未保存]"
            } else if prefix(&value[i..], "blob:") || prefix(&value[i..], "xingmang-asset://") {
                "[本地临时链接未保存]"
            } else {
                "[密钥未保存]"
            };
            let units = label.encode_utf16().count();
            let replacement = if end - start >= label.len()
                && value[i + start..i + end].encode_utf16().take(units).count() == units
            {
                label
            } else {
                "*"
            };
            output.push_str(replacement);
            i += end;
            cursor = i;
        } else {
            i += 1;
        }
    }
    if cursor == 0 {
        return Cow::Borrowed(value);
    }
    output.push_str(&value[cursor..]);
    Cow::Owned(output)
}
