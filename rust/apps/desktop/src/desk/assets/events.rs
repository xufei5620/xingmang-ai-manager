use super::*;
use jobs::Change;

impl Desk {
    pub(super) fn schedule_asset_search(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.assets.debounce = None;
        let field = self.assets.search.clone();
        let value = field.read(cx).value();
        if !self.assets.open
            || self.assets.busy.is_some()
            || self.assets.selected.is_some()
            || value.trim() == self.assets.query.search
        {
            return;
        }
        let delay = if value.trim().is_empty() { 0 } else { 250 };
        self.assets.debounce = Some(cx.spawn_in(w, async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(delay))
                .await;
            let _ = this.update_in(cx, |s, w, c| {
                if s.assets.search == field
                    && s.assets.selected.is_none()
                    && !field.read(c).is_composing()
                    && field.read(c).value() == value
                {
                    s.asset_action(AssetAction::Search, w, c);
                }
            });
        }));
    }

    pub(in crate::desk) fn assets_key(
        &mut self,
        e: &KeyDownEvent,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.assets.open
            || self.assets.composing(cx)
            || e.keystroke.modifiers != Modifiers::default()
        {
            return false;
        }
        let action = match e.keystroke.key.as_str() {
            "escape" if self.assets.editing(w, cx) => {
                w.focus(&self.focus, cx);
                return true;
            }
            "escape" if self.assets.selected.is_some() => AssetAction::ClosePreview,
            "escape" => AssetAction::Back,
            "enter" if self.assets.search.read(cx).focus_handle(cx).is_focused(w) => {
                AssetAction::Search
            }
            "enter" if self.assets.name.read(cx).focus_handle(cx).is_focused(w) => {
                AssetAction::SaveName
            }
            "enter" if self.assets.tags.read(cx).focus_handle(cx).is_focused(w) => {
                AssetAction::SaveTags
            }
            "/" if !self.assets.editing(w, cx) && self.assets.selected.is_none() => {
                w.focus(&self.assets.search.read(cx).focus_handle(cx), cx);
                return true;
            }
            _ => return false,
        };
        self.asset_action(action, w, cx);
        true
    }

    pub(super) fn asset_action(
        &mut self,
        action: AssetAction,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.assets.open || self.nav.page() != Page::Create || self.assets.composing(cx) {
            return;
        }
        if !self.assets.current(&self.asset_scope()) {
            self.sync_assets(w, cx);
            return;
        }
        if matches!(action, AssetAction::Back) {
            self.leave_assets(w, cx);
            return;
        }
        if self.assets.busy.is_some() {
            if matches!(action, AssetAction::ClosePreview) {
                if self.assets.picking {
                    self.assets.cancel_request();
                }
                self.assets.unselect();
                self.scrolls[Page::Create as usize].set_offset(self.assets.list_offset);
                w.focus(&self.focus, cx);
                cx.notify();
            }
            return;
        }
        self.assets.debounce = None;
        self.assets.message = None;
        if let Err(message) = self.handle_asset_action(action, w, cx) {
            self.assets.message = Some(message);
        }
        cx.notify();
    }

    fn handle_asset_action(
        &mut self,
        action: AssetAction,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Outcome<()> {
        use AssetAction::*;
        let state = &mut self.assets;
        let scroll = &self.scrolls[Page::Create as usize];
        let change = match action {
            Select(index) => {
                if state.selected.is_none() {
                    state.list_offset = scroll.offset();
                }
                state.cancel_request();
                state.select(index, None, w, cx)?;
                scroll.set_offset(Point::default());
                w.focus(&self.focus, cx);
                self.read_asset_usage(w, cx);
                return Ok(());
            }
            ClosePreview => {
                state.cancel_request();
                state.unselect();
                scroll.set_offset(state.list_offset);
                w.focus(&self.focus, cx);
                self.schedule_asset_search(w, cx);
                return Ok(());
            }
            Import | Export => return self.pick_asset(matches!(action, Export), w, cx),
            Example if state.offline() => Change::Example,
            Favorite(index) => Change::Favorite(state.get(index)?.clone()),
            Restore(index) => Change::Restore(state.get(index)?.clone()),
            SaveName => Change::Rename(
                state.chosen()?.clone(),
                state.name.read(cx).value().to_string(),
            ),
            SaveTags => Change::Tags(
                state.chosen()?.clone(),
                parse_tags(&state.tags.read(cx).value()),
            ),
            CopyToProject(index) => {
                let id = &state.projects.get(index).ok_or(STALE)?.0;
                Change::Copy(state.chosen()?.clone(), id.clone())
            }
            Example | Back => return Err(STALE),
            Refresh => {
                self.load_assets(None, w, cx);
                return Ok(());
            }
            _ => {
                state.apply_filter(action, w, cx)?;
                state.unselect();
                scroll.set_offset(Point::default());
                if !matches!(action, Search) {
                    w.focus(&self.focus, cx);
                }
                self.load_assets(None, w, cx);
                return Ok(());
            }
        };
        self.change_asset(change, w, cx);
        Ok(())
    }

    fn pick_asset(&mut self, export: bool, w: &mut Window, cx: &mut Context<Self>) -> Outcome<()> {
        self.assets
            .stores
            .as_ref()
            .ok_or(UNAVAILABLE)?
            .permit_dialog()?;
        let item = export.then(|| self.assets.chosen().cloned()).transpose()?;
        let ticket = self.assets.begin(if export {
            "请选择另存位置"
        } else {
            "请选择要导入的图片"
        });
        self.assets.picking = true;
        if let Some(item) = item {
            let extension = match item.mime.as_str() {
                "image/jpeg" => "jpg",
                "image/webp" => "webp",
                _ => "png",
            };
            let name = format!("星芒图片.{extension}");
            let folder = dirs::picture_dir()
                .or_else(dirs::home_dir)
                .unwrap_or_default();
            let picker = cx.prompt_for_new_path(&folder, Some(&name));
            cx.spawn_in(w, async move |this, cx| {
                let result = match picker.await {
                    Ok(Ok(chosen)) => Ok(chosen.map(|path| Change::Export(item, path))),
                    _ => Err("无法打开另存窗口，请重试。"),
                };
                let _ = this.update_in(cx, |s, w, c| s.finish_asset_pick(ticket, result, w, c));
            })
            .detach();
        } else {
            let picker = cx.prompt_for_paths(PathPromptOptions {
                files: true,
                directories: false,
                multiple: false,
                prompt: Some("导入图片".into()),
            });
            cx.spawn_in(w, async move |this, cx| {
                let result = match picker.await {
                    Ok(Ok(Some(mut paths))) if paths.len() == 1 && paths[0].is_absolute() => {
                        Ok(paths.pop().map(Change::Import))
                    }
                    Ok(Ok(None)) => Ok(None),
                    _ => Err("请选择一张本机的 PNG、JPEG 或静态 WebP 图片。"),
                };
                let _ = this.update_in(cx, |s, w, c| s.finish_asset_pick(ticket, result, w, c));
            })
            .detach();
        }
        Ok(())
    }

    fn finish_asset_pick(
        &mut self,
        ticket: Weak<()>,
        result: Outcome<Option<Change>>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Reject a late dialog before the worker reads even one byte.
        if !self.assets.open || !self.owns_asset_request(&ticket) {
            return;
        }
        self.assets.busy = None;
        self.assets.picking = false;
        match result {
            Ok(Some(change)) => self.change_asset(change, w, cx),
            Ok(None) => {}
            Err(message) => self.assets.message = Some(message),
        }
        cx.notify();
    }
}

