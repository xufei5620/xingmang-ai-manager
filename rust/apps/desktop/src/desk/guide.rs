//! Tutorial reader for the native workbench. Navigation reuses the workbench
//! handlers. Opening or searching a tutorial does not run any of its actions.
use super::*;
use model::{Category, Destination, Directory, Movement, Position, Progress};
use settings::Colors;
use std::{cell::Cell, collections::BTreeSet, rc::Rc};

mod catalog;
mod model;
#[cfg(feature = "ui-tests")]
mod probe;
#[cfg(test)]
mod tests;
mod view;
#[cfg(feature = "ui-tests")]
pub(super) use probe::verify_guide;

pub(super) struct Guide {
    input: Entity<InputState>,
    _changed: Subscription,
    directory: Directory,
    progress: Progress,
    article: Option<Article>,
    practice: bool,
    cards: Vec<FocusHandle>,
    back: FocusHandle,
    start: FocusHandle,
    list_offset: Point<Pixels>,
    return_to: Option<(usize, ScrollAnchor)>,
}

struct Article {
    index: usize,
    current: usize,
    expanded: BTreeSet<(usize, usize)>,
    copied: Option<usize>,
    tracking: Rc<Tracking>,
}

#[derive(Default)]
struct Tracking {
    requested: Cell<Option<usize>>,
    last: Cell<Option<Position>>,
}

impl Guide {
    pub(super) fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let input = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("搜索教程，比如「切换账号」")
                .validate(|value, _| value.chars().count() <= 200)
        });
        let changed = cx.subscribe_in(&input, w, |s, _, event, _, c| {
            if matches!(event, InputEvent::Change) && s.nav.page() == Page::Guide {
                s.refresh_guide_filter(s.guide.directory.category, c);
            }
        });
        let directory = Directory::new(catalog::catalog(
            cfg!(target_os = "linux"),
            cfg!(feature = "legacy-account"),
        ));
        Self {
            input,
            _changed: changed,
            cards: directory.topics.iter().map(|_| cx.focus_handle()).collect(),
            back: cx.focus_handle(),
            start: cx.focus_handle(),
            directory,
            progress: Progress::default(),
            article: None,
            practice: false,
            list_offset: Point::default(),
            return_to: None,
        }
    }

    pub(super) fn composing(&self, cx: &App) -> bool {
        self.input.read(cx).is_composing()
    }

    pub(super) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.input.read(cx).focus_handle(cx).is_focused(w)
    }

    pub(super) fn restore(&mut self, bytes: &[u8]) -> bool {
        self.progress.restore(bytes, &self.directory.topics)
    }

    pub(super) fn encode(&self) -> Vec<u8> {
        self.progress.encode()
    }
}

impl Desk {
    fn in_guide(&self, cx: &App) -> bool {
        self.entry == Entry::Workspace
            && self.nav.page() == Page::Guide
            && self.command.active.is_none()
            && !self.drawer
            && !self.composing(cx)
    }

    pub(super) fn focus_guide_search(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.in_guide(cx) {
            return;
        }
        self.guide.article = None;
        self.guide.practice = false;
        self.guide.return_to = None;
        self.scrolls[Page::Guide as usize].set_offset(Point::default());
        self.guide.input.update(cx, |field, c| field.focus(w, c));
        cx.notify();
    }

    fn guide_filter(&mut self, category: Category, w: &mut Window, cx: &mut Context<Self>) {
        if !self.in_guide(cx) {
            return;
        }
        self.refresh_guide_filter(category, cx);
        w.focus(&self.guide.input.read(cx).focus_handle(cx), cx);
    }

    fn set_guide_query(&mut self, query: &'static str, w: &mut Window, cx: &mut Context<Self>) {
        self.guide
            .input
            .update(cx, |field, c| field.set_value(query, w, c));
        // InputState::set_value suppresses InputEvent::Change. Refresh just as
        // a typed edit would, including when the empty-state button clears it.
        self.refresh_guide_filter(self.guide.directory.category, cx);
    }

    fn refresh_guide_filter(&mut self, category: Category, cx: &mut Context<Self>) {
        self.guide
            .directory
            .filter(category, &self.guide.input.read(cx).value());
        self.guide.return_to = None;
        self.scrolls[Page::Guide as usize].set_offset(Point::default());
        cx.notify();
    }

    fn guide_practice(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.in_guide(cx) {
            return;
        }
        let scroll = &self.scrolls[Page::Guide as usize];
        self.guide.list_offset = scroll.offset();
        self.guide.practice = true;
        self.guide.return_to = None;
        scroll.set_offset(Point::default());
        w.focus(&self.guide.back, cx);
        cx.notify();
    }

