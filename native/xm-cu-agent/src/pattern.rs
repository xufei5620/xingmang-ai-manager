//! 一个很小的正则。词表和写法只有 TypeScript 那一份（rules/rules.json 由它生成），这边要照同样的写法比，
//! 所以只认那边用得到的几种；碰到不认得的写法当场报错，不会悄悄比错。

#[derive(Debug)]
pub struct Pattern {
    root: Node,
    groups: usize,
}

#[derive(Debug)]
enum Node {
    Char(char),
    Any,
    Set { negated: bool, items: Vec<Item> },
    Start,
    End,
    Boundary,
    Group(Box<Node>, usize),
    Sequence(Vec<Node>),
    Either(Vec<Node>),
    Repeat { node: Box<Node>, least: usize, most: usize },
    NotAhead(Box<Node>),
}

#[derive(Debug, Clone, Copy)]
enum Item {
    Range(char, char),
    Digit,
    Word,
    Space,
    Letter,
}

/// 第 0 个是整段，后面是括号里的。
pub type Captures = Vec<Option<(usize, usize)>>;

type Next<'a> = &'a mut dyn FnMut(usize, &mut Captures) -> bool;

fn is_word(value: char) -> bool {
    value.is_ascii_alphanumeric() || value == '_'
}

impl Item {
    fn contains(self, value: char) -> bool {
        match self {
            Item::Range(first, last) => (first..=last).contains(&value),
            Item::Digit => value.is_ascii_digit(),
            Item::Word => is_word(value),
            Item::Space => value.is_whitespace() || value == '\u{feff}',
            Item::Letter => value.is_alphabetic(),
        }
    }
}

impl Node {
    /// 正好认一个字的，给认不认；别的给 `None`。
    fn single(&self, value: char) -> Option<bool> {
        match self {
            Node::Char(expected) => Some(*expected == value),
            Node::Any => Some(value != '\n'),
            Node::Set { negated, items } => Some(items.iter().any(|item| item.contains(value)) != *negated),
            _ => None,
        }
    }

    fn is_single(&self) -> bool {
        matches!(self, Node::Char(_) | Node::Any | Node::Set { .. })
    }

    fn step(&self, text: &[char], at: usize, found: &mut Captures, next: Next) -> bool {
        match self {
            Node::Char(_) | Node::Any | Node::Set { .. } => at < text.len() && self.single(text[at]) == Some(true) && next(at + 1, found),
            Node::Start => at == 0 && next(at, found),
            Node::End => at == text.len() && next(at, found),
            Node::Boundary => {
                let before = at > 0 && is_word(text[at - 1]);
                let after = at < text.len() && is_word(text[at]);
                before != after && next(at, found)
            }
            Node::Group(node, index) => {
                let previous = found[*index];
                let matched = node.step(text, at, found, &mut |end, found| {
                    let inner = found[*index];
                    found[*index] = Some((at, end));
                    next(end, found) || {
                        found[*index] = inner;
                        false
                    }
                });
                if !matched {
                    found[*index] = previous;
                }
                matched
            }
            Node::Sequence(nodes) => sequence(nodes, text, at, found, next),
            Node::Either(nodes) => nodes.iter().any(|node| node.step(text, at, found, next)),
            Node::Repeat { node, least, most } => {
                if node.is_single() {
                    let run = text[at..].iter().take(*most).take_while(|value| node.single(**value) == Some(true)).count();
                    return run >= *least && (*least..=run).rev().any(|count| next(at + count, found));
                }
                repeat(node, *least, *most, text, at, found, next)
            }
            Node::NotAhead(node) => {
                let mut ignored = found.clone();
                !node.step(text, at, &mut ignored, &mut |_, _| true) && next(at, found)
            }
        }
    }
}

fn sequence(nodes: &[Node], text: &[char], at: usize, found: &mut Captures, next: Next) -> bool {
    match nodes.split_first() {
        None => next(at, found),
        Some((first, rest)) => first.step(text, at, found, &mut |end, found| sequence(rest, text, end, found, next)),
    }
}

fn repeat(node: &Node, least: usize, most: usize, text: &[char], at: usize, found: &mut Captures, next: Next) -> bool {
    if most > 0
        && node.step(text, at, found, &mut |end, found| {
            // 一个字都没往前走的不再重复，不然停不下来。
            end > at && repeat(node, least.saturating_sub(1), most - 1, text, end, found, next)
        })
    {
        return true;
    }
    least == 0 && next(at, found)
}

struct Parser {
    source: Vec<char>,
    at: usize,
    groups: usize,
}

impl Parser {
    fn peek(&self) -> Option<char> {
        self.source.get(self.at).copied()
    }

    fn take(&mut self) -> Result<char, String> {
        let value = self.peek().ok_or("写了一半")?;
        self.at += 1;
        Ok(value)
    }

    fn eat(&mut self, expected: &str) -> bool {
        let matches = expected.chars().enumerate().all(|(index, value)| self.source.get(self.at + index) == Some(&value));
        if matches {
            self.at += expected.chars().count();
        }
        matches
    }

