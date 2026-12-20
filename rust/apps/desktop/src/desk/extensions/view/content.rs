use super::*;

fn icon(entry: &Entry) -> I {
    match entry.id.as_str() {
        "files" => I::Files,
        "browser" => I::Globe,
        "memory" => I::Notebook,
        "github" => I::GitBranch,
        "sequential-thinking" => I::Brain,
        _ => match entry.kind {
            Kind::Mcp => I::Plug,
            Kind::Plugin => I::Puzzle,
            Kind::Skill => I::Sparkles,
        },
    }
}

fn labels(families: &[Family]) -> String {
    Family::ALL
        .into_iter()
        .filter(|family| families.contains(family))
        .map(Family::label)
        .collect::<Vec<_>>()
        .join(" · ")
}

impl Desk {
    pub(super) fn extension_installed(
        &self,
        width: f32,
        colors: Colors,
        count: usize,
        cx: &Context<Self>,
    ) -> Div {
        let state = &self.extensions;
        let page = state.installed_page;
        let entries = state
            .inventory
            .entries
            .iter()
            .enumerate()
            .filter(|(_, entry)| state.listed(entry))
            .skip(page * INSTALLED_PAGE)
            .take(INSTALLED_PAGE);
        let mut installed =
            row()
                .gap(px(6.))
                .flex_wrap()
                .children(entries.map(|(index, entry)| {
                    let families: Vec<_> = entry.installs.iter().map(|item| item.family).collect();
                    let name = format!("{} · {}", entry.name, labels(&families));
                    colors
                        .button(
                            interactive(
                                ("ext-installed", index),
                                move |s, w, c| {
                                    s.extension_detail(index, w, c);
                                },
                                cx,
                            ),
                            state.detail == Some(index),
                        )
                        .max_w(px((width - 40.).clamp(160., 310.)))
                        .aria_label(name.clone())
                        .child(glyph(icon(entry), 14.))
                        .child(div().min_w_0().truncate().child(name))
                        .when(entry.warning().is_some(), |d| {
                            d.child(glyph(I::TriangleAlert, 14.).text_color(rgb(colors.gold())))
                        })
                }));
        let pages = count.div_ceil(INSTALLED_PAGE);
        if pages > 1 {
            installed = installed.child(colors.note(format!("{} / {pages}", page + 1)));
            for forward in [false, true] {
                let next = if forward {
                    page + 1
                } else {
                    page.saturating_sub(1)
                };
                if next != page && next < pages {
                    installed = installed.child(
                        colors
                            .button(
                                interactive(
                                    ("ext-installed-shift", forward as usize),
                                    move |s, _, c| {
                                        s.extensions.installed_page = next;
                                        c.notify();
                                    },
                                    cx,
                                ),
                                false,
                            )
                            .child(if forward { "下一页" } else { "上一页" }),
                    );
                }
            }
        }
        installed
    }

    fn extension_card(
        &self,
        index: usize,
        entry: &Entry,
        colors: Colors,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let installed = !entry.installs.is_empty();
        let supported = labels(&entry.supported);
        let title = format!("{}，适用于 {supported}", entry.name);
        let description = if entry.review.is_none() && entry.summary == entry.kind.label() {
            format!("{} · {supported}", entry.summary)
        } else {
            entry.summary.clone()
        };
        colors
            .button(
                interactive(
                    ("ext-entry", index),
                    move |s, w, c| {
                        s.extension_detail(index, w, c);
                    },
                    cx,
                ),
                false,
            )
            .aria_label(title)
            .flex_1()
            .min_w_0()
            .h(px(85.))
            .px(px(13.))
            .gap(px(12.))
            .rounded(px(11.))
            .child(
                row()
                    .size(px(38.))
                    .flex_shrink_0()
                    .justify_center()
                    .rounded(px(10.))
                    .bg(rgb(colors.pick(0xf4f4f6, 0x262934)))
                    .text_color(rgb(colors.pick(0x445f8d, 0xabc3eb)))
                    .child(glyph(icon(entry), 20.)),
            )
            .child(
                stack()
                    .min_w_0()
                    .flex_1()
                    .gap(px(5.))
                    .child(
                        row()
                            .gap(px(7.))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(14.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(entry.name.clone()),
                            )
                            .when(entry.group == Group::Builtin, |d| {
                                d.child(glyph(I::Lock, 13.))
                            })
                            .when(installed, |d| {
                                d.child(dot(colors.pick(0x19745b, 0x82ceb4), 6.))
                            })
                            .child(gap())
                            .when(entry.review.is_some(), |d| {
                                d.child(colors.note(supported).flex_shrink_0())
                            }),
                    )
                    .child(colors.note(description).truncate()),
            )
            .child(glyph(I::ChevronRight, 15.).text_color(rgb(colors.muted())))
    }

