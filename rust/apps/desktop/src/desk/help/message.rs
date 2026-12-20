//! Only explicit form text and the short report shown on the page can reach
//! the clipboard. Never look up logs, session identifiers or configuration.
#[derive(Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum Kind {
    #[default]
    Issue,
    Idea,
    Other,
}

impl Kind {
    pub(super) const ALL: [Self; 3] = [Self::Issue, Self::Idea, Self::Other];

    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Issue => "遇到问题",
            Self::Idea => "功能建议",
            Self::Other => "其他",
        }
    }
}

const MASK: &str = "[已隐藏]";

fn key_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_')
}

// Preserve surrounding Chinese prose and punctuation. The alphabet includes
// a trailing dash, so it cannot be left behind by a word-boundary match.
fn mask_keys(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    for piece in value.split_inclusive(|c| !key_char(c)) {
        let token = piece.trim_end_matches(|c| !key_char(c));
        let lower = token.to_ascii_lowercase();
        if (lower.starts_with("sk-") && token.len() >= 9)
            || (lower.starts_with("xai-") && token.len() >= 24)
            || (lower.starts_with("aiza") && token.len() == 39)
        {
            output.push_str(MASK);
            output.push_str(&piece[token.len()..]);
        } else {
            output.push_str(piece);
        }
    }
    output
}

fn private_text(value: &str) -> bool {
    // Refuse the entire copy on a match. Masking a fragment of a quoted or
    // multiline value could still expose the rest in a customer support chat.
    let lower = value.to_ascii_lowercase();
    if [
        "bearer ",
        "bearer\t",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "glpat-",
        "-----begin ",
        "://",
        ":\\",
        "/users/",
        "/home/",
        "\\\\",
        "--token ",
        "--api-key ",
        "--password ",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
    {
        return true;
    }
    if lower.split(|c| !key_char(c)).any(|part| {
        part.len() >= 32
            || part.starts_with("sk-")
            || part.starts_with("xai-")
            || part.starts_with("aiza")
            || (part.len() >= 12
                && ["eyj", "akia", "asia", "ltai", "akid"]
                    .iter()
                    .any(|p| part.starts_with(p)))
    }) {
        return true;
    }
    let compact: String = lower
        .chars()
        .filter(|c| !matches!(c, '"' | '\'' | '-' | '_') && !c.is_whitespace())
        .collect();
    compact.match_indices(['=', ':', '：']).any(|(i, _)| {
        [
            "key",
            "token",
            "secret",
            "authorization",
            "password",
            "passwd",
            "credential",
            "credentials",
            "cookie",
            "cookies",
            "密码",
            "密钥",
            "口令",
            "验证码",
        ]
        .iter()
        .any(|key| compact[..i].ends_with(key))
    })
}

pub(super) fn build(
    kind: Kind,
    description: &str,
    contact: &str,
    report: Option<&str>,
) -> Result<String, &'static str> {
    let description = description.trim();
    let contact = contact.trim();
    if description.is_empty() {
        return Err("请先描述遇到的问题");
    }
    if description.chars().count() > 2000 {
        return Err("问题描述最多 2000 字，请精简后再复制。");
    }
    if contact.chars().count() > 120 || contact.chars().any(char::is_control) {
        return Err("请填写 120 字以内的单行联系方式，或留空。");
    }
    let description = mask_keys(description);
    if description == MASK || description.chars().chain(contact.chars()).any(|c| {
        (c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
            || matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
    }) || private_text(&description) || private_text(contact) {
        return Err("请移除密钥、密码、网址、个人路径或长串编号后再复制。");
    }
    let mut text = format!("留言反馈 · {}\n{description}", kind.label());
    if !contact.is_empty() {
        text.push_str("\n联系方式：");
        text.push_str(contact);
    }
    if let Some(report) = report {
        text.push_str("\n\n");
        text.push_str(report);
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_attaches_explicit_choices() {
        for kind in Kind::ALL {
            assert_eq!(
                build(kind, "  点击打开\n窗口闪退  ", "   ", None).unwrap(),
                format!("留言反馈 · {}\n点击打开\n窗口闪退", kind.label())
            );
        }
        assert_eq!(
            build(
                Kind::Idea,
                "显示进度",
                " feedback@example.org ",
                Some("本机检查未运行")
            )
            .unwrap(),
            "留言反馈 · 功能建议\n显示进度\n联系方式：feedback@example.org\n\n本机检查未运行"
        );
    }

    #[test]
    fn refuses_blank_oversized_and_hidden_content() {
        for text in [" \t\n", "描述\u{0}", "内容\u{202e}隐藏", &"星".repeat(2001)] {
            assert!(build(Kind::Other, text, "", None).is_err());
        }
        assert!(build(Kind::Other, &"星".repeat(2000), "", None).is_ok());
        assert!(build(Kind::Issue, "登录", "多行\n内容", None).is_err());
        assert!(build(Kind::Issue, "登录", &"字".repeat(121), None).is_err());
    }

    #[test]
    fn masks_recognizable_keys_without_erasing_the_question() {
        let source =
            "我的 key 是 sk-abcdefghijklmnopqrstuvwxyz0123456789，换成SK-example-后仍无法使用。";
        let text = build(Kind::Issue, source, "", None).unwrap();
        assert_eq!(
            text,
            "留言反馈 · 遇到问题\n我的 key 是 [已隐藏]，换成[已隐藏]后仍无法使用。"
        );
        assert!(build(Kind::Other, "task-list 遇到问题", "", None).is_ok());
        assert!(build(Kind::Issue, "描述", "sk-example", None).is_err());
    }

    #[test]
    fn blocks_common_secret_and_path_shapes_in_both_fields() {
        for sample in [
            "sk-example",
            "BeArEr example",
            "ghp_example",
            "xai-example",
            "{\"access_token\" : \"example\"}",
            "api_key = example",
            "密码：example",
            "Cookie: example",
            "-----BEGIN PRIVATE KEY-----",
            "https://example.org",
            "C:\\Users\\example",
            "/Users/example",
            "/home/example",
            "eyJexample0123.a.b",
            "--token example",
            "验证\u{200b}码：123456",
        ] {
            assert!(build(Kind::Issue, sample, "", None).is_err());
            assert!(build(Kind::Other, "无法启动", sample, None).is_err());
        }
        assert!(
            build(
                Kind::Issue,
                "重置密码后仍无法登录，请问如何解决？",
                "",
                None
            )
            .is_ok()
        );
    }
}