    fn either(&mut self) -> Result<Node, String> {
        let mut choices = vec![self.sequence()?];
        while self.eat("|") {
            choices.push(self.sequence()?);
        }
        Ok(if choices.len() == 1 { choices.remove(0) } else { Node::Either(choices) })
    }

    fn sequence(&mut self) -> Result<Node, String> {
        let mut nodes = Vec::new();
        while !matches!(self.peek(), None | Some('|' | ')')) {
            let node = self.atom()?;
            nodes.push(self.repeated(node)?);
        }
        Ok(Node::Sequence(nodes))
    }

    fn number(&mut self) -> Option<usize> {
        let start = self.at;
        while self.peek().is_some_and(|value| value.is_ascii_digit()) {
            self.at += 1;
        }
        self.source[start..self.at].iter().collect::<String>().parse().ok()
    }

    fn repeated(&mut self, node: Node) -> Result<Node, String> {
        let (least, most) = match self.peek() {
            Some('*') => (0, usize::MAX),
            Some('+') => (1, usize::MAX),
            Some('?') => (0, 1),
            Some('{') => {
                self.at += 1;
                let least = self.number().ok_or("次数不对")?;
                let most = if self.eat(",") { self.number().unwrap_or(usize::MAX) } else { least };
                if self.peek() != Some('}') {
                    return Err("次数不对".into());
                }
                (least, most)
            }
            _ => return Ok(node),
        };
        self.at += 1;
        if matches!(self.peek(), Some('?' | '+' | '*')) {
            return Err("不认得这种重复".into());
        }
        Ok(Node::Repeat { node: Box::new(node), least, most })
    }

    fn atom(&mut self) -> Result<Node, String> {
        match self.take()? {
            '^' => Ok(Node::Start),
            '$' => Ok(Node::End),
            '.' => Ok(Node::Any),
            '[' => self.set(),
            '(' => self.group(),
            '\\' if self.peek() == Some('b') => {
                self.at += 1;
                Ok(Node::Boundary)
            }
            '\\' => Ok(match self.escape()? {
                Item::Range(value, _) => Node::Char(value),
                item => Node::Set { negated: false, items: vec![item] },
            }),
            value if "*+?{}])".contains(value) => Err(format!("多出来一个 {value}")),
            value => Ok(Node::Char(value)),
        }
    }

    fn group(&mut self) -> Result<Node, String> {
        let kind = if self.eat("?:") {
            None
        } else if self.eat("?!") {
            let node = self.either()?;
            return if self.eat(")") { Ok(Node::NotAhead(Box::new(node))) } else { Err("括号没有写完".into()) };
        } else if self.peek() == Some('?') {
            return Err("不认得这种括号".into());
        } else {
            self.groups += 1;
            Some(self.groups)
        };
        let node = self.either()?;
        if !self.eat(")") {
            return Err("括号没有写完".into());
        }
        Ok(match kind {
            Some(index) => Node::Group(Box::new(node), index),
            None => node,
        })
    }

    fn set(&mut self) -> Result<Node, String> {
        let negated = self.eat("^");
        let mut items = Vec::new();
        loop {
            let item = match self.take()? {
                ']' => return Ok(Node::Set { negated, items }),
                '\\' => self.escape()?,
                value => Item::Range(value, value),
            };
            let ranged = self.peek() == Some('-') && self.source.get(self.at + 1).is_some_and(|value| *value != ']');
            match item {
                Item::Range(first, _) if ranged => {
                    self.at += 1;
                    let last = match self.take()? {
                        '\\' => self.escape()?,
                        value => Item::Range(value, value),
                    };
                    let Item::Range(last, _) = last else { return Err("范围不对".into()) };
                    items.push(Item::Range(first, last));
                }
                _ => items.push(item),
            }
        }
    }

    fn escape(&mut self) -> Result<Item, String> {
        let value = self.take()?;
        let literal = match value {
            'd' => return Ok(Item::Digit),
            'w' => return Ok(Item::Word),
            's' => return Ok(Item::Space),
            'p' if self.eat("{L}") => return Ok(Item::Letter),
            'n' => '\n',
            't' => '\t',
            'u' => {
                let digits: String = (0..4).map(|_| self.take()).collect::<Result<_, _>>()?;
                u32::from_str_radix(&digits, 16).ok().and_then(char::from_u32).ok_or("字符编号不对")?
            }
            _ if value.is_ascii_alphanumeric() => return Err(format!("不认得 \\{value}")),
            _ => value,
        };
        Ok(Item::Range(literal, literal))
    }
}

impl Pattern {
    pub fn new(source: &str) -> Result<Self, String> {
        let mut parser = Parser { source: source.chars().collect(), at: 0, groups: 0 };
        let root = parser.either().map_err(|error| format!("{error}：{source}"))?;
        if parser.at != parser.source.len() {
            return Err(format!("多出来一个括号：{source}"));
        }
        Ok(Self { root, groups: parser.groups })
    }

