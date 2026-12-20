//! Desktop and CLI share one fixed trial profile. The UI only sees the
//! language choice. A saved preference says nothing about a real installation.
use super::{
    CONFIG, ConfiguredLocale, Locale, Reopen, Result, config_text, configured_locale, edit_locale,
};
use crate::{MISMATCH, store};
use std::path::Path;
use toml_edit::ImDocument;
use xingmang_storage::profile_tx::{ConfigStore, Snapshot};
use xingmang_tool_planner::Tool;

const MISSING: &str = "预览区还没有 Codex 配置，请先完成工具配置。";
const CHANGED: &str = "账号或 Codex 配置已变化，请重新读取后再试。";

fn from_snapshot(files: &Snapshot) -> Result<ConfiguredLocale> {
    let source = config_text(files.main())?;
    let doc = ImDocument::parse(source).map_err(|_| CONFIG)?;
    if doc.as_table().is_empty() {
        return Err(MISSING);
    }
    configured_locale(doc.as_table())
}

pub fn read_locale(base: &Path) -> Result<ConfiguredLocale> {
    from_snapshot(&store(base, Tool::CodexDesktop)?.snapshot()?)
}

// Only Ownership::apply_codex_locale publishes an edit. Return the checked
// file set so it can advance a preexisting session pin without granting one.
pub(crate) fn apply(
    profile: &ConfigStore,
    before: &Snapshot,
    choice: Locale,
    current: impl Fn() -> bool,
) -> Result<Option<Snapshot>> {
    from_snapshot(before)?;
    let plan = edit_locale(before.main(), choice, Reopen::NotNeeded)?;
    let Some(next) = plan.replacement() else {
        if !current() || &profile.snapshot()? != before {
            return Err(CHANGED);
        }
        return Ok(None);
    };

    if let Some(auth) = before.auth() {
        // Preserve the auth bytes and the original-source checkpoint verbatim.
        profile.commit_if(before, next, Some(auth), &current)?;
    } else if before.saved_source().is_none() {
        // A standalone TOML can legitimately have no auth file. Only this
        // transaction accepts an absent auth slot. Its source slots must
        // already be empty, so it cannot consume a saved source.
        profile.commit_source_if(before, Some(next), None, false, &current)?;
    } else {
        return Err("Codex 预览区的登录配置不完整，请检查配置和备份。");
    }
    let after = profile.snapshot().map_err(|_| MISMATCH)?;
    if !current()
        || plan.verify_readback(after.main()).is_err()
        || after.auth() != before.auth()
        || after.saved_source() != before.saved_source()
        || !after.has_backup()
        || from_snapshot(&after)? != ConfiguredLocale::Explicit(choice)
    {
        return Err(MISMATCH);
    }
    Ok(Some(after))
}
