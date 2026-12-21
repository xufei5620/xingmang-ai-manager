//! Parse untrusted HTML into an inert tree, then project it into ordinary
//! text. No CSS, src, href, script, form or other action reaches the desktop.
use super::Failure;
use html5ever::{parse_document, serialize::serialize, tendril::TendrilSink};
use markup5ever_rcdom::{Handle, NodeData, RcDom, SerializableHandle};
use regex::Regex;
use std::{
    io::{self, Write},
    sync::LazyLock,
};

const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_NODES: usize = 20_000;
const MAX_DEPTH: usize = 32;
const MAX_VISIBLE: usize = 65_536;
const BAD: Failure = Failure::Network;
static COLLECTION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bdata-newapi-collection\s*=").unwrap());
static TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<(/?)([a-z][a-z0-9_-]*)\b[^<>]*>").unwrap());
static LINK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"!?\[([^\]\n]{0,1024})\]\([^\n)]*\)").unwrap());
static ADDRESS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:[a-z][a-z0-9+.-]{1,15}://|javascript:|data:|mailto:|file:)[^\s，。；、）)]*|(?:[a-z0-9_-]{1,63}\.)+(?:com|cn|cc|net|org|io|ai|top|xyz|me|co|app|dev|vip|site|online|shop|tech|info|link|cloud|pro|fun|club|icu|test|invalid)(?-u:\b)(?::[0-9]{1,5})?(?:/[^\s，。；、）)]*)?").unwrap()
});
static SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:bearer\s+|sk-|(?:access_token|api[_-]?key|refresh_token)\s*[:=]\s*)[a-z0-9_./+=-]+").unwrap()
});

pub(super) fn truncate(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        None => s.to_owned(),
        Some((index, _)) => format!("{}…", &s[..index]),
    }
}

fn tag(node: &Handle) -> &str {
    match &node.data {
        NodeData::Element { name, .. } => name.local.as_ref(),
        _ => "",
    }
}

fn attribute(node: &Handle, name: &str) -> Option<String> {
    if let NodeData::Element { attrs, .. } = &node.data {
        attrs
            .borrow()
            .iter()
            .find(|a| a.name.local.as_ref() == name)
            .map(|a| a.value.to_string())
    } else {
        None
    }
}

fn class(node: &Handle, name: &str) -> bool {
    attribute(node, "class").is_some_and(|v| v.split_ascii_whitespace().any(|s| s == name))
}

fn descendants(node: &Handle) -> Vec<Handle> {
    let mut stack = node.children.borrow().clone();
    let mut all = Vec::new();
    while let Some(n) = stack.pop() {
        stack.extend(n.children.borrow().iter().cloned());
        all.push(n);
    }
    all
}

// RcDom tears down the entire subtree when its document is dropped, even
// when a caller still owns a handle to <body>. Keep both alive together.
fn document(source: &str) -> Result<(RcDom, Handle), Failure> {
    if source.len() > MAX_BYTES
        || source.matches('<').take(MAX_NODES * 2 + 1).count() > MAX_NODES * 2
    {
        return Err(BAD);
    }
    // Keep pathological nesting and attribute storms out of the tree
    // builder. Count actual nodes and depth again after HTML error recovery.
    let mut nesting = 0usize;
    for cap in TAG.captures_iter(source) {
        if cap[0].matches('=').take(513).count() > 512 {
            return Err(BAD);
        }
        if &cap[1] == "/" {
            nesting = nesting.saturating_sub(1);
        } else if !matches!(
            &*cap[2].to_ascii_lowercase(),
            "area"
                | "base"
                | "br"
                | "col"
                | "embed"
                | "hr"
                | "img"
                | "input"
                | "link"
                | "meta"
                | "param"
                | "source"
                | "track"
                | "wbr"
                | "p"
                | "li"
                | "td"
                | "th"
                | "tr"
                | "option"
        ) {
            nesting += 1;
            if nesting > MAX_DEPTH * 2 {
                return Err(BAD);
            }
        }
    }
    let dom = parse_document(RcDom::default(), Default::default()).one(source);
    let mut todo = vec![(dom.document.clone(), 0usize)];
    let mut nodes = 0;
    let mut body = None;
    while let Some((node, depth)) = todo.pop() {
        nodes += 1;
        if nodes > MAX_NODES + 4 || depth > MAX_DEPTH + 2 {
            return Err(BAD);
        }
        if tag(&node) == "body" {
            body = Some(node.clone())
        }
        todo.extend(
            node.children
                .borrow()
                .iter()
                .map(|child| (child.clone(), depth + 1)),
        );
    }
    Ok((dom, body.ok_or(BAD)?))
}

