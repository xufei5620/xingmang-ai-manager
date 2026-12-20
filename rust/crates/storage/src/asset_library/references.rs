//! Only typed media fields can protect an asset. A matching prompt, title,
//! filename or message body is not a reference.
use super::*;
use crate::project_center::CoverKind;
use crate::workspace_state::{self, Slot};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use xingmang_canvas_core::Board;

const IN_USE: &str = "已有画布、聊天或运行候选引用这张图片，无法从素材库移除。";
const UNKNOWN: &str = "未能完整核对素材引用，请稍后重试。";

/// Fresh in-memory state from the same authenticated host. Supply it again
/// after the native confirmation dialog. Stored projects and conversations
/// are checked independently, even when there is no editor open.
pub struct References<'a> {
    pub account: AccountId,
    pub workflow: Option<&'a Board>,
    pub candidate_ids: &'a [String],
    pub chat_ids: &'a [String],
}

#[derive(Default, Debug, PartialEq, Eq)]
pub struct Usage {
    pub current_nodes: usize,
    pub saved_projects: usize,
    pub archived_projects: usize,
    pub chat_images: usize,
    pub candidates: usize,
}

impl Usage {
    pub fn in_use(&self) -> bool {
        self != &Self::default()
    }
}

/// Holds no locks during user confirmation.
pub struct Removal(Asset);
impl Removal {
    pub fn name(&self) -> &str {
        &self.0.name
    }
}

// Minimal projection of records::conversations::Workspace::snapshot. Unknown
// snapshot versions and missing media fields fail closed. No plaintext chat
// content is retained or searched.
#[derive(Deserialize)]
struct History {
    version: u8,
    owner: [u8; 32],
    blank: Conversation,
    conversations: Vec<Conversation>,
}
#[derive(Deserialize)]
struct Conversation {
    draft_images: Vec<String>,
    messages: Vec<Message>,
}
#[derive(Deserialize)]
struct Message {
    images: Vec<String>,
}

fn references(ids: &[String], id: &str) -> Result<usize> {
    if ids.iter().any(|s| !model::valid_id(s)) {
        return Err(UNKNOWN);
    }
    Ok(ids.iter().filter(|s| s.as_str() == id).count())
}

fn historical(owner: AccountId, bytes: &[u8], id: &str) -> Result<usize> {
    let data: History = serde_json::from_slice(bytes).map_err(|_| UNKNOWN)?;
    let site = match owner.realm() {
        Realm::Xingmang => "solov",
        Realm::Legacy => "solov-api",
    };
    let expected: [u8; 32] =
        Sha256::digest(format!("{site}:{}", owner.user_id()).as_bytes()).into();
    if data.version != 1 || data.owner != expected || data.conversations.len() > 200 {
        return Err(UNKNOWN);
    }
    let mut count = 0;
    for c in std::iter::once(data.blank).chain(data.conversations) {
        count += references(&c.draft_images, id)?;
        for msg in c.messages {
            count += references(&msg.images, id)?;
        }
    }
    Ok(count)
}

fn nodes(board: &Board, a: &Asset) -> usize {
    board
        .visible_nodes()
        .filter(|(_, n)| n.media_id.as_deref() == Some(a.picture_id.as_str()))
        .count()
}

impl AssetLibrary {
    pub fn usage(&self, a: &Asset, live: &References<'_>) -> Result<Usage> {
        self.check_observation(a)?;
        if live.account != self.owner {
            return Err(CHANGED);
        }
        let mut usage = Usage {
            current_nodes: live.workflow.map_or(0, |b| nodes(b, a)),
            candidates: references(live.candidate_ids, &a.id)?,
            chat_images: references(live.chat_ids, &a.id)?,
            ..Default::default()
        };
        self.projects()
            .visit_documents(|project, board| {
                let cover = project
                    .preview_asset
                    .as_ref()
                    .is_some_and(|c| c.kind() == CoverKind::Image && c.asset_id() == a.id);
                if cover || nodes(board, a) > 0 {
                    if project.archived_at.is_some() {
                        usage.archived_projects += 1;
                    } else {
                        usage.saved_projects += 1;
                    }
                }
            })
            .map_err(|_| UNKNOWN)?;
        let slot = Slot::Conversation(self.owner);
        for read in [workspace_state::load, workspace_state::read_previous] {
            if let Some(bytes) = read(&self.base, slot).map_err(|_| UNKNOWN)? {
                usage.chat_images += historical(self.owner, &bytes, &a.id)?;
            }
        }
        self.check()?;
        Ok(usage)
    }

    pub fn prepare_remove(&self, a: &Asset, live: &References<'_>) -> Result<Removal> {
        if a.deleted_at.is_none() {
            return Err("请先将素材移入回收站。");
        }
        self.preview(a)?;
        if self.usage(a, live)?.in_use() {
            return Err(IN_USE);
        }
        Ok(Removal(a.clone()))
    }

    /// Only removes the selected library record. It cannot remove a user's
    /// source, a project file or other copies. Private immutable content and
    /// the preceding index generation are retained for recovery.
    pub fn finish_remove(
        &self,
        request: Removal,
        confirmed: bool,
        live: &References<'_>,
    ) -> Result<bool> {
        if !confirmed {
            return Ok(false);
        }
        let a = request.0;
        self.check_observation(&a)?;
        let root = self.folder(false)?.ok_or(MISSING)?;
        let lock = root.lock()?;
        let mut shard = root.read(shard_id(&a.id))?;
        let i = shard.observed(&a)?;
        root.picture(&a)?;
        if self.usage(&a, live)?.in_use() {
            return Err(IN_USE);
        }
        shard.data.rows.remove(i);
        root.publish(self, &lock, shard, None)?;
        Ok(true)
    }
}