    /// 只从这一个位置开始比，不往后找。
    pub fn match_at(&self, text: &[char], at: usize) -> Option<Captures> {
        let mut found: Captures = vec![None; self.groups + 1];
        let mut end = 0;
        let matched = self.root.step(text, at, &mut found, &mut |stopped, _| {
            end = stopped;
            true
        });
        matched.then(|| {
            found[0] = Some((at, end));
            found
        })
    }

    pub fn find(&self, text: &[char], from: usize) -> Option<Captures> {
        (from..=text.len()).find_map(|at| self.match_at(text, at))
    }

    pub fn is_match(&self, text: &str) -> bool {
        let text: Vec<char> = text.chars().collect();
        self.find(&text, 0).is_some()
    }

    /// 第一处换掉，剩下的不动。没有就原样给回来。
    pub fn replace_first(&self, text: &str, by: impl Fn(&[char], &Captures) -> String) -> String {
        let text: Vec<char> = text.chars().collect();
        match self.find(&text, 0) {
            Some(found) => {
                let (start, end) = found[0].unwrap_or((0, 0));
                text[..start].iter().chain(&by(&text, &found).chars().collect::<Vec<_>>()).chain(&text[end..]).collect()
            }
            None => text.iter().collect(),
        }
    }

    pub fn replace_all(&self, text: &str, by: &str) -> String {
        self.replace_all_with(text, |_| by.to_string())
    }

    /// 每一处换成什么，看那一处写着什么。
    pub fn replace_all_with(&self, text: &str, by: impl Fn(&str) -> String) -> String {
        let text: Vec<char> = text.chars().collect();
        let mut result = String::new();
        let mut at = 0;
        while at <= text.len() {
            match self.match_at(&text, at).and_then(|found| found[0]) {
                Some((_, end)) if end > at => {
                    result.push_str(&by(&text[at..end].iter().collect::<String>()));
                    at = end;
                }
                _ => {
                    if let Some(value) = text.get(at) {
                        result.push(*value);
                    }
                    at += 1;
                }
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::Pattern;

    fn first(pattern: &str, text: &str) -> Option<String> {
        let text: Vec<char> = text.chars().collect();
        let (start, end) = Pattern::new(pattern).unwrap().find(&text, 0)?[0]?;
        Some(text[start..end].iter().collect())
    }

    #[test]
    fn matches_what_the_rules_are_written_with() {
        for (pattern, text, expected) in [
            ("a|bc", "xbc", Some("bc")),
            (r"\b(?:log[ -]?[io]n|2fa)\b", "please log-in now", Some("log-in")),
            (r"\blogin\b", "logins", None),
            (r"next(?! page)", "next page next", Some("next")),
            (r"^[+-][\d\s.,%()/-]*\d[\d\s.,%()/-]*$", "+86 138-0000", Some("+86 138-0000")),
            (r"^(?:={3,}|-{3,})$", "----", Some("----")),
            (r"^(?:={3,}|-{3,})$", "--=-", None),
            (r"[^a-z_]rtd\s*\(", "(rtd (", Some("(rtd (")),
            (r"(?:[._]\d+)+", "a_1.22.3b", Some("_1.22.3")),
            (r"^[\p{L}\d]{1,3}$", "客户1", Some("客户1")),
            (r"^[\p{L}\d]{1,3}$", "客户12", None),
            (r"[\[\]\\]", r"a\b", Some(r"\")),
            (r"\u4ed8[¥$\d]", "付¥8", Some("付¥")),
        ] {
            assert_eq!(first(pattern, text).as_deref(), expected, "{pattern} on {text}");
        }
    }

    #[test]
    fn gives_the_part_in_brackets_and_replaces() {
        let text: Vec<char> = "查询库存".chars().collect();
        assert_eq!(Pattern::new("^(?:新增|查询)(.+)$").unwrap().find(&text, 0).unwrap()[1], Some((2, 4)));
        assert_eq!(Pattern::new(r"\s+").unwrap().replace_all("a  b c", " "), "a b c");
        assert_eq!(
            Pattern::new(r"_(\d+)_").unwrap().replace_first("a_12_b_3_", |text, found| {
                let (start, end) = found[1].unwrap();
                text[start..end].iter().collect()
            }),
            "a12b_3_"
        );
    }

    #[test]
    fn refuses_anything_it_does_not_know() {
        for pattern in ["(", ")", "a{", "a*?", "(?<=a)b", r"\1", r"\p{Cf}", "[a", "*"] {
            assert!(Pattern::new(pattern).is_err(), "{pattern}");
        }
    }

    #[test]
    fn stays_quick_on_long_text() {
        let long = "-".repeat(2_000);
        assert!(!Pattern::new(r"^[+-][\d\s.,%()/-]*\d$").unwrap().is_match(&long));
        assert!(!Pattern::new(r"(?:a*)*b").unwrap().is_match(&"-".repeat(2_000)));
    }
}
