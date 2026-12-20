//! Compiled under desk::tools so the queue, paths and active task stay private.
use super::*;
use crate::desk::backups;

#[cfg(feature = "ui-tests")]
impl Manager {
    pub(in crate::desk) fn backup_fixture(
        root: &Path,
        w: &mut Window,
        cx: &mut Context<Desk>,
    ) -> Self {
        let mut manager = Self::new(w, cx);
        manager.root = Some(root.to_owned());
        manager
    }
}

impl Desk {
    #[cfg(feature = "ui-tests")]
    pub(in crate::desk) async fn wait_for_backup(
        desk: &Entity<Self>,
        cx: &mut AsyncApp,
    ) -> gpui::Result<()> {
        proof::settled(desk, cx).await
    }

    pub(in crate::desk) fn queue_backup(
        &mut self,
        job: backups::Job,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<Arc<AtomicBool>> {
        if self.nav.page() != Page::Settings
            || self.manager.busy()
            || self.manager.confirming()
            || self.manager.composing(cx)
        {
            return Err(backups::BUSY);
        }
        if self.manager.root.is_none() {
            return Err(ROOT_ERROR);
        }
        if job.restoring()
            && self
                .manager
                .sessions
                .iter()
                .any(|(tool, _)| *tool == job.tool)
        {
            return Err(launch::RUNNING);
        }
        self.work_on_tool(Work::Backups(Box::new(job)), w, cx);
        self.manager
            .active
            .as_ref()
            .filter(|active| active.status == Activity::Backups)
            .map(|active| Arc::clone(&active.cancel))
            .ok_or(backups::BUSY)
    }

    pub(super) fn backup_result(
        &mut self,
        active: &Active,
        result: Result<backups::Response>,
        cx: &mut Context<Self>,
    ) {
        if let Some(tool) = self.finish_backup(&active.stamp, &active.cancel, result, cx) {
            // Restoring is not proof that the active login owns the old key.
            // Existing ownership checks require an exact file pin, so the
            // restored profile also needs a fresh review before launch.
            let m = &mut self.manager;
            m.first.forget(tool);
            m.returned.retain(|target| *target != tool.into());
            if m.tool == tool || (tool == Tool::Codex && m.tool == Tool::CodexDesktop) {
                m.mode = m.default_mode();
                m.summary = None;
            }
        }
    }
}