    fn guide_open(&mut self, index: usize, resume: bool, w: &mut Window, cx: &mut Context<Self>) {
        if !self.in_guide(cx) || !self.guide.directory.visible.contains(&index) {
            return;
        }
        let scroll = &self.scrolls[Page::Guide as usize];
        let guide = &mut self.guide;
        let topic = &guide.directory.topics[index];
        let words = &guide.directory.words;
        let mut expanded = BTreeSet::new();
        for (i, step) in topic.steps.iter().enumerate() {
            for (note, &(title, text)) in step.extra.iter().enumerate() {
                if model::contains_word(title, words) || model::contains_word(text, words) {
                    expanded.insert((i, note));
                }
            }
        }
        let first_hit = topic.first_hit(words);
        let current = if words.is_empty() && resume {
            guide.progress.card(topic).resume
        } else {
            first_hit.unwrap_or_default()
        };
        if guide.article.is_none() {
            guide.list_offset = scroll.offset();
            guide.return_to = None;
        } else {
            guide.return_to = Some((index, ScrollAnchor::for_handle(scroll.clone())));
        }
        scroll.set_offset(Point::default());
        let tracking = Rc::new(Tracking::default());
        tracking
            .requested
            .set((current > 0 || first_hit.is_some()).then_some(current));
        guide.article = Some(Article {
            index,
            current,
            expanded,
            tracking,
            copied: None,
        });
        w.focus(&guide.back, cx);
        cx.notify();
    }

    pub(super) fn guide_back(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.in_guide(cx) {
            return false;
        }
        let guide = &mut self.guide;
        let focus = if let Some(article) = guide.article.take() {
            &guide.cards[article.index]
        } else if std::mem::take(&mut guide.practice) {
            &guide.start
        } else {
            return false;
        };
        self.scrolls[Page::Guide as usize].set_offset(guide.list_offset);
        if let Some((_, anchor)) = &guide.return_to {
            anchor.scroll_to(w, cx);
        }
        w.focus(focus, cx);
        cx.notify();
        true
    }

    fn guide_advance(&mut self, index: usize, done: usize, w: &mut Window, cx: &mut Context<Self>) {
        if self
            .guide
            .progress
            .advance(&self.guide.directory.topics[index], done)
        {
            self.save_guide_progress(w, cx);
            cx.notify();
        }
    }

    fn guide_jump(&mut self, step: usize, w: &mut Window, cx: &mut Context<Self>) {
        if !self.in_guide(cx) {
            return;
        }
        let Some(article) = &mut self.guide.article else {
            return;
        };
        if step >= self.guide.directory.topics[article.index].steps.len() {
            return;
        }
        article.current = step;
        article.tracking.requested.set(Some(step));
        let index = article.index;
        self.guide_advance(index, step, w, cx);
        cx.notify();
    }

    fn guide_toggle(&mut self, step: usize, note: usize, cx: &mut Context<Self>) {
        if let Some(article) = &mut self.guide.article {
            if !article.expanded.remove(&(step, note)) {
                article.expanded.insert((step, note));
            }
            article.tracking.last.set(None);
            cx.notify();
        }
    }

    fn guide_copy(&mut self, step: usize, cx: &mut Context<Self>) {
        if !self.in_guide(cx) || cfg!(any(test, feature = "ui-tests")) {
            return;
        }
        let Some(article) = &mut self.guide.article else {
            return;
        };
        let Some(text) = self.guide.directory.topics[article.index]
            .steps
            .get(step)
            .and_then(|s| s.example)
        else {
            return;
        };
        cx.write_to_clipboard(ClipboardItem::new_string(text.to_owned()));
        article.copied = Some(step);
        cx.notify();
    }

    fn guide_action(&mut self, entry: Destination, w: &mut Window, cx: &mut Context<Self>) {
        if !self.in_guide(cx) {
            return;
        }
        use Destination::*;
        match entry {
            Backups => self.guide_settings("backups", w, cx),
            Version => self.guide_settings("version", w, cx),
            Privacy => self.guide_settings("privacy", w, cx),
            Canvas => self.run(Target::Canvas, w, cx),
            Chat => {
                self.visit(Page::Create, w, cx);
                if self.nav.page() == Page::Create {
                    self.open_chat(w, cx);
                }
            }
            Keys | Usage => {
                self.visit(Page::Account, w, cx);
                if self.nav.page() != Page::Account || self.account.busy {
                    return;
                }
                if self.account.profile().is_none() {
                    self.notice = Some(if entry == Keys {
                        "请先登录后查看密钥管理。"
                    } else {
                        "请先登录后查看余额与用量。"
                    });
                    return;
                }
                if self.account.page != account::Screen::Profile {
                    return;
                }
                if entry == Keys {
                    // The account panel owns the session. Only request its ordinary
                    // list view when the same access used by Session::keys is live.
                    if self.account.installation().is_some() {
                        self.account_do(account::Do::Keys(account::KeysAction::Open), w, cx);
                    }
                } else {
                    self.account_do(account::Do::Billing(account::BillingAction::Open), w, cx);
                }
            }
            Home => self.visit(Page::Home, w, cx),
            Account => self.visit(Page::Account, w, cx),
            Inspect => self.visit(Page::Inspect, w, cx),
            Records => self.visit(Page::History, w, cx),
            Extensions => self.visit(Page::Extensions, w, cx),
            Create => self.visit(Page::Create, w, cx),
            Remote => self.visit(Page::Remote, w, cx),
            Support => self.visit(Page::Help, w, cx),
        }
    }
}
