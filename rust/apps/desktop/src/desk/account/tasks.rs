//! The generation task list is read-only. Each read belongs to one login and
//! one visit to the panel. Only a validated reply advances the status history.
use super::*;
use xingmang_account_core::AccountId;
use xingmang_account_service::generation_tasks::{
    Filters, Notifications, Page as TaskPage, ReadHandle, Task as GenerationTask,
};

mod controller;
mod editor;
#[cfg(feature = "ui-tests")]
pub(super) mod probe;
#[cfg(test)]
mod tests;
mod view;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) enum Action {
    Open,
    Refresh,
    Retry,
    Filters,
    Apply,
    Reset,
    Status(usize),
    QuickStatus(usize),
    Size(u64),
    Page(u64),
    Detail(u64),
    CopyResult(u64),
    CopyId(u64),
    Close,
}

#[derive(Clone)]
struct Query {
    filters: Filters,
    page: u64,
    size: u64,
}

impl Query {
    fn accepts(&self, data: &TaskPage, owner: AccountId) -> bool {
        owner == data.owner
            && self.page == data.page
            && self.size == data.page_size
            && self
                .filters
                .applied(&data.clock)
                .is_ok_and(|f| f == data.filters)
    }
}

struct Pending {
    ticket: Arc<()>,
    _handle: ReadHandle,
    query: Query,
}

#[derive(Default)]
pub(super) struct State {
    active: bool,
    data: Option<Box<TaskPage>>,
    pending: Option<Pending>,
    failed: Option<(Query, Failure)>,
    editor: Option<editor::Editor>,
    detail: Option<u64>,
    notifications: Notifications,
}

impl State {
    pub(super) fn active(&self) -> bool {
        self.active
    }

    pub(super) fn nested(&self) -> bool {
        self.detail.is_some() || self.editor.is_some()
    }

    pub(super) fn dismiss(&mut self) -> bool {
        if !self.nested() {
            return false;
        }
        self.editor = None;
        self.detail = None;
        self.pending = None;
        self.failed = None;
        true
    }

    pub(super) fn exit(&mut self) {
        self.active = false;
        self.dismiss();
        self.pending = None;
        self.failed = None;
    }

    pub(super) fn composing(&self, cx: &App) -> bool {
        self.editor.as_ref().is_some_and(|form| form.composing(cx))
    }

    pub(super) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.editor.as_ref().is_some_and(|form| form.editing(w, cx))
    }

    fn loaded(&self, owner: AccountId) -> Option<&TaskPage> {
        self.data.as_deref().filter(|p| p.owner == owner)
    }

    fn selected(&self, owner: AccountId) -> Option<&GenerationTask> {
        let id = self.detail?;
        self.loaded(owner)?.tasks.iter().find(|t| t.id == id)
    }

    fn copy_value(&self, owner: AccountId, action: Action) -> Option<&str> {
        let task = self.selected(owner)?;
        let value = match action {
            Action::CopyResult(id) if id == task.id => &task.result_url,
            Action::CopyId(id) if id == task.id => &task.task_id,
            _ => return None,
        };
        (!value.is_empty()).then_some(value)
    }

    fn query(&self, owner: AccountId) -> Query {
        match self.loaded(owner) {
            Some(page) => Query {
                filters: page.filters.clone(),
                page: page.page,
                size: page.page_size,
            },
            None => Query {
                filters: Filters::default(),
                page: 1,
                size: 20,
            },
        }
    }

    fn page_action(&self, owner: AccountId, action: Action) -> Option<Query> {
        let page = self.loaded(owner)?;
        let mut query = self.query(owner);
        match action {
            Action::Page(n)
                if (1..=1_000_000).contains(&n)
                    && n.abs_diff(page.page) == 1
                    && (n < page.page || n <= page.total.div_ceil(page.page_size)) =>
            {
                query.page = n;
            }
            Action::Size(n) if matches!(n, 10 | 20 | 50 | 100) && n != page.page_size => {
                query.page = 1;
                query.size = n;
            }
            _ => return None,
        }
        Some(query)
    }

    fn accept(
        &mut self,
        query: Query,
        owner: AccountId,
        reply: Result<TaskPage, Failure>,
    ) -> Option<&'static str> {
        let error = match reply {
            Ok(page) if query.accepts(&page, owner) => {
                let completed = self.notifications.observe(&page);
                self.failed = None;
                self.editor = None;
                self.detail = None;
                self.data = Some(Box::new(page));
                return match completed.len() {
                    0 => None,
                    1 => Some("一项生成任务已完成，可在任务详情中查看结果。"),
                    _ => Some("多项生成任务已完成，可在任务详情中查看结果。"),
                };
            }
            Ok(_) => Failure::Stale,
            Err(error) => error,
        };
        self.failed = Some((query, error));
        Some(error.message())
    }
}
