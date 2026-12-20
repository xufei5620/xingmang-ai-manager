//! Offline extension browser. Loading customer configuration, probing MCP
//! connections and invoking plug-in installers are deliberately outside this UI.
use super::*;
mod inventory;
mod view;
use inventory::{Entry, Family, Group, Inventory, Kind};

const INSTALLED_PAGE: usize = 8;

pub(super) struct Extensions {
    input: Entity<InputState>,
    _changed: Subscription,
    categories: [FocusHandle; 2],
    tabs: [FocusHandle; 2],
    skills: bool,
    custom: bool,
    filter: Option<Family>,
    detail: Option<usize>,
    list_offset: Point<Pixels>,
    inventory: Inventory,
    expanded: [bool; 2],
    gpt_anchor: Option<ScrollAnchor>,
    installed_page: usize,
    error: Option<&'static str>,
    busy: bool,
    format_help: bool,
}

impl Extensions {
    pub(super) fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let input = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("搜索插件")
                .validate(|value, _| value.chars().count() <= 100)
        });
        let changed = cx.subscribe_in(&input, w, |s, _, event, _, c| {
            if matches!(event, InputEvent::Change) && s.nav.page() == Page::Extensions {
                s.extensions_top();
                c.notify();
            }
        });
        Self {
            input,
            _changed: changed,
            categories: std::array::from_fn(|_| cx.focus_handle()),
            tabs: std::array::from_fn(|_| cx.focus_handle()),
            skills: false,
            custom: false,
            filter: None,
            detail: None,
            list_offset: Point::default(),
            inventory: Inventory::catalog(),
            expanded: [false; 2],
            gpt_anchor: None,
            installed_page: 0,
            error: None,
            busy: false,
            format_help: false,
        }
    }

    pub(super) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.input.read(cx).focus_handle(cx).is_focused(w)
    }

    pub(super) fn composing(&self, cx: &App) -> bool {
        self.input.read(cx).is_composing()
    }

    fn replace(&mut self, inventory: Inventory) {
        self.error = inventory
            .partial
            .then_some("一部分内容无法显示。请检查工具、条目格式与数量，或重新选择清单。");
        self.inventory = inventory;
        self.detail = None;
        self.installed_page = 0;
        self.expanded = [false; 2];
        self.gpt_anchor = None;
        self.format_help = false;
    }

    fn listed(&self, entry: &Entry) -> bool {
        (entry.kind == Kind::Skill) == self.skills && !entry.installs.is_empty()
    }
}

fn next_tab(current: bool, key: &str) -> Option<bool> {
    match key {
        "left" | "up" | "right" | "down" => Some(!current),
        "home" => Some(false),
        "end" => Some(true),
        _ => None,
    }
}

impl Desk {
    fn extensions_top(&self) {
        self.scrolls[Page::Extensions as usize].set_offset(Point::default());
    }

    fn switch_extensions(&mut self, skills: bool, w: &mut Window, cx: &mut Context<Self>) {
        if self.extensions.composing(cx) {
            return;
        }
        let state = &mut self.extensions;
        state.skills = skills;
        state.detail = None;
        state.installed_page = 0;
        state.input.update(cx, |input, c| {
            input.set_value("", w, c);
            input.set_placeholder(
                if skills {
                    "搜索技能"
                } else {
                    "搜索插件"
                },
                w,
                c,
            );
        });
        w.focus(&state.categories[skills as usize], cx);
        self.extensions_top();
        cx.notify();
    }

    fn extension_tab(&mut self, custom: bool, w: &mut Window, cx: &mut Context<Self>) {
        self.extensions.custom = custom;
        w.focus(&self.extensions.tabs[custom as usize], cx);
        self.extensions_top();
        cx.notify();
    }

    fn show_gpt_extensions(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.extensions.composing(cx) {
            return;
        }
        self.switch_extensions(false, w, cx);
        self.extensions.custom = false;
        self.extensions.filter = None;
        self.extensions.expanded[1] = true;
        let anchor = ScrollAnchor::for_handle(self.scrolls[Page::Extensions as usize].clone());
        anchor.scroll_to(w, cx);
        self.extensions.gpt_anchor = Some(anchor);
    }

    fn extension_detail(&mut self, index: usize, w: &mut Window, cx: &mut Context<Self>) {
        if self.extensions.detail.is_none() {
            self.extensions.list_offset = self.scrolls[Page::Extensions as usize].offset();
        }
        self.extensions.detail = Some(index);
        self.extensions_top();
        w.focus(&self.focus, cx);
        cx.notify();
    }

