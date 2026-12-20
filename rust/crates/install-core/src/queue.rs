use super::policy::npm_cli;
use super::runtime::{Action, Completion, Local, Preparation, Purpose, Step, Workflow};
use super::transaction::{Advance, Transaction};
use super::*;
use xingmang_tool_planner::{StepKind, plan};

struct Job {
    token: Token,
    tool: Tool,
    operation: Operation,
    needs_node: bool,
    phase: Phase,
    transaction: Transaction,
}

impl Job {
    fn start(&mut self, phase: Phase) -> Notice {
        self.token.revision += 1;
        self.phase = phase;
        Notice::Run(self.token, phase)
    }

    fn needs_preparation(&self) -> bool {
        // Keep the original tool until its replacement can actually start.
        self.needs_node
            && matches!(
                self.operation,
                Operation::Install { .. } | Operation::Uninstall { reinstall: true }
            )
    }

    fn cli(&self) -> bool {
        npm_cli(self.tool) || self.tool == Tool::AntigravityCli
    }

    fn changes(&self) -> bool {
        !matches!(self.operation, Operation::Launch { .. })
    }

    fn uses_setup(&self) -> bool {
        !self.cli() && self.changes()
    }

    // 先来的冲突任务即使还在排队也有优先权。桌面打开只等同工具；
    // agy 安装不占 npm 或系统安装器，但它的打开也要等运行环境。
    fn conflicts(&self, other: &Self, prepare: bool) -> bool {
        if self.tool == other.tool {
            return true;
        }
        let uses_runtime =
            |job: &Job| job.cli() && !(job.tool == Tool::AntigravityCli && job.changes());
        (prepare && self.needs_preparation() && (uses_runtime(other) || other.uses_setup()))
            || (prepare && other.needs_preparation() && (uses_runtime(self) || self.uses_setup()))
            || (self.uses_setup() && other.uses_setup())
            || (npm_cli(self.tool) && npm_cli(other.tool) && self.changes() && other.changes())
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum RuntimeState {
    Normal,
    Refresh,
    RetryNextBatch,
    RestartPending,
}

pub struct Queue {
    platform: Platform,
    arch: String,
    node: Node,
    runtime: RuntimeState,
    last_id: u64,
    jobs: Vec<Job>,
}

impl Queue {
    pub fn new(platform: Platform, arch: &str, node: Node) -> Self {
        Self {
            platform,
            arch: arch.to_owned(),
            node,
            runtime: RuntimeState::Normal,
            last_id: 0,
            jobs: Vec::new(),
        }
    }

    /// Use a trusted probe to include optional managed refresh in the same
    /// queue claim as missing Node. Ordinary launches can use the old copy.
    pub fn with_runtime(platform: Platform, arch: &str, local: Local<'_>) -> Self {
        let mut queue = Self::new(platform, arch, local.node());
        if local.action(platform, Purpose::InstallTool) == Ok(Action::RefreshIfPossible) {
            queue.runtime = RuntimeState::Refresh;
        }
        queue
    }

    pub fn busy(&self) -> bool {
        !self.jobs.is_empty()
    }

    pub(crate) fn platform(&self) -> Platform {
        self.platform
    }

    pub fn submit(
        &mut self,
        tool: Tool,
        operation: Operation,
        policy: Policy,
    ) -> Result<JobId, Block> {
        let steps = plan(self.platform, &self.arch, &[tool]);
        let method = steps.last().map(|step| step.kind);
        let npm = matches!(method, Some(StepKind::Npm(_)));
        if matches!(method, None | Some(StepKind::Unsupported(_))) {
            return Err(Block::Unsupported);
        }
        match &operation {
            Operation::Install { requested, mode } => {
                if matches!(method, Some(StepKind::Manual(_))) {
                    return Err(Block::ManualOnly);
                }
                if *mode == Mode::Isolated {
                    if (!npm_cli(tool) && tool != Tool::AntigravityCli)
                        || requested.is_none()
                        || !matches!(
                            (self.platform, self.arch.as_str()),
                            (Platform::Windows, "x86_64")
                                | (Platform::Mac | Platform::Linux, "x86_64" | "aarch64")
                        )
                    {
                        return Err(Block::Unsupported);
                    }
                } else if (requested.is_some() && !npm_cli(tool))
                    || (npm && *mode == Mode::Native)
                    || (!npm && *mode != Mode::Native)
                    || (*mode == Mode::WindowsInPlace && self.platform != Platform::Windows)
                {
                    return Err(Block::Unsupported);
                }
            }
            Operation::Uninstall { reinstall: true } if !npm_cli(tool) => {
                return Err(Block::Unsupported);
            }
            Operation::Uninstall { .. } if !npm_cli(tool) && tool != Tool::CodexDesktop => {
                return Err(Block::Unsupported);
            }
            _ => {}
        }
        match policy.check(&operation) {
            Ok(()) | Err(Block::WaitForSession) => {}
            Err(block) => return Err(block),
        }
        for job in self.jobs.iter().filter(|job| job.tool == tool) {
            if job.operation == operation {
                return Ok(job.token.job);
            }
            if matches!(job.operation, Operation::Install { .. })
                && matches!(operation, Operation::Install { .. })
            {
                return Err(Block::ConflictingInstall);
            }
        }
        let native_launch = matches!(operation, Operation::Launch { native: true })
            && matches!(tool, Tool::Claude | Tool::Codex);
        let isolated = matches!(
            operation,
            Operation::Install {
                mode: Mode::Isolated,
                ..
            }
        );
        let needs_node = npm && !native_launch && !isolated;
        // A 3010 ends this batch. Only a new, post-restart probe may
        // establish readiness. Never start another MSI while waiting.
        if self.runtime == RuntimeState::RestartPending
            && needs_node
            && !matches!(operation, Operation::Uninstall { reinstall: false })
        {
            return Err(Block::NodeRequired);
        }
        // All tools already waiting share the copy we just rechecked. Try
        // the optional refresh again only after that batch has drained.
        if self.runtime == RuntimeState::RetryNextBatch
            && !self.jobs.iter().any(Job::needs_preparation)
        {
            self.runtime = RuntimeState::Refresh;
        }
        self.last_id += 1;
        let id = JobId(self.last_id);
        self.jobs.push(Job {
            token: Token {
                job: id,
                revision: 0,
            },
            tool,
            operation,
            needs_node,
            phase: Phase::Queued,
            transaction: Transaction::default(),
        });
        Ok(id)
    }

    pub fn phase(&self, id: JobId) -> Option<Phase> {
        self.jobs
            .iter()
            .find(|job| job.token.job == id)
            .map(|job| job.phase)
    }

    pub fn request(&self, id: JobId) -> Option<(Tool, &Operation)> {
        self.jobs
            .iter()
            .find(|job| job.token.job == id)
            .map(|job| (job.tool, &job.operation))
    }

    fn finish(&mut self, index: usize, result: Outcome) -> Notice {
        Notice::Finished(self.jobs.remove(index).token.job, result)
    }

    /// 每次返回一条可执行指令或一次终态。返回 None 时等状态变化再调。
    pub fn dispatch(&mut self, mut policy: impl FnMut(Tool) -> Policy) -> Option<Notice> {
        let prepare = !self.node.ready() || self.runtime == RuntimeState::Refresh;
        for (index, job) in self.jobs.iter().enumerate() {
            if job.phase != Phase::Queued
                || self.jobs.iter().enumerate().any(|(i, other)| {
                    (i < index || other.phase != Phase::Queued) && job.conflicts(other, prepare)
                })
            {
                continue;
            }
            match policy(job.tool).check(&job.operation) {
                Err(Block::WaitForSession) => continue,
                Err(reason) => return Some(self.finish(index, Outcome::Blocked(reason))),
                Ok(()) => {}
            }
            let phase = match job.operation {
                _ if prepare && job.needs_preparation() => Phase::PrepareNode,
                Operation::Install { .. } => Phase::Resolve,
                Operation::Uninstall { .. } => Phase::Uninstall,
                Operation::Launch { .. } if job.needs_node && !self.node.ready() => {
                    return Some(self.finish(index, Outcome::Blocked(Block::NodeRequired)));
                }
                Operation::Launch { .. } => Phase::Launch,
            };
            return Some(self.jobs[index].start(phase));
        }
        None
    }

    fn active(&self, token: Token) -> Result<usize, Error> {
        self.jobs
            .iter()
            .position(|job| job.token == token && job.phase != Phase::Queued)
            .ok_or(Error::Stale)
    }

    /// 一次环境准备供所有在等它的安装共享。宿主必须复查实际版本和 npm。
    pub fn node_finished(
        &mut self,
        token: Token,
        result: Result<Node, Failure>,
    ) -> Result<Vec<Notice>, Error> {
        let index = self.active(token)?;
        if self.jobs[index].phase != Phase::PrepareNode {
            return Err(Error::UnexpectedEvent);
        }
        let reason = match result {
            Ok(node) if node.ready() => {
                self.node = node;
                self.runtime = RuntimeState::Normal;
                self.jobs[index].phase = Phase::Queued;
                return Ok(Vec::new());
            }
            Ok(_) => Failure::NodeUnusable,
            Err(reason) => reason,
        };
        // An earlier successful snapshot cannot outlive a failed recheck.
        self.node = Node::default();
        Ok(self
            .drain_preparing()
            .into_iter()
            .map(|id| Notice::Finished(id, Outcome::NodeFailed(reason)))
            .collect())
    }

    fn drain_preparing(&mut self) -> Vec<JobId> {
        let mut waiting = Vec::new();
        self.jobs.retain(|job| {
            if job.needs_preparation() {
                waiting.push(job.token.job);
                return false;
            }
            true
        });
        waiting
    }

    /// Accept only a finished CLI preparation for this platform and token.
    /// Standalone updates, intermediate probes and delayed reports cannot
    /// unblock a tool waiting on a different preparation.
    pub fn runtime_finished(
        &mut self,
        token: Token,
        workflow: &Workflow,
    ) -> Result<Preparation, Error> {
        let index = self.active(token)?;
        if self.jobs[index].phase != Phase::PrepareNode
            || workflow.platform != self.platform
            || workflow.purpose != Purpose::InstallTool
        {
            return Err(Error::UnexpectedEvent);
        }
        let (_, Step::Done(completion)) = workflow.current() else {
            return Err(Error::UnexpectedEvent);
        };
        let result = match completion {
            Completion::Ready { node, .. } => Ok(node),
            Completion::RestartRequired => {
                self.runtime = RuntimeState::RestartPending;
                return Ok(Preparation::RestartRequired(self.drain_preparing()));
            }
            Completion::Cancelled => {
                return Ok(Preparation::Finished(
                    self.drain_preparing()
                        .into_iter()
                        .map(|id| Notice::Finished(id, Outcome::Cancelled))
                        .collect(),
                ));
            }
            Completion::Failed(reason) => Err(reason),
            _ => Err(Failure::NodeUnusable),
        };
        let notices = self.node_finished(token, result)?;
        if workflow.kept_previous() {
            self.runtime = RuntimeState::RetryNextBatch;
        }
        Ok(Preparation::Finished(notices))
    }

    pub fn cancel(&mut self, id: JobId) -> Result<Notice, Error> {
        let index = self
            .jobs
            .iter()
            .position(|job| job.token.job == id)
            .ok_or(Error::Stale)?;
        let job = &mut self.jobs[index];
        match job.phase {
            Phase::Queued | Phase::AwaitDownloadPermission(_) | Phase::AwaitWritePermission => {
                Ok(self.finish(index, Outcome::Cancelled))
            }
            Phase::Download(_) => Ok(job.start(Phase::StopDownload(None))),
            phase => Err(Error::CannotCancel(phase)),
        }
    }

    /// policy 必须是这次回报时该工具的最新权限，不能重用提交时的快照。
    pub fn report(
        &mut self,
        token: Token,
        event: Event,
        policy: Policy,
        now_ms: u64,
    ) -> Result<Notice, Error> {
        let index = self.active(token)?;
        let job = &mut self.jobs[index];
        let change = match (&job.operation, job.phase, event) {
            (_, Phase::Launch, Event::Done) => Advance::Finish(Outcome::Launched),
            (_, Phase::Uninstall, Event::Done) => Advance::Finish(Outcome::Uninstalled),
            (_, Phase::Launch | Phase::Uninstall, Event::Failed(reason)) => {
                Advance::Finish(Outcome::Failed(reason))
            }
            (Operation::Install { .. }, Phase::PrepareNode, _) => {
                return Err(Error::UnexpectedEvent);
            }
            (Operation::Install { .. }, Phase::Resolve, Event::Resolved { ref target, .. })
                if target.trim().is_empty()
                    || (npm_cli(job.tool) && ExactVersion::parse(target).is_none()) =>
            {
                Advance::Finish(Outcome::Failed(Failure::WrongVersion))
            }
            (Operation::Install { .. }, phase, event) => {
                job.transaction
                    .advance(&job.operation, phase, event, policy, now_ms)?
            }
            _ => return Err(Error::UnexpectedEvent),
        };
        Ok(match change {
            Advance::Run(phase) => job.start(phase),
            Advance::Progress(value) => Notice::Progress(token, value),
            Advance::Finish(result) => self.finish(index, result),
        })
    }
}
