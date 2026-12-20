//! Native settings for the isolated CLI stores. The settings view owns no
//! profile bytes. Authorization and the queue are shared with tool operations.
use super::*;
use std::sync::{
    Weak,
    atomic::{AtomicBool, Ordering},
};
use xingmang_account_service::installation::Installation;
use xingmang_storage::profile_tx::backups::{
    BackupAction, BackupFile, BackupId, BackupPreview, BackupReason, BackupRestore, BackupSummary,
};

#[cfg(feature = "ui-tests")]
mod proof;
#[cfg(feature = "ui-tests")]
pub(super) use proof::exercise;
mod view;
mod work;

type Result<T> = std::result::Result<T, &'static str>;
pub(super) const BUSY: &str = "正在处理其他工具操作，请稍后再试。";
const STALE: &str = "登录或预览配置已变化，请重新读取备份。";
const PAGE_SIZE: usize = 5;

#[derive(Default)]
pub(super) struct Panel {
    selected: Option<Tool>,
    owner: Option<Owner>,
    rows: Option<Vec<BackupSummary>>,
    page: usize,
    review: Option<Review>,
    flight: Option<(Operation, Arc<AtomicBool>)>,
    notice: Option<(&'static str, bool)>,
}

struct Owner {
    stamp: Weak<()>,
    generation: u64,
}

impl Owner {
    fn current(&self, stamp: &Weak<()>, generation: u64) -> bool {
        self.generation == generation && self.stamp.ptr_eq(stamp) && self.stamp.strong_count() > 0
    }
}

enum Review {
    Create,
    Inspect(BackupPreview),
    Restore(Box<BackupRestore>),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Operation {
    List,
    Create,
    Preview,
    Restore,
}

enum Request {
    List,
    Create,
    Preview(BackupId),
    Restore(Box<BackupRestore>),
}

pub(super) struct Job {
    pub(super) tool: Tool,
    permit: Installation,
    owner: Owner,
    request: Request,
}

enum Outcome {
    Listed(Vec<BackupSummary>),
    Review(Review),
    Created(Option<Vec<BackupSummary>>),
    Restored(Option<Vec<BackupSummary>>),
}

pub(super) struct Response {
    tool: Tool,
    generation: u64,
    outcome: Outcome,
}

impl Response {
    pub(super) fn restored(&self) -> Option<Tool> {
        matches!(self.outcome, Outcome::Restored(_)).then_some(self.tool)
    }
}

impl Panel {
    pub(super) fn leave(&mut self) {
        if let Some((_, stop)) = &self.flight {
            stop.store(true, Ordering::Release);
        }
        *self = Self::default();
    }

    pub(super) fn dismiss(&mut self) -> bool {
        if let Some((_, stop)) = &self.flight {
            stop.store(true, Ordering::Release);
            return true;
        }
        self.review.take().is_some() || self.notice.take().is_some()
    }

    fn tool(&self) -> Tool {
        self.selected.unwrap_or(Tool::Claude)
    }

    fn receive(&mut self, outcome: Outcome) {
        let (rows, success, refresh_error) = match outcome {
            Outcome::Listed(rows) => {
                self.rows = Some(rows);
                self.page = 0;
                self.notice = None;
                return;
            }
            Outcome::Review(review) => {
                self.review = Some(review);
                return;
            }
            Outcome::Created(rows) => (
                rows,
                "已创建手动备份，回读校验通过。",
                "已创建手动备份，但列表刷新失败。请重新读取。",
            ),
            Outcome::Restored(rows) => (
                rows,
                "已恢复并核对预览配置。可选择「上一版」撤销。使用前请重新确认密钥来源。",
                "已恢复并核对预览配置，但列表刷新失败。请重新读取。",
            ),
        };
        self.notice = Some(if rows.is_some() {
            (success, false)
        } else {
            (refresh_error, true)
        });
        self.rows = rows;
        self.page = 0;
    }
}

#[derive(Clone, Copy)]
enum Action {
    Select(Tool),
    Refresh,
    Create,
    Preview(BackupId),
    Confirm,
    Dismiss,
    Page(usize),
}

impl Desk {
    fn backup_action(&mut self, action: Action, w: &mut Window, cx: &mut Context<Self>) {
        if self.nav.page() != Page::Settings || self.settings.composing(cx) {
            return;
        }
        if matches!(action, Action::Dismiss) {
            self.backups.dismiss();
            w.focus(&self.focus, cx);
            cx.notify();
            return;
        }
        if self.manager.busy() || self.manager.confirming() || self.backups.flight.is_some() {
            return;
        }
        if let Err(error) = self.request_backup(action, w, cx) {
            self.backups.notice = Some((error, true));
        }
        cx.notify();
    }

