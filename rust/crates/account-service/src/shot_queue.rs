//! One project's local video queue. Only a successful acknowledgement of a
//! matching project save can create Work::Send. Resuming an existing receipt
//! never implies permission to pay for another clip.
use crate::video::{Asset, Problem, Stage};
use std::{
    collections::{HashSet, VecDeque},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use xingmang_account_core::{AccountId, video::Request};
use xingmang_storage::story::{Clip, Project, Shot, ShotStatus, valid_id};

mod plan;
mod runner;
#[cfg(test)]
mod tests;

pub use plan::{Plan, Selection};
pub use runner::run;

pub const MAX_PARALLEL: usize = 3;
pub const SAVE_FAILED: &str = "分镜未能保存，本次片段请求未提交。请先重试保存，再确认生成。";
pub const SAVED_ONLY: &str = "分镜已保存。本次只保存草稿，未发起新请求。";

#[derive(Clone, PartialEq, Eq)]
struct Owner {
    account: AccountId,
    project_id: String,
}

impl Owner {
    fn valid(&self) -> bool {
        self.account.realm().supports_video() && !self.project_id.trim().is_empty()
    }
}

struct Attempt {
    owner: Owner,
    shot_id: String,
    request_id: String,
    stop: AtomicBool,
}

/// Opaque identity, distinct even when the same request is resumed or the
/// same project is reopened. Never accept a callback by shot ID alone.
#[derive(Clone)]
pub struct Ticket(Arc<Attempt>);

impl Ticket {
    pub fn account(&self) -> AccountId {
        self.0.owner.account
    }

    pub fn project_id(&self) -> &str {
        &self.0.owner.project_id
    }

    pub fn shot_id(&self) -> &str {
        &self.0.shot_id
    }

    pub fn request_id(&self) -> &str {
        &self.0.request_id
    }

    pub fn stop(&self) -> &AtomicBool {
        &self.0.stop
    }

    fn shot<'a>(&self, project: &'a mut Project) -> Option<&'a mut Shot> {
        project.shots.iter_mut().find(|shot| {
            shot.id == self.shot_id()
                && shot.status == ShotStatus::Generating
                && shot.request_id.as_deref() == Some(self.request_id())
        })
    }
}

pub enum Work {
    Save(Ticket),
    Send(Ticket, Box<Request>),
    Resume(Ticket),
}

impl Work {
    pub fn ticket(&self) -> &Ticket {
        match self {
            Self::Save(t) | Self::Send(t, _) | Self::Resume(t) => t,
        }
    }
}

enum Step {
    Save(Box<Request>),
    Sending,
    // Only an explicit confirmation can supply a fallback. Stop removes it.
    Resume(Option<Box<Request>>),
}

struct Waiting {
    id: String,
    previous: Option<String>,
    step: Step,
}

struct Running {
    ticket: Ticket,
    step: Step,
}

pub struct Queue {
    owner: Owner,
    revision: u64,
    waiting: VecDeque<Waiting>,
    running: Vec<Running>,
    issued: HashSet<String>,
    save_failed: bool,
}

impl Queue {
    pub fn new(account: AccountId, project_id: &str) -> Self {
        Self {
            owner: Owner {
                account,
                project_id: project_id.to_owned(),
            },
            revision: 0,
            waiting: VecDeque::new(),
            running: Vec::new(),
            issued: HashSet::new(),
            save_failed: false,
        }
    }

    pub fn busy(&self) -> bool {
        !self.waiting.is_empty() || !self.running.is_empty()
    }

    pub fn can_stop(&self) -> bool {
        self.waiting
            .iter()
            .any(|w| !matches!(w.step, Step::Resume(None)))
            || self.running.iter().any(|r| {
                !matches!(r.step, Step::Resume(None)) && !r.ticket.stop().load(Ordering::Acquire)
            })
    }

    pub fn checking(&self) -> usize {
        self.running
            .iter()
            .filter(|r| matches!(r.step, Step::Resume(_)))
            .count()
            + self
                .waiting
                .iter()
                .filter(|w| matches!(w.step, Step::Resume(None)))
                .count()
    }