    pub(super) fn extensions_escape(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.extensions.detail.take().is_none() {
            return false;
        }
        self.scrolls[Page::Extensions as usize].set_offset(self.extensions.list_offset);
        w.focus(&self.focus, cx);
        cx.notify();
        true
    }

    fn pick_extensions(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.extensions.busy || self.extensions.composing(cx) {
            return;
        }
        self.extensions.busy = true;
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("查看扩展清单".into()),
        });
        cx.spawn_in(w, async move |this, cx| {
            let result = match picker.await {
                Ok(Ok(Some(paths))) if !paths.is_empty() => {
                    if this.upgrade().is_none() {
                        return;
                    }
                    Some(
                        cx.background_executor()
                            .spawn(async move { inventory::read_files(&paths) })
                            .await,
                    )
                }
                Ok(Ok(_)) => None,
                _ => Some(Err("无法打开文件选择器，请稍后重试。")),
            };
            let _ = this.update_in(cx, |s, _, c| {
                s.extensions.busy = false;
                match result {
                    Some(Ok(inventory)) => {
                        s.extensions.replace(inventory);
                        s.extensions_top();
                    }
                    Some(Err(reason)) => s.extensions.error = Some(reason),
                    None => {}
                }
                c.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

#[cfg(feature = "ui-tests")]
pub(super) fn verify_extensions(
    desk: &Entity<Desk>,
    w: &mut Window,
    cx: &mut App,
) -> gpui::Result<()> {
    use super::checks::key;
    use crate::probe::draw;
    use std::io::Error;

    draw(w, cx);
    let state = &desk.read(cx).extensions;
    if desk.read(cx).nav.page() != Page::Extensions || !state.inventory.loaded.is_empty() {
        return Err(
            Error::other("extensions must open without loading a customer inventory").into(),
        );
    }
    let browser = state
        .inventory
        .entries
        .iter()
        .position(|entry| entry.id == "browser")
        .ok_or_else(|| Error::other("missing browser recommendation"))?;
    let input = state.input.clone();
    desk.update(cx, |s, c| {
        s.switch_extensions(false, w, c);
        s.extensions.filter = Some(Family::Gpt);
    });
    input.update(cx, |field, c| field.set_value("浏览器 MCP", w, c));
    draw(w, cx);
    desk.update(cx, |s, c| s.extension_detail(browser, w, c));
    draw(w, cx);
    key("escape", w, cx);
    let state = &desk.read(cx).extensions;
    if state.detail.is_some()
        || state.filter != Some(Family::Gpt)
        || &*input.read(cx).value() != "浏览器 MCP"
    {
        return Err(Error::other("extension details lost the search or filter on Escape").into());
    }
    desk.update(cx, |s, c| s.extension_detail(browser, w, c));
    draw(w, cx);
    w.focus(&desk.read(cx).extensions.categories[0].clone(), cx);
    draw(w, cx);
    for (stroke, skills) in [
        ("down", true),
        ("right", false),
        ("left", true),
        ("up", false),
        ("end", true),
        ("home", false),
    ] {
        key(stroke, w, cx);
        let state = &desk.read(cx).extensions;
        if state.skills != skills
            || !state.categories[skills as usize].is_focused(w)
            || state.detail.is_some()
            || !input.read(cx).value().is_empty()
        {
            return Err(Error::other(format!(
                "extension category focus or reset failed on {stroke}"
            ))
            .into());
        }
    }
    desk.update(cx, |s, c| {
        s.extensions.filter = None;
        s.extension_tab(false, w, c);
    });
    draw(w, cx);
    for (stroke, custom) in [("right", true), ("home", false)] {
        key(stroke, w, cx);
        let state = &desk.read(cx).extensions;
        if state.custom != custom || !state.tabs[custom as usize].is_focused(w) {
            return Err(Error::other("extension subtab selection did not follow focus").into());
        }
    }
    w.focus(&desk.read(cx).focus.clone(), cx);
    draw(w, cx);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn category_keys_wrap_and_non_navigation_keys_pass_through() {
        for key in ["left", "right", "up", "down"] {
            assert_eq!(next_tab(false, key), Some(true));
            assert_eq!(next_tab(true, key), Some(false));
        }
        for current in [false, true] {
            assert_eq!(next_tab(current, "home"), Some(false));
            assert_eq!(next_tab(current, "end"), Some(true));
            assert_eq!(next_tab(current, "tab"), None);
        }
    }
}
