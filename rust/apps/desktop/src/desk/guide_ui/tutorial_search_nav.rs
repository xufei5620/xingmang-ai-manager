//! 教程搜索匹配、上下篇切换与焦点/阅读位置管理（对照 tutorial-search.ts 与 TutorialPage.tsx）。
pub const MAX_QUERY_LEN: usize = 200;
pub const MAX_SAVED_VIEW_LEN: usize = 2_000;
pub const STICKY_LINE_PX: f64 = 60.0;
pub const VIEW_STORAGE_KEY: &str = "xingmang-v2-tutorial-reading";
pub const TUTORIAL_CATEGORIES: [&str; 5] = ["all", "start", "tools", "account", "trouble"];
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TutorialStep<'a> {
    pub title: &'a str,
    pub detail: &'a str,
    pub where_: &'a str,
    pub expected: &'a str,
    pub tip: &'a str,
    pub example: &'a str,
    pub bullets: &'a [&'a str],
    pub extra: &'a [(&'a str, &'a str)],
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TutorialTopic<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub lead: &'a str,
    pub category: &'a str,
    pub keywords: &'a [&'a str],
    pub reminders: &'a [&'a str],
    pub steps: &'a [TutorialStep<'a>],
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Focus<'a> {
    None,
    Article,
    Card(&'a str),
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scroll<'a> {
    Top,
    Step(usize),
    CardCenter(&'a str),
    FirstHit,
    Extra(&'a str),
}
pub fn is_tutorial_category(s: &str) -> bool {
    TUTORIAL_CATEGORIES.contains(&s)
}
pub fn normalize_query(q: &str) -> String {
    q.chars().take(MAX_QUERY_LEN).collect()
}
pub fn search_words(q: &str) -> Vec<String> {
    q.trim()
        .to_lowercase()
        .split_whitespace()
        .map(str::to_owned)
        .collect()
}
fn collect_text(t: &TutorialTopic<'_>, with_kw: bool) -> String {
    let mut v = vec![t.title, t.lead];
    if with_kw {
        v.extend_from_slice(t.keywords);
    }
    v.extend_from_slice(t.reminders);
    for s in t.steps {
        v.extend([s.title, s.detail, s.where_, s.expected, s.tip, s.example]);
        v.extend(
            s.bullets
                .iter()
                .copied()
                .chain(s.extra.iter().flat_map(|&(a, b)| [a, b])),
        );
    }
    v.join(" ").to_lowercase()
}
pub fn tutorial_search_text(t: &TutorialTopic<'_>) -> String {
    collect_text(t, true)
}
pub fn tutorial_matches_search<S: AsRef<str>>(t: &TutorialTopic<'_>, words: &[S]) -> bool {
    words.is_empty() || {
        let s = tutorial_search_text(t);
        words.iter().all(|w| s.contains(w.as_ref()))
    }
}
pub fn text_has_search_word<S: AsRef<str>>(text: &str, words: &[S]) -> bool {
    let low = text.to_lowercase();
    words.iter().any(|w| low.contains(w.as_ref()))
}
pub fn split_search_hits<S: AsRef<str>>(text: &str, words: &[S]) -> Vec<(String, bool)> {
    let orig: Vec<char> = text.chars().collect();
    let mut cov = vec![false; orig.len()];
    let low: Vec<char> = orig
        .iter()
        .map(|&c| {
            let mut it = c.to_lowercase();
            match (it.next(), it.next()) {
                (Some(l), None) => l,
                _ => c,
            }
        })
        .collect();
    for w in words
        .iter()
        .map(|w| w.as_ref().chars().collect::<Vec<_>>())
        .filter(|w| !w.is_empty())
    {
        let mut i = 0;
        while i + w.len() <= low.len() {
            if low[i..i + w.len()] == w[..] {
                cov[i..i + w.len()].fill(true);
                i += w.len();
            } else {
                i += 1;
            }
        }
    }
    orig.into_iter()
        .zip(cov)
        .fold(Vec::new(), |mut out, (c, h)| {
            if let Some(p) = out.last_mut().filter(|p: &&mut (String, bool)| p.1 == h) {
                p.0.push(c);
            } else {
                out.push((c.into(), h));
            }
            out
        })
}
pub fn reading_step_at(tops: &[f64], limit: f64) -> usize {
    tops.iter()
        .enumerate()
        .fold(0, |a, (i, &t)| if t <= limit { i } else { a })
}

pub struct TutorialNav<'a> {
    all: &'a [TutorialTopic<'a>],
    pub open: Option<&'a str>,
    pub query: String,
    pub category: &'static str,
    pub focus_extra: Option<String>,
    pub focus: Focus<'a>,
    pub scroll: Scroll<'a>,
    pub head_hidden: bool,
    pub reading_step: usize,
    jumped: Option<(usize, f64)>,
}
impl<'a> TutorialNav<'a> {
    pub fn from_saved(
        all: &'a [TutorialTopic<'a>],
        open: Option<&str>,
        query: &str,
        cat: Option<&str>,
        raw_len: usize,
    ) -> Self {
        let (open, query, category) = if (1..=MAX_SAVED_VIEW_LEN).contains(&raw_len) {
            (
                open.and_then(|id| all.iter().find(|t| t.id == id).map(|t| t.id)),
                normalize_query(query),
                cat.and_then(|s| TUTORIAL_CATEGORIES.iter().copied().find(|&c| c == s))
                    .unwrap_or("all"),
            )
        } else {
            (None, String::new(), "all")
        };
        let mut s = Self {
            all,
            open,
            query,
            category,
            focus_extra: None,
            focus: Focus::None,
            scroll: Scroll::Top,
            head_hidden: false,
            reading_step: 0,
            jumped: None,
        };
        if s.current().is_some_and(|c| s.has_hit(c)) {
            s.scroll = Scroll::FirstHit;
        }
        s
    }
    fn reset_read(&mut self) {
        self.reading_step = 0;
        self.head_hidden = false;
        self.jumped = None;
    }
    fn has_hit(&self, t: &TutorialTopic<'_>) -> bool {
        let w = search_words(&self.query);
        !w.is_empty() && text_has_search_word(&collect_text(t, false), &w)
    }
    pub fn current(&self) -> Option<&'a TutorialTopic<'a>> {
        self.open
            .and_then(|id| self.all.iter().find(|t| t.id == id))
    }
    pub fn filtered(&self, cat: &str) -> Vec<&'a TutorialTopic<'a>> {
        let w = search_words(&self.query);
        self.all
            .iter()
            .filter(|t| (cat == "all" || t.category == cat) && tutorial_matches_search(t, &w))
            .collect()
    }
    pub fn is_lead_card(&self, idx: usize) -> bool {
        idx == 0 && self.category == "all" && self.query.trim().is_empty()
    }
    pub fn nav_sequence(&self) -> Vec<&'a TutorialTopic<'a>> {
        let v = self.filtered(self.category);
        if self.open.is_some_and(|id| v.iter().any(|t| t.id == id)) {
            v
        } else {
            self.all.iter().collect()
        }
    }
    pub fn neighbors(&self) -> (Option<&'a str>, Option<&'a str>) {
        let s = self.nav_sequence();
        self.open
            .and_then(|id| s.iter().position(|t| t.id == id))
            .map_or((None, None), |i| {
                (
                    i.checked_sub(1).map(|p| s[p].id),
                    s.get(i + 1).map(|t| t.id),
                )
            })
    }
    pub fn is_extra_open(&self, (t, d): (&str, &str)) -> bool {
        let w = search_words(&self.query);
        if !w.is_empty() {
            text_has_search_word(&format!("{t} {d}"), &w)
        } else {
            self.focus_extra.as_deref() == Some(t)
        }
    }
    pub fn set_query(&mut self, q: &str) {
        self.query = normalize_query(q);
        self.focus_extra = None;
        if self.current().is_some_and(|c| self.has_hit(c)) {
            self.scroll = Scroll::FirstHit;
        }
    }
    pub fn filter_category(&mut self, raw: &str) -> bool {
        if let Some(&c) = TUTORIAL_CATEGORIES.iter().find(|&&c| c == raw) {
            self.category = c;
            true
        } else {
            false
        }
    }
    pub fn open_topic(&mut self, id: &str, step: usize) {
        let f = self.all.iter().find(|t| t.id == id);
        if self.open == f.map(|t| t.id) {
            self.focus_extra = None;
            return;
        }
        self.open = f.map(|t| t.id);
        self.focus_extra = None;
        self.reset_read();
        (self.focus, self.scroll) = f.map_or((Focus::None, Scroll::Top), |t| {
            (
                Focus::Article,
                if self.has_hit(t) {
                    Scroll::FirstHit
                } else if step > 0 && step < t.steps.len() {
                    Scroll::Step(step)
                } else {
                    Scroll::Top
                },
            )
        });
    }
    pub fn close_topic(&mut self) {
        let ret = self.open.take();
        self.focus_extra = None;
        self.reset_read();
        (self.focus, self.scroll) = ret
            .filter(|id| self.filtered(self.category).iter().any(|t| t.id == *id))
            .map_or((Focus::None, Scroll::Top), |id| {
                (Focus::Card(id), Scroll::CardCenter(id))
            });
    }
    pub fn step_topic(&mut self, next: bool) -> Option<&'a str> {
        let (p, n) = self.neighbors();
        let id = if next { n? } else { p? };
        self.open_topic(id, 0);
        Some(id)
    }
    pub fn apply_external(&mut self, id: &str, query: Option<&str>, extra: Option<&str>) {
        self.category = "all";
        self.focus = Focus::None;
        self.reset_read();
        self.focus_extra = extra.map(str::to_owned);
        if let Some(q) = query {
            self.open = None;
            self.query = normalize_query(q);
            self.scroll = Scroll::Top;
            return;
        }
        self.query.clear();
        let f = self.all.iter().find(|t| t.id == id);
        self.open = f.map(|t| t.id);
        self.scroll = f
            .and_then(|t| {
                t.steps
                    .iter()
                    .flat_map(|s| s.extra)
                    .find(|n| Some(n.0) == extra)
            })
            .map_or(Scroll::Top, |n| Scroll::Extra(n.0));
    }
    pub fn jump_to_step(&mut self, idx: usize, top: f64) -> bool {
        if self.current().is_some_and(|c| idx < c.steps.len()) {
            self.jumped = Some((idx, top));
            self.reading_step = idx;
            true
        } else {
            false
        }
    }
    pub fn measure_scroll(
        &mut self,
        head_bot: f64,
        view_top: f64,
        top: f64,
        ch: f64,
        sh: f64,
        tops: &[f64],
    ) -> usize {
        self.head_hidden = head_bot <= view_top;
        if let Some((i, pin)) = self.jumped
            && (top - pin).abs() < 2.0
        {
            self.reading_step = i;
            return i;
        }
        self.jumped = None;
        self.reading_step = reading_step_at(
            tops,
            if top + ch >= sh - 2.0 {
                ch - 1.0
            } else {
                STICKY_LINE_PX
            },
        );
        self.reading_step
    }
    pub fn sticky_progress(&self) -> Option<(bool, usize, usize, &'a str)> {
        let c = self.current()?;
        Some((
            self.head_hidden,
            self.reading_step + 1,
            c.steps.len(),
            c.steps.get(self.reading_step)?.title,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const ES: TutorialStep<'_> = TutorialStep {
        title: "",
        detail: "",
        where_: "",
        expected: "",
        tip: "",
        example: "",
        bullets: &[],
        extra: &[],
    };
    const EX: &[(&str, &str)] = &[
        ("安装报错怎么办？", "Windows 安装报错时按提示处理"),
        ("刚改过配置", "需要重新读取时"),
    ];
    const TOPICS: &[TutorialTopic<'_>] = &[
        TutorialTopic {
            id: "start",
            title: "首次使用",
            lead: "Mac 上装 Python",
            category: "start",
            keywords: &["新手"],
            reminders: &["先复核"],
            steps: &[
                TutorialStep {
                    title: "登录星芒账号",
                    detail: "左下角登录",
                    where_: "首页",
                    expected: "显示账号",
                    tip: "勿合盖",
                    example: "brew install python",
                    bullets: &["点安装"],
                    extra: EX,
                },
                TutorialStep {
                    title: "发送消息",
                    detail: "输入内容",
                    ..ES
                },
            ],
        },
        TutorialTopic {
            id: "cli",
            title: "命令行",
            lead: "终端启动",
            category: "tools",
            keywords: &["codex"],
            reminders: &[],
            steps: &[TutorialStep {
                title: "步骤1",
                detail: "CLI",
                ..ES
            }],
        },
        TutorialTopic {
            id: "mcp",
            title: "扩展能力",
            lead: "接工具",
            category: "tools",
            keywords: &["插件"],
            reminders: &[],
            steps: &[TutorialStep {
                title: "步骤1",
                detail: "MCP",
                ..ES
            }],
        },
        TutorialTopic {
            id: "account",
            title: "账号与费用",
            lead: "余额充值",
            category: "account",
            keywords: &["账单"],
            reminders: &[],
            steps: &[TutorialStep {
                title: "步骤1",
                detail: "充值",
                ..ES
            }],
        },
    ];
    #[test]
    fn search_hits_and_words() {
        let p = split_search_hits(
            "Mac 上装 Python，再用 brew install python",
            &search_words("PYTHON brew"),
        );
        assert_eq!(
            (
                p.iter().map(|x| x.0.as_str()).collect::<String>(),
                p.iter()
                    .filter(|x| x.1)
                    .map(|x| x.0.as_str())
                    .collect::<Vec<_>>()
            ),
            (
                "Mac 上装 Python，再用 brew install python".into(),
                vec!["Python", "brew", "python"]
            )
        );
        assert_eq!(
            (
                split_search_hits("安装报错怎么办", &["安装", "装报错"]),
                split_search_hits("联系客服", &["充值"])
            ),
            (
                vec![("安装报错".into(), true), ("怎么办".into(), false)],
                vec![("联系客服".into(), false)]
            )
        );
        assert_eq!(
            (
                split_search_hits("İx", &["", "x"]),
                normalize_query(&"a".repeat(250)).chars().count()
            ),
            (vec![("İ".into(), false), ("x".into(), true)], MAX_QUERY_LEN)
        );
        assert!(
            text_has_search_word(
                "安装报错怎么办 Windows 安装报错时按提示处理",
                &search_words("windows")
            ) && !text_has_search_word("刚改过配置，需要重新读取时", &search_words("windows"))
                && !text_has_search_word("Windows", &[] as &[&str])
                && tutorial_matches_search(&TOPICS[0], &[] as &[&str])
                && is_tutorial_category("tools")
                && !is_tutorial_category("other")
        );
    }
    #[test]
    fn reading_step_and_sticky_progress() {
        assert_eq!(
            (
                reading_step_at(&[-900.0, -200.0, 54.0, 700.0], 60.0),
                reading_step_at(&[-900.0, -200.0, 120.0, 700.0], 60.0),
                reading_step_at(&[300.0, 900.0], 60.0),
                reading_step_at(&[-600.0, 90.0, 420.0], 639.0)
            ),
            (2, 1, 0, 2)
        );
        let mut nav = TutorialNav::from_saved(
            TOPICS,
            Some("start"),
            "x",
            Some("tools"),
            MAX_SAVED_VIEW_LEN + 1,
        );
        assert_eq!(
            (nav.open, nav.query.as_str(), nav.category),
            (None, "", "all")
        );
        nav.apply_external("start", None, None);
        assert_eq!(
            (
                nav.sticky_progress(),
                nav.measure_scroll(-8.0, 0.0, 400.0, 640.0, 1040.0, &[-200.0, 300.0]),
                nav.sticky_progress()
            ),
            (
                Some((false, 1, 2, "登录星芒账号")),
                1,
                Some((true, 2, 2, "发送消息"))
            )
        );
        assert!(
            nav.jump_to_step(0, 100.0)
                && !nav.jump_to_step(9, 0.0)
                && nav.measure_scroll(-8.0, 0.0, 101.0, 640.0, 2000.0, &[-500.0, 20.0]) == 0
                && nav.measure_scroll(-8.0, 0.0, 105.0, 640.0, 2000.0, &[-500.0, 20.0]) == 1
        );
        nav.close_topic();
        assert_eq!(
            (nav.open, nav.focus, nav.scroll),
            (None, Focus::Card("start"), Scroll::CardCenter("start"))
        );
    }
    #[test]
    fn filter_prev_next_and_focus_rules() {
        let mut nav = TutorialNav::from_saved(TOPICS, Some("bad"), "  ", Some("invalid"), 64);
        assert_eq!(
            (
                nav.open,
                nav.category,
                nav.is_lead_card(0),
                nav.filtered(nav.category).len()
            ),
            (None, "all", true, 4)
        );
        nav.set_query("新手 勿合盖 复核 brew");
        assert_eq!(
            (
                nav.filtered("all").len(),
                nav.filtered("start").len(),
                nav.is_lead_card(0)
            ),
            (1, 1, false)
        );
        nav.set_query("没有命中");
        assert!(
            nav.filtered(nav.category).is_empty()
                && nav.filter_category("tools")
                && !nav.filter_category("bad")
        );
        nav.set_query("");
        assert_eq!(
            (nav.category, nav.filtered(nav.category).len()),
            ("tools", 2)
        );
        nav.open_topic("cli", 0);
        assert_eq!(
            (
                nav.focus,
                nav.scroll,
                nav.step_topic(false),
                nav.step_topic(true),
                nav.step_topic(true)
            ),
            (Focus::Article, Scroll::Top, None, Some("mcp"), None)
        );
        nav.filter_category("account");
        assert_eq!(nav.neighbors(), (Some("cli"), Some("account")));
        nav.close_topic();
        assert_eq!((nav.focus, nav.scroll), (Focus::None, Scroll::Top));
        nav.filter_category("all");
        nav.set_query("新手");
        nav.open_topic("start", 1);
        assert_eq!((nav.focus, nav.scroll), (Focus::Article, Scroll::Step(1)));
        nav.close_topic();
        nav.set_query("Python");
        nav.open_topic("start", 1);
        assert_eq!((nav.focus, nav.scroll), (Focus::Article, Scroll::FirstHit));
        nav.apply_external("start", None, Some("安装报错怎么办？"));
        assert_eq!(
            (
                nav.focus,
                nav.scroll,
                nav.is_extra_open(EX[0]),
                nav.is_extra_open(EX[1])
            ),
            (Focus::None, Scroll::Extra("安装报错怎么办？"), true, false)
        );
        nav.set_query("windows");
        assert!(nav.is_extra_open(EX[0]) && !nav.is_extra_open(EX[1]));
        nav.set_query("");
        assert!(!nav.is_extra_open(EX[0]));
        nav.apply_external("start", Some("Python"), None);
        assert_eq!(
            (nav.open, nav.query.as_str(), nav.focus, nav.scroll),
            (None, "Python", Focus::None, Scroll::Top)
        );
    }
}