    pub fn save_failed(&self) -> bool {
        self.save_failed
    }

    /// Called after saving the corrected draft. No stopped work is retained.
    pub fn retry_saved(&mut self, success: bool) {
        if success {
            self.save_failed = false;
        }
    }

    pub fn confirm(&mut self, project: &mut Project, plan: Plan) -> Result<(), String> {
        if self.save_failed {
            return Err(SAVE_FAILED.into());
        }
        if self.owner != plan.owner || self.revision != plan.revision || !plan.matches(project) {
            return Err("工程或生成设置已变更，请重新确认。".into());
        }
        if plan.requires_ack() && !plan.acknowledged {
            return Err("请先确认已了解可能产生重复扣费。".into());
        }
        self.revision += 1;
        self.issued
            .extend(project.shots.iter().filter_map(|s| s.request_id.clone()));
        for mut entry in plan.entries {
            let shot = project
                .shots
                .iter_mut()
                .find(|s| s.id == entry.id)
                .expect("all entries verified before the first mutation");
            shot.status = ShotStatus::Queued;
            let step = match &entry.previous {
                Some(previous) if entry.unconfirmed => {
                    entry.request.request_id.clone_from(previous);
                    shot.unconfirmed = true;
                    Step::Save(entry.request)
                }
                Some(_) => Step::Resume(Some(entry.request)),
                None => Step::Save(entry.request),
            };
            self.waiting.push_back(Waiting {
                id: entry.id,
                previous: entry.previous,
                step,
            });
        }
        Ok(())
    }

    /// Call once per loaded project. A restart has no authorization to post,
    /// including when the process died between recording an ID and sending it.
    pub fn recover(&mut self, project: &mut Project) {
        if self.busy() || !self.owner.valid() {
            return;
        }
        self.revision += 1;
        let mut ids = HashSet::new();
        let mut repeated_shots = HashSet::new();
        let mut requests = HashSet::new();
        let mut duplicates = HashSet::new();
        for shot in &project.shots {
            if !ids.insert(shot.id.clone()) {
                repeated_shots.insert(shot.id.clone());
            }
            if let Some(id) = &shot.request_id {
                if !requests.insert(id.clone()) || !valid_id(id) {
                    duplicates.insert(id.clone());
                }
                self.issued.insert(id.clone());
            }
        }
        for shot in &mut project.shots {
            if shot.status == ShotStatus::Queued {
                unqueue(shot);
            }
            if shot.status != ShotStatus::Generating {
                continue;
            }
            if let Some(id) = &shot.request_id {
                if duplicates.contains(id)
                    || repeated_shots.contains(&shot.id)
                    || !valid_id(&shot.id)
                    || shot.unconfirmed
                {
                    settle(shot, Some(Problem::Unconfirmed));
                } else {
                    self.waiting.push_back(Waiting {
                        id: shot.id.clone(),
                        previous: Some(id.clone()),
                        step: Step::Resume(None),
                    });
                }
            } else {
                settle(shot, None);
            }
        }
    }