fn push_break(out: &mut String) {
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n')
    }
}

fn project(node: &Handle, out: &mut String) {
    if out.len() > MAX_VISIBLE * 4 {
        return;
    }
    if let NodeData::Text { contents } = &node.data {
        out.push_str(&contents.borrow());
        return;
    }
    let name = tag(node);
    if matches!(
        name,
        "style"
            | "script"
            | "template"
            | "noscript"
            | "svg"
            | "math"
            | "object"
            | "embed"
            | "iframe"
            | "canvas"
            | "head"
            | "video"
            | "audio"
            | "form"
            | "button"
            | "input"
            | "textarea"
            | "select"
            | "title"
            | "base"
            | "link"
            | "meta"
    ) || attribute(node, "hidden").is_some()
        || attribute(node, "aria-hidden").is_some_and(|s| s == "true")
    {
        return;
    }
    let block = matches!(
        name,
        "br" | "p"
            | "hr"
            | "section"
            | "div"
            | "article"
            | "aside"
            | "header"
            | "footer"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "ul"
            | "ol"
            | "li"
            | "pre"
            | "blockquote"
            | "details"
            | "summary"
            | "tr"
            | "table"
    );
    if block {
        push_break(out)
    }
    if name == "li" {
        out.push_str("• ")
    }
    if name == "img" {
        let alt = attribute(node, "alt").unwrap_or_default();
        if alt.trim().is_empty() {
            out.push_str("[图片]")
        } else {
            out.push_str(&format!("[图片：{}]", truncate(&alt, 120)))
        }
    }
    for child in node.children.borrow().iter() {
        project(child, out)
    }
    if matches!(name, "td" | "th") {
        out.push(' ')
    }
    if block {
        push_break(out)
    }
}

