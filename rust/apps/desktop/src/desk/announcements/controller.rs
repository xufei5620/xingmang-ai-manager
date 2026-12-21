use super::*;

pub(super) struct Loaded {
    pub(super) revision: u64,
    pub(super) feed: Result<Feed, Failure>,
    pub(super) saved: Result<Option<Vec<u8>>, &'static str>,
}

impl Panel {
    pub(super) fn begin(&mut self) -> Option<u64> {
        if self.loading || !self.marking.is_empty() || self.selected().is_some() {
            return None;
        }
        self.revision = self.revision.wrapping_add(1);
        self.loading = true;
        self.feed = None;
        self.failed = false;
        self.reminder = None;
        self.mark_errors.clear();
        if let Some(panel) = &mut self.overlay {
            panel.cursor = 0;
            panel.list_scroll.scroll_to_item(0);
        }
        Some(self.revision)
    }

    pub(super) fn accept(
        &mut self,
        result: Loaded,
        session: &Session,
        now: i64,
        foreground: bool,
    ) -> bool {
        if !self.loading || self.revision != result.revision || !self.current(session) {
            return false;
        }
        let owner = session.profile().account;
        self.loading = false;
        let Ok(mut feed) = result.feed else {
            self.failed = true;
            return true;
        };
        if !feed.current(session) {
            self.failed = true;
            return true;
        }
        self.records.init(owner, result.saved);
        let Some(state) = self.records.state(owner) else {
            return false;
        };
        state.apply(&mut feed, now);
        if self.overlay.is_some() {
            state.see(&feed);
        }
        self.feed = Some(feed);
        self.tick(now, foreground);
        true
    }

    // A clock tick only updates reminders and expiry locally. It cannot poll
    // the site, open an overlay, or navigate to the wallet.
    fn tick(&mut self, now: i64, foreground: bool) {
        let Some(owner) = self.owner() else { return };
        let Some((feed, state)) = self.feed.as_ref().zip(self.records.state(owner)) else {
            return;
        };
        if let Some(index) = self.reminder
            && feed.entries.get(index).is_none_or(|entry| {
                entry.read || entry.promo.is_some_and(|promo| !promo.active(now))
            })
        {
            self.reminder = None;
        }
        if let Some(reminder) = state.remind(feed, now, foreground)
            && reminder.notify
            && self.overlay.is_none()
        {
            self.reminder = feed.entries.iter().position(|e| e.id == reminder.id);
        }
    }

    pub(super) fn acknowledge(&mut self, action: Action, now: i64) -> bool {
        let Some(owner) = self.owner() else {
            return false;
        };
        let Some((feed, state)) = self.feed.as_ref().zip(self.records.state(owner)) else {
            return false;
        };
        match action {
            Action::Open | Action::See => {
                state.see(feed);
                self.reminder = None;
            }
            Action::Snooze(index) | Action::Dismiss(index) => {
                let Some(entry) = feed
                    .entries
                    .get(index)
                    .filter(|entry| entry.promo.is_some_and(|promo| promo.active(now)))
                else {
                    return false;
                };
                if matches!(action, Action::Snooze(_)) {
                    state.snooze(entry, now);
                } else {
                    state.acknowledge(entry);
                }
                if self.reminder == Some(index) {
                    self.reminder = None;
                }
            }
            Action::HideBar => {
                for entry in state.active_promos(feed, now) {
                    state.see_entry(entry);
                }
                state.hide_bar(now);
                self.reminder = None;
            }
            Action::HomeTier(index, _) => {
                let Some(entry) = feed.entries.get(index) else {
                    return false;
                };
                state.see_entry(entry);
                if self.reminder == Some(index) {
                    self.reminder = None;
                }
            }
            _ => return false,
        }
        true
    }

    pub(super) fn start_mark(&mut self, only: Option<usize>) -> Vec<(usize, Article)> {
        let Some(feed) = self.feed.as_ref() else {
            return Vec::new();
        };
        let mut pending = Vec::new();
        for (index, entry) in feed.entries.iter().enumerate() {
            if only.is_some_and(|i| i != index) || entry.read || self.marking.contains(&index) {
                continue;
            }
            self.marking.push(index);
            self.mark_errors.retain(|&i| i != index);
            pending.push((index, entry.clone()));
        }
        pending
    }

