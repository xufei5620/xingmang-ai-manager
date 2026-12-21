//! The category, read and multi-word search filters from the notifications
//! handoff, applied directly to account-service entries after text decoding.
use super::*;

const MAX_SEARCH_CHARS: usize = 128;
pub(super) const CATEGORIES: [&str; 7] = ["通知", "进行中", "上新", "注意", "重要", "维护", "优惠"];

pub(super) fn valid_search_input(raw: &str) -> bool {
    raw.chars().take(MAX_SEARCH_CHARS + 1).count() <= MAX_SEARCH_CHARS
        && !raw.chars().any(char::is_control)
}

pub(super) fn category(article: &Article) -> &'static str {
    if article.promo.is_some() {
        "优惠"
    } else {
        CATEGORIES
            .into_iter()
            .find(|&label| article.label == label)
            .unwrap_or("通知")
    }
}

#[derive(Default)]
pub(super) struct Filter {
    pub(super) category: Option<&'static str>,
    pub(super) unread_only: bool,
    pub(super) tokens: Vec<String>,
}

impl Filter {
    pub(super) fn search(&mut self, raw: &str) {
        self.tokens = raw.split_whitespace().map(str::to_lowercase).collect();
    }

    pub(super) fn matches(&self, entry: &Article) -> bool {
        if (self.unread_only && entry.read)
            || self.category.is_some_and(|label| label != category(entry))
        {
            return false;
        }
        if self.tokens.is_empty() {
            return true;
        }
        let fields = [&entry.title, &entry.body, &entry.extra].map(|s| s.to_lowercase());
        self.tokens
            .iter()
            .all(|term| fields.iter().any(|field| field.contains(term)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_has_a_character_limit_and_matches_separate_title_and_body_terms() {
        assert!(valid_search_input(&"文".repeat(128)));
        assert!(!valid_search_input(&"文".repeat(129)));
        assert!(!valid_search_input("hello\nworld"));
        let (panel, _session) = super::super::tests::sample(xingmang_account_core::Realm::Xingmang);
        let mut entry = panel.feed.unwrap().entries.remove(0);
        entry.title = "工作台更新".into();
        entry.body = "GPUI 客户端".into();
        entry.extra = "可选".into();
        let mut filter = Filter::default();
        filter.search("　工作台   gpui  可选 ");
        assert!(filter.matches(&entry));
        filter.category = Some("维护");
        assert!(!filter.matches(&entry));
        filter.category = Some(category(&entry));
        entry.read = true;
        filter.unread_only = true;
        assert!(!filter.matches(&entry));
    }
}