impl Assets {
    fn apply_filter(
        &mut self,
        action: AssetAction,
        w: &mut Window,
        cx: &mut Context<Desk>,
    ) -> Outcome<()> {
        use AssetAction::*;
        let mut next = self.query.clone();
        next.search = self.search.read(cx).value().trim().to_string();
        next.offset = 0;
        match action {
            Search => {}
            Clear => {
                next = Query {
                    view: next.view,
                    limit: PAGE_SIZE,
                    ..Default::default()
                };
                self.search.update(cx, |f, c| f.set_value("", w, c));
            }
            View(view) => next.view = view,
            Source(source) => next.source = source,
            Sort(sort) => next.sort = sort,
            Tag(index) => {
                let tag = self
                    .page
                    .as_ref()
                    .and_then(|p| p.tags.get(index))
                    .ok_or(STALE)?;
                next.tag = Some(tag.0.clone());
            }
            ClearTag => next.tag = None,
            SamePrompt => next.prompt = Some(self.chosen()?.prompt.clone().ok_or(STALE)?),
            SameRun => next.run_id = Some(self.chosen()?.run_id.clone().ok_or(STALE)?),
            SameNode => next.node_id = Some(self.chosen()?.node_id.clone().ok_or(STALE)?),
            Previous | Next => {
                let page = self.page.as_ref().ok_or(STALE)?;
                if next.search == self.query.search {
                    next.offset = match action {
                        Previous if page.offset > 0 => page.offset.saturating_sub(page.limit),
                        Next if page.has_more => page.offset + page.limit,
                        _ => return Err(STALE),
                    };
                }
            }
            _ => return Err(STALE),
        }
        self.query = next;
        Ok(())
    }
}