    pub(super) fn extension_list(&self, width: f32, colors: Colors, cx: &Context<Self>) -> Div {
        let state = &self.extensions;
        let query = state.input.read(cx).value().to_lowercase();
        let words: Vec<_> = query.split_whitespace().collect();
        let groups: &[Group] = if state.skills {
            &[Group::Skills, Group::Builtin]
        } else if state.custom {
            &[Group::Custom]
        } else {
            &[Group::Common, Group::Coding, Group::Claude, Group::Gpt]
        };
        let mut list = stack().gap(px(20.)).min_w_0();
        let mut any = false;
        for &group in groups {
            let mut items: Vec<_> = state
                .inventory
                .entries
                .iter()
                .enumerate()
                .filter(|(_, entry)| entry.group == group && entry.matches(state.filter, &words))
                .collect();
            if items.is_empty() {
                continue;
            }
            any = true;
            let count = items.len();
            let mut section = row().gap(px(8.)).flex_wrap();
            if matches!(group, Group::Claude | Group::Gpt) && words.is_empty() && count > 4 {
                let vendor = usize::from(group == Group::Gpt);
                let expanded = state.expanded[vendor];
                if !expanded {
                    items.truncate(4);
                }
                section = section.child(
                    colors
                        .button(
                            interactive(
                                ("ext-market", vendor),
                                move |s, _, c| {
                                    s.extensions.expanded[vendor] = !expanded;
                                    c.notify();
                                },
                                cx,
                            ),
                            false,
                        )
                        .child(group.title())
                        .child(glyph(
                            if expanded {
                                I::ChevronDown
                            } else {
                                I::ChevronRight
                            },
                            14.,
                        )),
                );
            } else {
                section = section.child(heading(group.title()).text_size(px(15.)));
            }
            section = section.child(colors.note(count.to_string()));
            if group == Group::Builtin {
                section = section.child(colors.note("随 Codex 一同更新，不可删除"));
            }
            let columns = if width >= 800. { 2 } else { 1 };
            let grid = stack()
                .gap(px(9.))
                .children(items.chunks(columns).map(|pair| {
                    row()
                        .gap(px(10.))
                        .children(
                            pair.iter()
                                .map(|&(i, entry)| self.extension_card(i, entry, colors, cx)),
                        )
                        .when(columns == 2 && pair.len() == 1, |d| d.child(gap()))
                }));
            let section = stack().gap(px(9.)).child(section).child(grid);
            if group == Group::Gpt {
                list = list.child(
                    section
                        .id("ext-gpt-official")
                        .anchor_scroll(state.gpt_anchor.clone()),
                );
            } else {
                list = list.child(section);
            }
        }
        if !any {
            let empty = if !words.is_empty() {
                "没有找到匹配项，请尝试其他关键词。"
            } else if state.inventory.loaded.is_empty() && (state.skills || state.custom) {
                "尚未读取安装清单。打开清单后可在这里查看。"
            } else if state.filter.is_some() {
                "当前工具没有匹配项。"
            } else if state.skills {
                "清单中没有可显示的技能。"
            } else {
                "清单中没有可显示的自定义连接或插件。"
            };
            list = list.child(
                colors
                    .box_view()
                    .items_center()
                    .py(px(32.))
                    .child(
                        glyph(if state.skills { I::Sparkles } else { I::Puzzle }, 26.)
                            .text_color(rgb(colors.gold())),
                    )
                    .child(colors.note(empty))
                    .when(!words.is_empty(), |d| {
                        d.child(
                            colors
                                .button(
                                    interactive(
                                        "ext-clear-query",
                                        |s, w, c| {
                                            s.extensions.input.update(c, |input, cx| {
                                                input.set_value("", w, cx);
                                                input.focus(w, cx);
                                            });
                                        },
                                        cx,
                                    ),
                                    false,
                                )
                                .child("清除搜索"),
                        )
                    })
                    .when(state.filter.is_some(), |d| {
                        d.child(
                            colors
                                .button(
                                    interactive(
                                        "ext-all-tools",
                                        |s, _, c| {
                                            s.extensions.filter = None;
                                            c.notify();
                                        },
                                        cx,
                                    ),
                                    false,
                                )
                                .child("查看全部工具"),
                        )
                    }),
            );
        }
        if state.skills
            && state
                .inventory
                .entries
                .iter()
                .any(|entry| entry.group == Group::Gpt)
        {
            list = list.child(
                row()
                    .gap(px(8.))
                    .flex_wrap()
                    .child(colors.note("OpenAI 官方技能已并入插件，可在推荐目录中查看。"))
                    .child(
                        colors
                            .button(
                                interactive("ext-show-gpt", Self::show_gpt_extensions, cx),
                                false,
                            )
                            .child("GPT 官方")
                            .child(glyph(I::ChevronRight, 14.)),
                    ),
            );
        } else if !state.skills && !state.custom {
            list = list.child(colors.note(
                "精选内容来自随应用提供的目录。第三方软件由各自作者维护，使用前请确认所需权限。",
            ));
        }
        list
    }

