//! The handoff's block treatment, bounded to a single short response. Links,
//! embedded HTML and image references remain inert text in the native view.
use super::*;

#[derive(Debug, PartialEq)]
enum Block<'a> {
    Prose(&'a str),
    Heading(usize, &'a str),
    Quote(&'a str),
    Code {
        language: &'a str,
        start: usize,
        end: usize,
        closed: bool,
    },
}

fn fence(line: &str) -> Option<(u8, usize, &str)> {
    let source = line.trim_start_matches(' ');
    if line.len() - source.len() > 3 {
        return None;
    }
    let ch = *source.as_bytes().first()?;
    if !matches!(ch, b'`' | b'~') {
        return None;
    }
    let n = source.bytes().take_while(|b| *b == ch).count();
    let info = source[n..].trim();
    if n < 3 || ch == b'`' && info.contains('`') {
        return None;
    }
    Some((ch, n, info))
}

fn blocks(text: &str) -> Vec<Block<'_>> {
    let mut result = Vec::new();
    let mut offset = 0;
    let mut prose = 0;
    let mut code = None;
    for line in text.split_inclusive('\n') {
        if result.len() > 32 {
            return vec![Block::Prose(text)];
        }
        let from = offset;
        offset += line.len();
        if let Some((marker, min, language, start)) = code {
            if fence(line).is_some_and(|(c, n, rest)| c == marker && n >= min && rest.is_empty()) {
                result.push(Block::Code {
                    language,
                    start,
                    end: from,
                    closed: true,
                });
                code = None;
                prose = offset;
            }
            continue;
        }
        let t = line.trim();
        let hashes = t.bytes().take_while(|b| *b == b'#').count();
        let block = if let Some((marker, n, info)) = fence(line) {
            let language = info
                .split_whitespace()
                .next()
                .filter(|name| {
                    name.len() <= 24
                        && name
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"#+_.-".contains(&b))
                })
                .unwrap_or("代码");
            code = Some((marker, n, language, offset));
            None
        } else if (1..=3).contains(&hashes) && t[hashes..].starts_with(' ') {
            Some(Block::Heading(hashes, t[hashes..].trim()))
        } else if let Some(quote) = t.strip_prefix("> ") {
            Some(Block::Quote(quote))
        } else {
            continue;
        };
        if prose < from {
            result.push(Block::Prose(&text[prose..from]));
        }
        if let Some(block) = block {
            result.push(block);
        }
        prose = offset;
    }
    if let Some((_, _, language, start)) = code {
        result.push(Block::Code {
            language,
            start,
            end: text.len(),
            closed: false,
        });
    } else if prose < text.len() {
        result.push(Block::Prose(&text[prose..]));
    }
    result
}

pub(super) fn render(desk: &Desk, msg: &ChatMessage, p: Palette, cx: &Context<Desk>) -> Div {
    let id = msg.id;
    let base = || {
        div()
            .min_w_0()
            .max_w_full()
            .text_size(px(14.))
            .line_height(px(23.))
    };
    stack()
        .w_full()
        .min_w_0()
        .gap(px(6.))
        .children(blocks(&msg.text).into_iter().map(|b| {
            match b {
                Block::Prose(text) => base().child(text.trim_end_matches(['\r', '\n']).to_owned()),
                Block::Heading(level, title) => base()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_size(px(19. - level as f32))
                    .line_height(px(25.))
                    .child(title.to_owned()),
                Block::Quote(text) => base()
                    .pl(px(10.))
                    .border_l_1()
                    .border_color(rgb(p.border))
                    .text_color(rgb(p.detail))
                    .child(text.to_owned()),
                Block::Code {
                    language,
                    start,
                    end,
                    closed,
                } => {
                    let target = CopyTarget::Code(id, start, end);
                    let copied = desk.chat.copied == Some(target);
                    let bar = row()
                        .h(px(29.))
                        .px(px(6.))
                        .gap(px(5.))
                        .child(p.note(language.to_owned()))
                        .child(gap())
                        .when(closed && start < end, |v| {
                            v.child(
                                p.action(
                                    (SharedString::from(format!("chat-code-{id}")), start),
                                    "复制代码",
                                    move |s, w, c| s.copy_chat_message(target, w, c),
                                    cx,
                                )
                                .child(glyph(if copied { I::Check } else { I::Copy }, 13.))
                                .child(if copied {
                                    "已复制"
                                } else {
                                    "复制代码"
                                }),
                            )
                        });
                    stack()
                        .min_w_0()
                        .rounded(px(7.))
                        .bg(rgb(p.rail))
                        .child(bar)
                        .child(
                            base()
                                .p(px(9.))
                                .text_size(px(13.))
                                .bg(rgb(p.input))
                                .font_family(if cfg!(windows) {
                                    "Consolas"
                                } else if cfg!(target_os = "macos") {
                                    "Menlo"
                                } else {
                                    "monospace"
                                })
                                .child(
                                    msg.text[start..end]
                                        .trim_end_matches(['\r', '\n'])
                                        .to_owned(),
                                ),
                        )
                }
            }
        }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn code_copy_uses_original_bytes_and_fences_do_not_mix() {
        let text = "## 示例\r\n```rust\r\n  中文🙂\r\n~~~\r\n```\r\n> 注释\n~~~c++\n未完成";
        let sections = blocks(text);
        assert!(matches!(sections[0], Block::Heading(2, "示例")));
        let Block::Code {
            language: "rust",
            start,
            end,
            closed: true,
        } = sections[1]
        else {
            panic!("missing code")
        };
        assert_eq!(&text[start..end], "  中文🙂\r\n~~~\r\n");
        assert!(matches!(sections[2], Block::Quote("注释")));
        assert!(matches!(
            sections[3],
            Block::Code {
                language: "c++",
                closed: false,
                ..
            }
        ));
    }
    #[test]
    fn bounded_markup_keeps_links_literal_and_falls_back_for_dense_content() {
        let url = "[链接](https://example.invalid) `代码`";
        assert_eq!(blocks(url), vec![Block::Prose(url)]);
        let long = "> 引用\n".repeat(80);
        assert_eq!(blocks(&long), vec![Block::Prose(&long)]);
    }
}