fn clean(source: &str) -> String {
    let clipped = truncate(source, MAX_VISIBLE);
    let stripped = LINK.replace_all(&clipped, "$1");
    let stripped = ADDRESS.replace_all(&stripped, " ");
    let stripped = SECRET.replace_all(&stripped, "[已隐藏]");
    let filtered=stripped.chars().filter(|c| matches!(c,'\n'|'\t') || !(c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\u{200b}'|'\u{feff}'))).collect::<String>();
    let mut lines = Vec::new();
    let mut fenced = false;
    for line in filtered.lines() {
        let mut line = line.trim();
        if line.starts_with("\x60\x60\x60") || line.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        if !fenced {
            line = line.trim_start_matches('#').trim_start_matches('>').trim();
        }
        let line = if fenced {
            line.to_owned()
        } else {
            line.replace("**", "")
                .replace("__", "")
                .replace("~~", "")
                .replace('\x60', "")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        };
        if !line.is_empty() {
            lines.push(line)
        }
        if lines.len() == 1024 {
            lines.push("…".into());
            break;
        }
    }
    lines.join("\n")
}

fn visible(node: &Handle) -> String {
    let mut out = String::new();
    project(node, &mut out);
    clean(&out)
}

pub(super) fn plain(source: &str) -> String {
    if !source.contains(['<', '&']) {
        return clean(source);
    }
    document(source)
        .map(|(_dom, body)| visible(&body))
        .unwrap_or_else(|_| "公告内容格式异常，请刷新后重试。".into())
}

pub(super) struct Collected {
    pub title: String,
    pub text: String,
    pub id: String,
}

#[derive(Default)]
struct Inner(Vec<u8>);

impl Write for Inner {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.0.len() + buf.len() > MAX_BYTES {
            return Err(io::Error::other("announcement too large"));
        }
        self.0.extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn item(entry: &Handle) -> Option<Collected> {
    let children = entry.children.borrow();
    let mut summaries = children
        .iter()
        .filter(|n| tag(n) == "summary" && class(n, "collection-summary"));
    let mut bodies = children.iter().filter(|n| class(n, "collection-body"));
    let summary = summaries.next()?;
    let body = bodies.next()?;
    if summaries.next().is_some()
        || bodies.next().is_some()
        || descendants(entry)
            .iter()
            .any(|n| tag(n) == "details" && class(n, "collection-entry"))
    {
        return None;
    }
    let items = descendants(summary);
    let mut titles = items.iter().filter(|n| class(n, "collection-entry-title"));
    let mut raw_title = String::new();
    project(titles.next()?, &mut raw_title);
    let raw_title = raw_title.split_whitespace().collect::<Vec<_>>().join(" ");
    if titles.next().is_some() || raw_title.is_empty() || raw_title.encode_utf16().count() > 512 {
        return None;
    }
    let text = visible(body);
    let title = clean(&raw_title);
    if title.is_empty() || text.is_empty() {
        return None;
    }
    // Hash this one normalized innerHTML, not the entire collection or its
    // changing wrapper ID. The raw serialization is never returned.
    let mut inner = Inner::default();
    serialize(
        &mut inner,
        &SerializableHandle::from(body.clone()),
        Default::default(),
    )
    .ok()?;
    let html = std::str::from_utf8(&inner.0).ok()?.trim();
    let material = serde_json::to_string(&(raw_title, html)).ok()?;
    let id = format!("newapi-{}", super::decode::digest(&material));
    Some(Collected { title, text, id })
}

pub(super) fn collection(source: &str) -> Result<Option<Vec<Collected>>, Failure> {
    if !COLLECTION.is_match(source) {
        return Ok(None);
    }
    let (_dom, body) = document(source)?;
    let children = body.children.borrow();
    if children
        .iter()
        .any(|n| matches!(&n.data,NodeData::Text{contents} if !contents.borrow().trim().is_empty()))
    {
        return Err(BAD);
    }
    let mut roots = children.iter().filter(|n| !tag(n).is_empty());
    let root = roots.next().ok_or(BAD)?;
    if roots.next().is_some() || attribute(root, "data-newapi-collection").as_deref() != Some("v1")
    {
        return Err(BAD);
    }
    let rows = root.children.borrow();
    let entries = rows
        .iter()
        .filter(|n| tag(n) == "details" && class(n, "collection-entry"))
        .collect::<Vec<_>>();
    if entries.len() > 100 {
        return Err(BAD);
    }
    let mut known = std::collections::HashSet::new();
    let parsed = entries
        .into_iter()
        .filter_map(item)
        .filter(|e| known.insert(e.id.clone()))
        .collect::<Vec<_>>();
    if parsed.is_empty() {
        return Err(BAD);
    }
    Ok(Some(parsed))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readable_inert_text_omits_external_actions_handlers_and_credentials() {
        let text = plain(
            r#"<style>secret css</style><h1>提示</h1><script>hidden()</script><p style="position:fixed">**正文** <a href="javascript:alert(1)">帮助</a></p><img alt="说明" src="https://bad.test/img"><iframe>ignore</iframe><p>详见 [详情](https://bad.test/path) 或 xm.solov.cc</p><p>Bearer sensitive sk-private</p>"#,
        );
        for expected in ["提示", "正文", "帮助", "图片：说明", "详情"] {
            assert!(text.contains(expected))
        }
        for denied in [
            "https",
            "bad.test",
            "fixed",
            "javascript",
            "ignore",
            "hidden",
            "<img",
            "solov.cc",
            "secret css",
            "sensitive",
            "sk-private",
        ] {
            assert!(!text.contains(denied))
        }
        assert_eq!(
            plain("## 使用说明\n1. 进入画布\n2. 选择模型"),
            "使用说明\n1. 进入画布\n2. 选择模型"
        );
    }

    #[test]
    fn collections_skip_bad_siblings_and_keep_the_same_id_after_reordering() {
        let one = r#"<details class="collection-entry"><summary class="collection-summary"><b class="collection-entry-title">旧公告</b></summary><div class="collection-body"><p>内容</p></div></details>"#;
        let two = one.replace("旧公告", "新公告");
        let bad = r#"<details class="collection-entry"><summary class="collection-summary">无正文</summary></details>"#;
        let docs = |content: &str| format!(r#"<div data-newapi-collection="v1">{content}</div>"#);
        let first = collection(&docs(one)).unwrap().unwrap();
        let other = collection(&docs(&format!("{two}{bad}{one}{one}")))
            .unwrap()
            .unwrap();
        assert_eq!(other.len(), 2);
        assert_eq!(first[0].id, other[1].id);
        assert_eq!(
            first[0].id,
            format!(
                "newapi-{}",
                super::super::decode::digest(r#"["旧公告","<p>内容</p>"]"#)
            )
        );
        assert!(collection(&docs(bad)).is_err());
        assert!(collection(&docs(&one.repeat(101))).is_err());
        assert!(collection(&docs(one).replace("v1", "v2")).is_err());
    }

    #[test]
    fn structural_limits_do_not_leak_raw_markup_in_fallback_text() {
        for text in [
            "<div>".repeat(70),
            "<br>".repeat(20_001),
            format!("<p>{}</p>", "字".repeat(MAX_BYTES / 3 + 1)),
        ] {
            assert!(document(&text).is_err());
            assert!(!plain(&text).contains('<'));
        }
    }
}