    pub(super) fn extension_information(
        &self,
        entry: &Entry,
        colors: Colors,
        cx: &Context<Self>,
    ) -> Div {
        let mut info = colors
            .box_view()
            .gap(px(13.))
            .child(
                row()
                    .gap(px(11.))
                    .child(glyph(icon(entry), 25.).text_color(rgb(colors.gold())))
                    .child(heading(entry.name.clone()).min_w_0().truncate())
                    .child(gap())
                    .child(colors.note(entry.kind.label()).flex_shrink_0()),
            )
            .child(colors.note(entry.summary.clone()))
            .child(colors.note(format!("适用于  {}", labels(&entry.supported))))
            .child(colors.note(format!(
                "{}  {}",
                if entry.kind == Kind::Mcp {
                    "连接名"
                } else {
                    "名称"
                },
                entry.id
            )));
        if let Some(review) = &entry.review {
            info = info
                .child(colors.note(format!(
                    "{}  ·  {}  ·  {}",
                    review.publisher, review.runtime, review.version
                )))
                .child(colors.note(format!(
                    "目录复核日期  {}  ·  {}",
                    review.verified,
                    if review.account {
                        "需要服务账号"
                    } else {
                        "无需服务账号"
                    }
                )))
                .child(
                    colors
                        .note(review.risk.clone())
                        .p(px(11.))
                        .rounded(px(8.))
                        .bg(rgb(colors.soft()))
                        .text_color(rgb(colors.gold())),
                );
        }
        let mut locations = colors
            .box_view()
            .child(heading("安装位置").text_size(px(15.)));
        if entry.installs.is_empty() {
            locations =
                locations.child(colors.note(if self.extensions.inventory.loaded.is_empty() {
                    "尚未读取安装清单。"
                } else {
                    "当前清单中未列出安装位置。"
                }));
        } else {
            for install in &entry.installs {
                let mut line = row()
                    .gap(px(12.))
                    .flex_wrap()
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(install.family.label()),
                    )
                    .child(colors.note(install.scope));
                if install.disabled {
                    line = line.child(colors.note("已停用"));
                }
                if let Some(warning) = install.warning {
                    line = line.child(colors.note(warning).text_color(rgb(colors.gold())));
                }
                locations = locations.child(line);
            }
            locations = locations.child(colors.note("以上状态来自打开的清单，未在本机检测。"));
        }
        stack()
            .gap(px(15.))
            .child(
                row().child(
                    colors
                        .button(
                            interactive(
                                "ext-return",
                                |s, w, c| {
                                    s.extensions_escape(w, c);
                                },
                                cx,
                            ),
                            false,
                        )
                        .child(glyph(I::ArrowLeft, 15.))
                        .child("返回列表"),
                ),
            )
            .child(info)
            .child(locations)
    }
}