    fn request_backup(
        &mut self,
        action: Action,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<()> {
        let Some((permit, generation, _)) = self.account.installation() else {
            self.backups.leave();
            return Err(STALE);
        };
        let stamp = self.account.profile_stamp();
        if self
            .backups
            .owner
            .as_ref()
            .is_some_and(|owner| !owner.current(&stamp, generation))
        {
            self.backups.leave();
            if !matches!(action, Action::Refresh | Action::Select(_)) {
                return Err(STALE);
            }
        }
        let panel = &mut self.backups;
        if let Action::Select(tool) = action {
            if !self.tools.contains(&tool) || !xingmang_cli_config::TOOLS.contains(&tool) {
                return Err(STALE);
            }
            panel.leave();
            panel.selected = Some(tool);
        }
        let tool = panel.tool();
        if !self.tools.contains(&tool) || !xingmang_cli_config::TOOLS.contains(&tool) {
            return Err(STALE);
        }
        panel.owner = Some(Owner {
            stamp: stamp.clone(),
            generation,
        });
        panel.notice = None;
        let (operation, request) = match action {
            Action::Select(_) | Action::Refresh => {
                panel.review = None;
                (Operation::List, Request::List)
            }
            Action::Create if panel.review.is_none() => {
                panel.review = Some(Review::Create);
                w.focus(&self.focus, cx);
                return Ok(());
            }
            Action::Page(page) if panel.review.is_none() => {
                if panel
                    .rows
                    .as_ref()
                    .is_some_and(|rows| page < rows.len().div_ceil(PAGE_SIZE))
                {
                    panel.page = page;
                }
                return Ok(());
            }
            Action::Preview(id)
                if panel.review.is_none()
                    && panel.rows.as_ref().is_some_and(|rows| {
                        rows.iter()
                            .skip(panel.page * PAGE_SIZE)
                            .take(PAGE_SIZE)
                            .any(|row| row.valid && row.id == id)
                    }) =>
            {
                (Operation::Preview, Request::Preview(id))
            }
            Action::Confirm => match panel.review.take() {
                Some(Review::Create) => (Operation::Create, Request::Create),
                Some(Review::Restore(plan)) => (Operation::Restore, Request::Restore(plan)),
                _ => return Err(STALE),
            },
            _ => return Err(STALE),
        };
        let job = Job {
            tool,
            permit,
            owner: Owner { stamp, generation },
            request,
        };
        let cancel = self.queue_backup(job, w, cx)?;
        self.backups.flight = Some((operation, cancel));
        Ok(())
    }

    pub(super) fn finish_backup(
        &mut self,
        stamp: &Weak<()>,
        cancel: &Arc<AtomicBool>,
        result: Result<Response>,
        cx: &mut Context<Self>,
    ) -> Option<Tool> {
        let panel = &mut self.backups;
        if !panel
            .flight
            .as_ref()
            .is_some_and(|(_, active)| Arc::ptr_eq(active, cancel))
        {
            cx.notify();
            return None;
        }
        let current = self
            .account
            .installation()
            .is_some_and(|(_, generation, _)| {
                panel
                    .owner
                    .as_ref()
                    .is_some_and(|owner| owner.current(stamp, generation))
                    && stamp.ptr_eq(&self.account.profile_stamp())
                    && result.as_ref().ok().is_none_or(|response| {
                        response.generation == generation && response.tool == panel.tool()
                    })
            });
        panel.flight = None;
        let mut restored = None;
        if self.nav.page() != Page::Settings || !current {
            panel.leave();
        } else {
            match result {
                Ok(response) => {
                    // Do not turn an already verified write into a cancellation
                    // just because the list refresh was cancelled afterwards.
                    restored = response.restored();
                    if cancel.load(Ordering::Acquire)
                        && matches!(response.outcome, Outcome::Listed(_) | Outcome::Review(_))
                    {
                        panel.notice = Some(("已取消本次读取。", false));
                    } else {
                        panel.receive(response.outcome);
                    }
                }
                Err(error) => {
                    panel.rows = None;
                    panel.notice = Some((error, true));
                }
            }
        }
        cx.notify();
        restored
    }
}