    pub fn next(&mut self, project: &mut Project, new_id: impl FnOnce() -> String) -> Option<Work> {
        if self.running.len() >= MAX_PARALLEL {
            return None;
        }
        while let Some(mut job) = self.waiting.pop_front() {
            let state = if matches!(job.step, Step::Resume(None)) {
                ShotStatus::Generating
            } else {
                ShotStatus::Queued
            };
            let Some(shot) = project.shots.iter_mut().find(|shot| {
                shot.id == job.id && shot.status == state && shot.request_id == job.previous
            }) else {
                continue;
            };
            let request_id = match &mut job.step {
                Step::Save(request) => {
                    if request.request_id.is_empty() {
                        request.request_id = new_id();
                        if !self.issued.insert(request.request_id.clone()) {
                            settle(shot, Some(Problem::Duplicate));
                            self.discard_unsent(project, false);
                            return None;
                        }
                    }
                    if !valid_id(&request.request_id) {
                        settle(shot, Some(Problem::Record));
                        self.discard_unsent(project, false);
                        return None;
                    }
                    if let Err(error) = request.validate() {
                        settle(shot, Some(Problem::Invalid(error)));
                        self.discard_unsent(project, false);
                        return None;
                    }
                    request.request_id.clone()
                }
                Step::Resume(_) => job.previous?,
                Step::Sending => unreachable!("only saved() can dispatch a submission"),
            };
            clear_progress(shot);
            shot.status = ShotStatus::Generating;
            shot.request_id = Some(request_id.clone());
            let ticket = Ticket(Arc::new(Attempt {
                owner: self.owner.clone(),
                shot_id: job.id,
                request_id,
                stop: AtomicBool::new(false),
            }));
            let work = match &job.step {
                Step::Save(_) => Work::Save(ticket.clone()),
                Step::Resume(_) => Work::Resume(ticket.clone()),
                Step::Sending => unreachable!(),
            };
            self.running.push(Running {
                ticket,
                step: job.step,
            });
            return Some(work);
        }
        None
    }

    fn position(&self, ticket: &Ticket) -> Option<usize> {
        self.running
            .iter()
            .position(|r| Arc::ptr_eq(&r.ticket.0, &ticket.0))
    }

    /// The caller must have committed the exact project containing this ID.
    pub fn saved(&mut self, project: &mut Project, ticket: &Ticket, success: bool) -> Option<Work> {
        let at = self.position(ticket)?;
        if !matches!(self.running[at].step, Step::Save(_)) {
            return None;
        }
        if !success {
            self.failed_save(project);
            return None;
        }
        if ticket.shot(project).is_none() || ticket.stop().load(Ordering::Acquire) {
            self.running.swap_remove(at);
            if let Some(shot) = ticket.shot(project) {
                settle(shot, None);
            }
            return None;
        }
        let Step::Save(request) = std::mem::replace(&mut self.running[at].step, Step::Sending)
        else {
            unreachable!()
        };
        Some(Work::Send(ticket.clone(), request))
    }

    fn failed_save(&mut self, project: &mut Project) {
        self.save_failed = true;
        self.discard_unsent(project, false);
    }

    /// Active checks are read-only and stay attached to their original shot.
    pub fn stop(&mut self, project: &mut Project) {
        self.discard_unsent(project, true);
    }

    fn discard_unsent(&mut self, project: &mut Project, cancel_active: bool) {
        self.revision += 1;
        self.waiting.retain(|w| {
            if matches!(w.step, Step::Resume(None)) {
                return true;
            }
            if let Some(shot) = project.shots.iter_mut().find(|s| {
                s.id == w.id && s.status == ShotStatus::Queued && s.request_id == w.previous
            }) {
                unqueue(shot);
            }
            false
        });
        self.running.retain_mut(|active| {
            match &mut active.step {
                Step::Save(_) => {
                    active.ticket.stop().store(true, Ordering::Release);
                    if let Some(shot) = active.ticket.shot(project) {
                        settle(shot, None);
                    }
                    return false;
                }
                Step::Sending if cancel_active => {
                    active.ticket.stop().store(true, Ordering::Release)
                }
                Step::Sending => {}
                Step::Resume(fallback) => *fallback = None,
            }
            true
        });
    }
}

impl Queue {
    pub fn progress(&self, project: &mut Project, ticket: &Ticket, stage: Stage) {
        if self
            .position(ticket)
            .is_none_or(|i| matches!(self.running[i].step, Step::Save(_)))
        {
            return;
        }
        if let Some(shot) = ticket.shot(project) {
            shot.stage = Some(
                match stage {
                    Stage::Preparing | Stage::Submitting | Stage::Processing | Stage::Delayed => {
                        "processing"
                    }
                    Stage::Progress(value) => {
                        shot.progress = Some(value.min(100));
                        "processing"
                    }
                    Stage::Downloading => "downloading",
                    Stage::Saving => "saving",
                }
                .into(),
            );
            shot.delayed = stage == Stage::Delayed;
        }
    }

