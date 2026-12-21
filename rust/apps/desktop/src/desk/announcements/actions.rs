use super::*;

impl Desk {
    fn close_announcements(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.announcements.overlay = None;
        w.focus(&self.focus, cx);
        cx.notify();
    }

    pub(super) fn open_announcement_cursor(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(panel) = self.announcements.overlay.as_ref() else {
            return;
        };
        if let Some(&index) = self.announcements.visible().get(panel.cursor) {
            self.announcement_action(self.announcements.revision, Action::Detail(index), w, cx);
        }
    }

    // Desk::key runs in the capture phase. Defer typing, tab traversal and
    // control activation to the overlay, but never run workspace shortcuts.
    pub(in crate::desk) fn announcement_key(
        &mut self,
        event: &KeyDownEvent,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(panel) = &self.announcements.overlay else {
            return false;
        };
        if panel.search.read(cx).is_composing() {
            return true;
        }
        let key = event.keystroke.key.as_str();
        if event.keystroke.modifiers != Modifiers::default() {
            return true;
        }
        let editing = panel.search.read(cx).focus_handle(cx).is_focused(w);
        let revision = self.announcements.revision;
        match key {
            "escape" if panel.selected.is_some() => {
                self.announcement_action(revision, Action::Back, w, cx);
            }
            "escape" if !panel.search.read(cx).value().is_empty() => {
                panel
                    .search
                    .update(cx, |input, c| input.set_value("", w, c));
            }
            "escape" if editing => w.focus(&panel.trap, cx),
            "escape" => self.close_announcements(w, cx),
            "/" if !editing && panel.selected.is_none() => {
                panel.search.update(cx, |input, c| input.focus(w, c));
            }
            "up" | "down" | "home" | "end" if !editing && panel.selected.is_none() => {
                let last = self.announcements.visible().len().saturating_sub(1);
                if let Some(panel) = &mut self.announcements.overlay {
                    panel.cursor = match key {
                        "up" => panel.cursor.saturating_sub(1),
                        "down" => (panel.cursor + 1).min(last),
                        "home" => 0,
                        _ => last,
                    };
                    panel.list_scroll.scroll_to_item(panel.cursor);
                    w.focus(&panel.trap, cx);
                    cx.notify();
                }
            }
            "enter" if panel.trap.is_focused(w) && panel.selected.is_none() => {
                self.open_announcement_cursor(w, cx);
            }
            _ => return true,
        }
        cx.stop_propagation();
        true
    }

    pub(super) fn announcement_action(
        &mut self,
        revision: u64,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if revision != self.announcements.revision || self.entry != Entry::Workspace {
            return;
        }
        let open = self.announcements.open();
        if self
            .announcements
            .overlay
            .as_ref()
            .is_some_and(|p| p.search.read(cx).is_composing())
        {
            return;
        }
        if action == Action::Close && open {
            self.close_announcements(w, cx);
            return;
        }
        if !open && action != Action::Open && self.nav.page() != Page::Home {
            return;
        }
        if self.account.busy
            || self.command.active.is_some()
            || self.drawer
            || (!open && self.composing(cx))
            || self.account.announcement_session().is_none()
        {
            return;
        }
        if !self.announcement_current() {
            self.sync_announcements(w, cx);
            if !matches!(action, Action::Open | Action::Reload) {
                return;
            }
            if action == Action::Reload {
                self.announcements.overlay = Some(Overlay::new(w, cx));
                if let Some(overlay) = &self.announcements.overlay {
                    w.focus(&overlay.trap, cx);
                }
                self.announcements.acknowledge(Action::Open, now_ms());
                self.persist_announcements(w, cx);
                cx.notify();
                return;
            }
        }
        let now = now_ms();
        match action {
            Action::Open if !open => {
                let panel = Overlay::new(w, cx);
                w.focus(&panel.trap, cx);
                self.announcements.overlay = Some(panel);
                self.announcements.acknowledge(action, now);
            }
            Action::Back if self.announcements.selected().is_some() => {
                let last = self.announcements.visible().len().saturating_sub(1);
                if let Some(panel) = &mut self.announcements.overlay {
                    panel.selected = None;
                    panel.cursor = panel.cursor.min(last);
                    panel.list_scroll.scroll_to_item(panel.cursor);
                    w.focus(&panel.trap, cx);
                }
            }
            Action::Reload if open && self.announcements.selected().is_none() => {
                self.reload_announcements(w, cx);
            }
            Action::Filter(_) | Action::Category(_)
                if open && self.announcements.selected().is_none() =>
            {
                if let Some(panel) = &mut self.announcements.overlay {
                    if let Action::Filter(unread_only) = action {
                        panel.filter.unread_only = unread_only;
                    } else if let Action::Category(category) = action {
                        panel.filter.category = category;
                    }
                    panel.cursor = 0;
                    panel.list_scroll.scroll_to_item(0);
                }
            }
            Action::Detail(index) if self.announcements.selected() != Some(index) => {
                let Some(pos) = self
                    .announcements
                    .visible()
                    .iter()
                    .position(|&i| i == index)
                else {
                    return;
                };
                if !open {
                    self.announcements.overlay = Some(Overlay::new(w, cx));
                    self.announcements.acknowledge(Action::Open, now);
                }
                if let Some(panel) = &mut self.announcements.overlay {
                    panel.selected = Some(index);
                    panel.cursor = pos;
                    panel.detail_scroll.scroll_to_item(0);
                    w.focus(&panel.trap, cx);
                }
                self.mark_announcements(Some(index), w, cx);
            }
            Action::ReadAll if open && self.announcements.selected().is_none() => {
                self.mark_announcements(None, w, cx);
            }
            Action::RetryMark(index) if open && self.announcements.mark_errors.contains(&index) => {
                self.mark_announcements(Some(index), w, cx);
            }
            Action::See | Action::HideBar if !open => {
                self.announcements.acknowledge(action, now);
            }
            Action::Snooze(index) | Action::Dismiss(index)
                if !open || self.announcements.selected() == Some(index) =>
            {
                self.announcements.acknowledge(action, now);
            }
            Action::HomeTier(index, amount)
                if self.nav.page() == Page::Home
                    && self.can_prefill_announcement()
                    && self.announcements.valid_home_tier(index, amount, now) =>
            {
                self.announcements.acknowledge(action, now);
                self.prefill_announcement(amount, w, cx);
            }
            Action::Prefill(index, amount)
                if self.can_prefill_announcement()
                    && self.announcements.valid_tier(index, amount, now) =>
            {
                self.close_announcements(w, cx);
                self.prefill_announcement(amount, w, cx);
            }
            _ => return,
        }
        // These actions can unmount the focused control on the very next
        // frame (e.g. "全部已读" disappears at zero unread). Keep key events
        // inside the reader. A later async completion must not steal focus
        // back if the user has already moved to the search field.
        if matches!(
            action,
            Action::ReadAll
                | Action::RetryMark(_)
                | Action::Reload
                | Action::Snooze(_)
                | Action::Dismiss(_)
        ) && let Some(panel) = &self.announcements.overlay
        {
            w.focus(&panel.trap, cx);
        }
        self.persist_announcements(w, cx);
        cx.notify();
    }
}
