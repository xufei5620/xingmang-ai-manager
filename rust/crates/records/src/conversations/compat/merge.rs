use super::*;
use original::{IMAGE_NOTE, Original, VIDEO_NOTE, array, decode, sanitized};
use serde::de::IgnoredAny;
use std::cmp::Reverse;

#[derive(Deserialize)]
struct Transfer {
    format: String,
    version: u8,
    // A transfer must be a real envelope. General app settings, works and
    // projects are outside this importer's remit and are never applied here.
    #[serde(rename = "settings")]
    _settings: BTreeMap<String, IgnoredAny>,
    #[serde(deserialize_with = "array::<MAX_CONVERSATIONS, _, _>")]
    conversations: Vec<Original>,
    #[serde(default, deserialize_with = "array::<MAX_PHRASES, _, _>")]
    phrases: Vec<String>,
}

pub(super) fn transfer(work: &mut Workspace, bytes: &[u8]) -> Result<ImportReport> {
    let source: Transfer = decode(bytes)?;
    if source.format != "xingmang-data-transfer"
        || source.version != 1
        || source.phrases.iter().any(|p| units(p) > MAX_PHRASE_LENGTH)
    {
        return Err(ChatError::InvalidHistory);
    }
    let mut seen = BTreeSet::new();
    let mut rows = Vec::with_capacity(source.conversations.len());
    for original in source.conversations {
        let row = original.convert(true)?;
        if !seen.insert(row.source) {
            return Err(ChatError::InvalidHistory);
        }
        rows.push(row);
    }
    let mut report = ImportReport::default();
    rows.sort_by_key(|c| Reverse(c.updated_at));
    for row in rows {
        merge_row(work, row, &mut report)?;
    }
    if report.added + report.updated != 0 {
        work.state
            .conversations
            .sort_by_key(|c| Reverse(c.updated_at));
    }
    merge_phrases(work, source.phrases, &mut report);
    Ok(report)
}

pub(super) fn merge_phrases(work: &mut Workspace, phrases: Vec<String>, report: &mut ImportReport) {
    let mut seen = BTreeSet::new();
    for phrase in phrases.into_iter().map(sanitized) {
        if phrase.trim().is_empty() || !seen.insert(phrase.clone()) {
            continue;
        }
        if work
            .phrases()
            .iter()
            .any(|old| privacy::redact(old) == phrase)
        {
            report.phrases_existing += 1;
        } else if work.phrases().len() == MAX_PHRASES {
            report.phrases_skipped += 1;
        } else {
            Arc::make_mut(&mut work.state.phrases).push(phrase);
            report.phrases_added += 1;
        }
    }
}

fn without_media_notes(mut value: &str) -> &str {
    for note in [VIDEO_NOTE, IMAGE_NOTE] {
        if value == note {
            return "";
        }
        if let Some(text) = value
            .strip_suffix(note)
            .and_then(|s| s.strip_suffix("\n\n"))
        {
            value = text;
        }
    }
    value
}

fn same_message(a: &ChatMessage, b: &ChatMessage) -> bool {
    a.source == b.source
        && a.role == b.role
        && a.status == b.status
        && without_media_notes(&a.text) == without_media_notes(&b.text)
        && a.reasoning == b.reasoning
        && a.files.len() == b.files.len()
        && a.files
            .iter()
            .zip(&b.files)
            .all(|(a, b)| a.name == b.name && a.text == b.text)
}

pub(super) fn assign(work: &mut Workspace, item: &mut Conversation) -> Result<()> {
    let id = work.allocate(1 + item.messages.len())?;
    item.id = id;
    for (n, msg) in item.messages.iter_mut().enumerate() {
        msg.id = id + 1 + n as u64;
    }
    Ok(())
}

const COPY_SUFFIX: &str = "（导入）";

fn copy_title(row: &mut Conversation) {
    if !row.title.ends_with(COPY_SUFFIX) {
        row.title = format!(
            "{}{COPY_SUFFIX}",
            clip_units(&row.title, 40 - units(COPY_SUFFIX))
        );
    }
}

/// Incoming IDs are only compared as opaque digests. A local numeric ID
/// never binds an unrelated original, even when the old string is "1".
fn merge_row(
    work: &mut Workspace,
    mut incoming: Conversation,
    report: &mut ImportReport,
) -> Result<()> {
    let mut diverged = false;
    for index in 0..work.conversations().len() {
        let local = &work.conversations()[index];
        if local.source != incoming.source {
            continue;
        }
        if !local
            .messages
            .iter()
            .zip(&incoming.messages)
            .all(|(a, b)| same_message(a, b))
        {
            diverged = true;
            continue;
        }

        let n = local.messages.len();
        if n >= incoming.messages.len() {
            if n == incoming.messages.len() && !local.has_draft() && incoming.has_draft() {
                let row = &mut work.state.conversations[index];
                row.draft = std::mem::take(&mut incoming.draft);
                row.draft_files = std::mem::take(&mut incoming.draft_files);
                row.revision = work.revision + 1;
                report.updated += 1;
            }
            return Ok(());
        }

        // Keep the original message handles (including any owned media) and
        // allocate fresh numeric IDs only for the suffix that came from file.
        incoming.messages[..n].clone_from_slice(&local.messages);
        incoming.id = local.id;
        incoming.pinned = local.pinned;
        if local.has_draft() {
            incoming.draft.clone_from(&local.draft);
            incoming.draft_files.clone_from(&local.draft_files);
            incoming.draft_images.clone_from(&local.draft_images);
        }
        if local.renamed {
            incoming.title.clone_from(&local.title);
            incoming.renamed = true;
        } else if local.title.ends_with(COPY_SUFFIX) {
            copy_title(&mut incoming);
        }
        let first = work.allocate(incoming.messages.len() - n)?;
        for (j, msg) in incoming.messages[n..].iter_mut().enumerate() {
            msg.id = first + j as u64;
        }
        incoming.revision = work.revision + 1;
        work.state.conversations[index] = incoming;
        report.updated += 1;
        return Ok(());
    }
    if work.conversations().len() >= MAX_CONVERSATIONS {
        report.skipped += 1;
        return Ok(());
    }
    if diverged {
        copy_title(&mut incoming);
    }
    assign(work, &mut incoming)?;
    work.state.conversations.push(incoming);
    report.added += 1;
    Ok(())
}