    pub fn finish(
        &mut self,
        project: &mut Project,
        ticket: &Ticket,
        result: Result<Asset, Problem>,
    ) {
        let Some(at) = self.position(ticket) else {
            return;
        };
        if matches!(self.running[at].step, Step::Save(_)) {
            return;
        }
        let active = self.running.swap_remove(at);
        let Some(shot) = ticket.shot(project) else {
            return;
        };
        match (active.step, result) {
            (_, Ok(asset)) => {
                let mut clip = Clip::new(asset.id);
                clip.width = asset.width;
                clip.height = asset.height;
                clip.duration_seconds = asset.duration_seconds;
                if !clip.is_valid() {
                    settle(shot, Some(Problem::Download));
                    return;
                }
                shot.clip = Some(clip);
                shot.borrowed = false;
                shot.trim_start = 0.;
                shot.trim_end = 0.;
                shot.unconfirmed = false;
                shot.unrecorded = false;
                settle(shot, None);
                project.exported = None;
            }
            (Step::Sending, Err(problem))
                if problem == Problem::StoppedAfterSend
                    || ticket.stop().load(Ordering::Acquire)
                        && matches!(
                            problem,
                            Problem::Unconfirmed
                                | Problem::RecordLost
                                | Problem::PollInterrupted
                                | Problem::PollRejected
                                | Problem::Download
                                | Problem::Save
                        ) =>
            {
                // A missing local receipt after dispatch does not establish
                // non-payment. Persist that distinction across another crash.
                shot.unrecorded = true;
                self.waiting.push_front(Waiting {
                    id: shot.id.clone(),
                    previous: shot.request_id.clone(),
                    step: Step::Resume(None),
                });
            }
            (Step::Resume(fallback), Err(Problem::Missing)) => {
                if shot.unrecorded || shot.unconfirmed {
                    settle(shot, Some(Problem::Unconfirmed));
                } else {
                    settle(shot, None);
                    if let Some(request) = fallback {
                        shot.status = ShotStatus::Queued;
                        self.waiting.push_front(Waiting {
                            id: shot.id.clone(),
                            previous: None,
                            step: Step::Save(request),
                        });
                    }
                }
            }
            (
                Step::Resume(_),
                Err(
                    problem @ (Problem::PollInterrupted
                    | Problem::PollRejected
                    | Problem::Download
                    | Problem::Save
                    | Problem::StoppedAfterSend),
                ),
            ) => {
                // These errors are only possible after the service located a
                // receipt. Preserve the ID for the next lookup, not a paid retry.
                shot.unrecorded = false;
                settle(shot, Some(problem));
            }
            (Step::Sending, Err(Problem::Stopped)) => settle(shot, None),
            (_, Err(problem)) => settle(shot, Some(problem)),
        }
    }
}

fn clear_progress(shot: &mut Shot) {
    shot.stage = None;
    shot.progress = None;
    shot.delayed = false;
    shot.error = None;
}

fn settle(shot: &mut Shot, error: Option<Problem>) {
    clear_progress(shot);
    shot.unconfirmed = shot.request_id.is_some()
        && (shot.unconfirmed
            || matches!(error, Some(Problem::Unconfirmed | Problem::RecordLost))
            || shot.unrecorded
                && !matches!(
                    error,
                    Some(Problem::Failed | Problem::Cancelled | Problem::Rejected(_))
                ));
    shot.unrecorded = false;
    if let Some(problem) = error.or(shot.unconfirmed.then_some(Problem::Unconfirmed)) {
        shot.error = Some(problem.message().to_owned());
        shot.status = ShotStatus::Failed;
    } else {
        shot.request_id = None;
        shot.status = if shot.clip.is_some() {
            ShotStatus::Done
        } else {
            ShotStatus::Idle
        };
    }
}

fn unqueue(shot: &mut Shot) {
    if shot.request_id.is_some() {
        shot.status = ShotStatus::Failed;
    } else {
        settle(shot, None);
    }
}
