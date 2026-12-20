//! 教程阅读进度（对照 `src/renderer-v2/features/tutorial/tutorial-progress.ts`）：本机存储、只进不退、读写异常安全降级。
use std::{borrow::Cow, collections::BTreeMap, fmt::Write};

pub const TUTORIAL_PROGRESS_KEY: &str = "xingmang-ui-v2:tutorial-progress";
pub const MAX_RAW_LEN: usize = 4_000;
pub type TutorialProgress = BTreeMap<String, usize>;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TopicSpec<'a> {
    pub id: &'a str,
    pub steps: usize,
}
pub trait TutorialProgressStorage {
    fn get_item(&self, key: &str) -> Result<Option<String>, &'static str>;
    fn set_item(&mut self, key: &str, value: &str) -> Result<(), &'static str>;
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CardAction {
    Start,
    Continue,
    Review,
}
impl CardAction {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Start => "开始",
            Self::Continue => "继续",
            Self::Review => "再看一遍",
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TutorialCardState {
    pub text: String,
    pub action: CardAction,
    pub resume_at: usize,
}

pub fn get_tutorial_progress_storage<S: TutorialProgressStorage>(
    open: impl FnOnce() -> Result<Option<S>, &'static str>,
) -> Option<S> {
    open().ok().flatten()
}
pub fn read_tutorial_progress(
    storage: Option<&dyn TutorialProgressStorage>,
    topics: &[TopicSpec<'_>],
) -> TutorialProgress {
    let Some(obj) = storage
        .and_then(|s| s.get_item(TUTORIAL_PROGRESS_KEY).ok().flatten())
        .filter(|r| !r.is_empty() && r.encode_utf16().count() <= MAX_RAW_LEN)
        .and_then(|raw| Json::parse_object(&raw))
    else {
        return BTreeMap::new();
    };
    topics
        .iter()
        .filter_map(|t| match obj.get(t.id) {
            Some(Some(d)) if d.is_finite() && d.fract() == 0.0 && *d > 0.0 => {
                Some((t.id.to_owned(), (*d).min(t.steps as f64) as usize))
            }
            _ => None,
        })
        .collect()
}
pub fn record_tutorial_progress<'a>(
    storage: Option<&mut dyn TutorialProgressStorage>,
    progress: &'a TutorialProgress,
    topic: &TopicSpec<'_>,
    done: f64,
) -> Cow<'a, TutorialProgress> {
    let next = if done.is_nan() {
        0
    } else {
        done.floor().clamp(0.0, topic.steps as f64) as usize
    };
    if next <= progress.get(topic.id).copied().unwrap_or(0) {
        return Cow::Borrowed(progress);
    }
    let mut updated = progress.clone();
    updated.insert(topic.id.to_owned(), next);
    if let Some(s) = storage {
        let _ = s.set_item(TUTORIAL_PROGRESS_KEY, &encode_json(&updated));
    }
    Cow::Owned(updated)
}
pub fn build_tutorial_card_state(done: usize, total: usize, minutes: usize) -> TutorialCardState {
    if done >= total {
        TutorialCardState {
            text: "已全部完成".into(),
            action: CardAction::Review,
            resume_at: 0,
        }
    } else if done > 0 {
        TutorialCardState {
            text: format!("已完成 {done} / {total} 步"),
            action: CardAction::Continue,
            resume_at: done,
        }
    } else {
        TutorialCardState {
            text: format!("{total} 步，约 {minutes} 分钟"),
            action: CardAction::Start,
            resume_at: 0,
        }
    }
}

fn encode_json(map: &TutorialProgress) -> String {
    let mut out = String::from("{");
    for (i, (k, v)) in map.iter().enumerate() {
        let _ = write!(out, "{}\"", if i > 0 { "," } else { "" });
        for c in k.chars() {
            match c {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                c if (c as u32) < 0x20 => {
                    let _ = write!(out, "\\u{:04x}", c as u32);
                }
                c => out.push(c),
            }
        }
        let _ = write!(out, "\":{v}");
    }
    out.push('}');
    out
}
struct Json<'a>(&'a str);
impl<'a> Json<'a> {
    fn parse_object(s: &'a str) -> Option<BTreeMap<String, Option<f64>>> {
        let (mut p, mut m) = (Self(s), BTreeMap::new());
        p.ws();
        (p.0.starts_with('{') && p.val(0, Some(&mut m)).is_some()).then_some(())?;
        p.ws();
        p.0.is_empty().then_some(m)
    }
    fn eat(&mut self, p: &str) -> bool {
        self.0.strip_prefix(p).map(|r| self.0 = r).is_some()
    }
    fn ws(&mut self) {
        self.0 = self.0.trim_start_matches([' ', '\t', '\r', '\n']);
    }
    fn ch(&mut self) -> Option<char> {
        let mut c = self.0.chars();
        let x = c.next()?;
        self.0 = c.as_str();
        Some(x)
    }
    fn digits(&mut self) -> Option<()> {
        let r = self.0.trim_start_matches(|c: char| c.is_ascii_digit());
        (r.len() < self.0.len()).then(|| self.0 = r)
    }
    fn hex4(&mut self) -> Option<u16> {
        let (h, r) = self.0.split_at_checked(4)?;
        h.bytes()
            .all(|b| b.is_ascii_hexdigit())
            .then(|| {
                self.0 = r;
                u16::from_str_radix(h, 16).ok()
            })
            .flatten()
    }
    fn seq(&mut self, end: &str, mut f: impl FnMut(&mut Self) -> Option<()>) -> Option<()> {
        self.ws();
        if !self.eat(end) {
            loop {
                f(self)?;
                self.ws();
                if self.eat(end) {
                    break;
                }
                self.eat(",").then_some(())?;
            }
        }
        Some(())
    }
    fn str(&mut self) -> Option<String> {
        self.eat("\"").then_some(())?;
        let mut out = String::new();
        while let Some(c) = self.ch() {
            if c == '"' {
                return Some(out);
            } else if (c as u32) < 0x20 {
                return None;
            }
            out.push(if c != '\\' {
                c
            } else {
                match self.ch()? {
                    e @ ('"' | '\\' | '/') => e,
                    'b' => '\x08',
                    'f' => '\x0c',
                    'n' => '\n',
                    'r' => '\r',
                    't' => '\t',
                    'u' => {
                        let mut b = [self.hex4()?, 0];
                        let n = if (0xD800..=0xDBFF).contains(&b[0]) {
                            self.eat("\\u").then_some(())?;
                            b[1] = self.hex4()?;
                            2
                        } else {
                            1
                        };
                        char::decode_utf16(b[..n].iter().copied()).next()?.ok()?
                    }
                    _ => return None,
                }
            });
        }
        None
    }
    fn num(&mut self) -> Option<f64> {
        let s = self.0;
        self.eat("-");
        if !self.eat("0") {
            self.0
                .starts_with(|c: char| matches!(c, '1'..='9'))
                .then_some(())?;
            self.digits()?;
        }
        if self.eat(".") {
            self.digits()?;
        }
        if self.eat("e") || self.eat("E") {
            let _ = self.eat("+") || self.eat("-");
            self.digits()?;
        }
        s[..s.len() - self.0.len()].parse().ok()
    }
    fn val(
        &mut self,
        d: u8,
        mut out: Option<&mut BTreeMap<String, Option<f64>>>,
    ) -> Option<Option<f64>> {
        if d > 64 {
            return None;
        }
        self.ws();
        match self.0.as_bytes().first().copied()? {
            b'"' => self.str().map(|_| None),
            b'-' | b'0'..=b'9' => self.num().map(Some),
            b't' => self.eat("true").then_some(None),
            b'f' => self.eat("false").then_some(None),
            b'n' => self.eat("null").then_some(None),
            b'[' => {
                self.eat("[");
                self.seq("]", |p| p.val(d + 1, None).map(|_| ()))?;
                Some(None)
            }
            b'{' => {
                self.eat("{");
                self.seq("}", |p| {
                    p.ws();
                    let k = p.str()?;
                    p.ws();
                    p.eat(":").then_some(())?;
                    let v = p.val(d + 1, None)?;
                    if let Some(m) = out.as_deref_mut() {
                        m.insert(k, v);
                    }
                    Some(())
                })?;
                Some(None)
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const T: [TopicSpec<'static>; 2] = [
        TopicSpec {
            id: "start",
            steps: 4,
        },
        TopicSpec {
            id: "chat",
            steps: 3,
        },
    ];
    #[derive(Default)]
    struct Mem {
        map: BTreeMap<String, String>,
        writes: Vec<String>,
        fail_get: bool,
        fail_set: bool,
    }
    impl TutorialProgressStorage for Mem {
        fn get_item(&self, k: &str) -> Result<Option<String>, &'static str> {
            if self.fail_get {
                Err("denied")
            } else {
                Ok(self.map.get(k).cloned())
            }
        }
        fn set_item(&mut self, k: &str, v: &str) -> Result<(), &'static str> {
            if self.fail_set {
                Err("quota")
            } else {
                self.map.insert(k.into(), v.into());
                self.writes.push(v.into());
                Ok(())
            }
        }
    }
    fn mem(raw: &str) -> Mem {
        Mem {
            map: BTreeMap::from([(TUTORIAL_PROGRESS_KEY.into(), raw.into())]),
            ..Default::default()
        }
    }
    fn p(pairs: &[(&str, usize)]) -> TutorialProgress {
        pairs.iter().map(|&(k, v)| (k.into(), v)).collect()
    }
    #[test]
    fn read_and_validate() {
        for raw in [
            r#"{"start":2,"chat":9,"gone":3,"broken":"x","half":1.5}"#,
            r#"{"st\u0061rt":2.0,"chat":1e1,"nested":[1,true,null]}"#,
        ] {
            assert_eq!(
                read_tutorial_progress(Some(&mem(raw)), &T),
                p(&[("start", 2), ("chat", 3)])
            );
        }
        let (over, exact) = (
            format!(r#"{{"start":2,"pad":"{}"}}"#, "x".repeat(4_000)),
            format!(r#"{{"start":2,"pad":"{}"}}"#, "x".repeat(3_980)),
        );
        assert_eq!(
            (exact.len(), read_tutorial_progress(Some(&mem(&exact)), &T)),
            (MAX_RAW_LEN, p(&[("start", 2)]))
        );
        for raw in [
            "",
            "{not json",
            "[1,2]",
            r#"{"start":-1,"chat":0}"#,
            r#"{"start":2,}"#,
            r#"{"start":2}x"#,
            &over,
        ] {
            assert_eq!(read_tutorial_progress(Some(&mem(raw)), &T), p(&[]));
        }
        assert_eq!(
            (
                read_tutorial_progress(None, &T),
                read_tutorial_progress(Some(&Mem::default()), &T),
                read_tutorial_progress(
                    Some(&Mem {
                        fail_get: true,
                        ..Default::default()
                    }),
                    &T
                )
            ),
            (p(&[]), p(&[]), p(&[]))
        );
        assert!(get_tutorial_progress_storage::<Mem>(|| Err("denied")).is_none());
    }
    #[test]
    fn record_monotonic_and_fallback() {
        let (mut s, empty) = (Mem::default(), p(&[]));
        assert!(
            matches!(
                record_tutorial_progress(Some(&mut s), &empty, &T[0], 0.0),
                Cow::Borrowed(_)
            ) && s.writes.is_empty()
        );
        let first = record_tutorial_progress(Some(&mut s), &empty, &T[0], 2.0);
        assert_eq!(&*first, &p(&[("start", 2)]));
        for d in [1.0, 2.0, -1.0, f64::NAN] {
            let same = record_tutorial_progress(Some(&mut s), &first, &T[0], d);
            assert!(matches!(same, Cow::Borrowed(_)) && std::ptr::eq(&*same, &*first));
        }
        assert_eq!(
            &*record_tutorial_progress(Some(&mut s), &first, &T[0], 99.0),
            &p(&[("start", 4)])
        );
        assert_eq!(
            s.writes
                .iter()
                .map(|r| read_tutorial_progress(Some(&mem(r)), &T))
                .collect::<Vec<_>>(),
            vec![p(&[("start", 2)]), p(&[("start", 4)])]
        );
        assert_eq!(
            (
                &*record_tutorial_progress(
                    Some(&mut Mem {
                        fail_set: true,
                        ..Default::default()
                    }),
                    &empty,
                    &T[1],
                    1.9
                ),
                &*record_tutorial_progress(None, &empty, &T[1], 3.0)
            ),
            (&p(&[("chat", 1)]), &p(&[("chat", 3)]))
        );
    }
    #[test]
    fn card_state_and_resume() {
        for (d, tot, txt, act, lbl, at) in [
            (0, 4, "4 步，约 5 分钟", CardAction::Start, "开始", 0),
            (1, 4, "已完成 1 / 4 步", CardAction::Continue, "继续", 1),
            (3, 4, "已完成 3 / 4 步", CardAction::Continue, "继续", 3),
            (4, 4, "已全部完成", CardAction::Review, "再看一遍", 0),
            (5, 4, "已全部完成", CardAction::Review, "再看一遍", 0),
            (0, 0, "已全部完成", CardAction::Review, "再看一遍", 0),
        ] {
            let st = build_tutorial_card_state(d, tot, 5);
            assert_eq!(
                (st.text.as_str(), st.action, st.action.label(), st.resume_at),
                (txt, act, lbl, at)
            );
        }
    }
}