    pub(super) fn finish_mark(
        &mut self,
        revision: u64,
        results: Vec<(usize, bool)>,
        session: &Session,
    ) {
        if self.revision != revision || !self.current(session) {
            return;
        }
        let Some((feed, state)) = self
            .feed
            .as_mut()
            .zip(self.records.state(session.profile().account))
        else {
            return;
        };
        for (index, ok) in results {
            let Some(pos) = self.marking.iter().position(|&i| i == index) else {
                continue;
            };
            self.marking.swap_remove(pos);
            let Some(entry) = feed.entries.get_mut(index) else {
                continue;
            };
            if ok && entry.current(session) {
                state.read(entry);
            } else {
                self.mark_errors.push(index);
            }
        }
    }
}

impl Desk {
    pub(in crate::desk) fn sync_announcements(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let session = self.account.announcement_session();
        if session.is_some_and(|session| self.announcements.current(session)) {
            return;
        }
        if self.announcements.open() {
            w.focus(&self.focus, cx);
        }
        self.announcements.reset();
        // A sample has no disk slot. Keep only its scoped read markers so
        // switching back to that sample doesn't replay every announcement.
        if self.account.connected() && self.announcement_root().is_some() {
            self.announcements.records.retire();
        }
        let Some(session) = session else { return };
        self.announcements.source = session.announcements().ok();
        self.reload_announcements(w, cx);
        if self.announcements.source.is_none() {
            return;
        }
        self.announcements.timer = Some(cx.spawn_in(w, async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_secs(60))
                    .await;
                let next = this.update_in(cx, |desk, w, c| {
                    if desk.account.busy {
                        return true;
                    }
                    if !desk.announcement_current() {
                        desk.sync_announcements(w, c);
                        c.notify();
                        return false;
                    }
                    if desk.announcements.feed.is_some() {
                        desk.announcements.tick(now_ms(), w.is_window_active());
                        desk.persist_announcements(w, c);
                        c.notify();
                    }
                    true
                });
                if !matches!(next, Ok(true)) {
                    break;
                }
            }
        }));
    }

    pub(super) fn announcement_current(&self) -> bool {
        self.account
            .announcement_session()
            .is_some_and(|s| self.announcements.current(s))
    }

    pub(super) fn reload_announcements(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(service) = self.announcements.source.clone() else {
            self.announcements.failed = true;
            return;
        };
        let Some(revision) = self.announcements.begin() else {
            return;
        };
        let owner = service.account();
        let online = self.account.connected();
        let root = online.then(|| self.announcement_root()).flatten();
        let perform = move || Loaded {
            revision,
            saved: if online && root.is_none() {
                Err("无法访问本地公告记录。")
            } else {
                records::load(root.as_deref(), owner)
            },
            feed: service.load(),
        };
        if !online {
            self.receive_announcements(perform(), w, cx);
            return;
        }
        cx.notify();
        cx.spawn_in(w, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { perform() })
                .await;
            let _ = this.update_in(cx, |s, w, c| s.receive_announcements(result, w, c));
        })
        .detach();
    }

    pub(super) fn receive_announcements(
        &mut self,
        loaded: Loaded,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.account.announcement_session().is_none()
            && self.announcements.revision == loaded.revision
        {
            self.announcements.reset();
            return;
        }
        if let Some(session) = self.account.announcement_session()
            && self
                .announcements
                .accept(loaded, session, now_ms(), w.is_window_active())
        {
            self.persist_announcements(w, cx);
            cx.notify();
        }
    }

    pub(super) fn mark_announcements(
        &mut self,
        index: Option<usize>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(source) = self.announcements.source.clone() else {
            return;
        };
        let revision = self.announcements.revision;
        let entries = self.announcements.start_mark(index);
        if entries.is_empty() {
            return;
        }
        let perform = move || {
            entries
                .into_iter()
                .map(|(i, entry)| (i, source.mark_read(&entry).is_ok()))
                .collect::<Vec<_>>()
        };
        let finish = move |desk: &mut Desk, results, w: &mut Window, c: &mut Context<Desk>| {
            if let Some(session) = desk.account.announcement_session() {
                desk.announcements.finish_mark(revision, results, session);
                desk.persist_announcements(w, c);
                c.notify();
            } else if desk.announcements.revision == revision {
                desk.announcements.reset();
            }
        };
        if !self.account.connected() {
            finish(self, perform(), w, cx);
            return;
        }
        cx.spawn_in(w, async move |this, cx| {
            let results = cx
                .background_executor()
                .spawn(async move { perform() })
                .await;
            let _ = this.update_in(cx, |desk, w, c| finish(desk, results, w, c));
        })
        .detach();
    }
}
