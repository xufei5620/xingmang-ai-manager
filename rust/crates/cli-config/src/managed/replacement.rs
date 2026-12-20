//! An interrupted revoke must never fall back to a fresh unlimited key.
//! A record contains only references and limits. It is not proof of ownership,
//! a credential cache or permission to take over an existing CLI profile.
use super::{
    AccountId, ManagedCreation, ManagedError, ManagedLimits, ManagedQuota, ManagedResolver,
    ManagedSnapshot, Realm, Tool, managed_key_name, valid_id,
};
use serde::{Deserialize, Serialize};
use std::path::Path;
use xingmang_storage::workspace_state::{self, Slot};

type Result<T> = std::result::Result<T, &'static str>;
const INVALID: &str = "无法确认已保存的工具额度，已保留原记录，暂不更换密钥。";
const CHANGED: &str = "密钥换新记录已变化，请刷新后重试。";
const WRITE: &str = "无法安全保存密钥换新进度，请先检查目录和可用空间。";

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum Phase {
    /// Saved before DELETE, possibly with a missing receipt.
    Revoking,
    Removed,
    /// Saved before POST. A retry can only read back a matching new record.
    Issuing {
        prior_max: u64,
    },
    /// Do not clear until the host has positively verified the new profile.
    Issued {
        id: u64,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Pending {
    pub tool: Tool,
    pub old_id: u64,
    pub limits: ManagedLimits,
    pub phase: Phase,
}

impl Pending {
    fn valid(self) -> bool {
        crate::TOOLS.contains(&self.tool)
            && valid_id(self.old_id)
            && match self.limits.quota {
                ManagedQuota::Unlimited => true,
                ManagedQuota::Remaining(n) => n < (1 << 53),
                ManagedQuota::Unknown => false,
            }
            && self.limits.expires_at.is_none_or(|t| t <= 253_402_300_799)
            && match self.phase {
                Phase::Revoking | Phase::Removed => true,
                Phase::Issuing { prior_max } => valid_id(prior_max) && prior_max >= self.old_id,
                Phase::Issued { id } => valid_id(id) && id != self.old_id,
            }
    }

    /// Zero is the unlimited sentinel on the legacy service. An exhausted
    /// key therefore gets the minimum non-zero cap rather than no limit.
    pub fn inherited(
        self,
        realm: Realm,
        now: u64,
    ) -> std::result::Result<ManagedLimits, ManagedError> {
        if !self.valid() {
            return Err(ManagedError::UnknownQuota);
        }
        if self.limits.expires_at.is_some_and(|at| at <= now) {
            return Err(ManagedError::Expired);
        }
        let quota = match self.limits.quota {
            ManagedQuota::Remaining(n) => {
                ManagedQuota::Remaining(n.max(if realm == Realm::Legacy { 10_000 } else { 1 }))
            }
            other => other,
        };
        Ok(ManagedLimits {
            quota,
            ..self.limits
        })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    version: u8,
    legacy: bool,
    user: u64,
    records: Vec<Entry>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    tool: Role,
    old_id: u64,
    quota: Quota,
    expiry: Expiry,
    phase: Phase,
}
#[derive(Serialize, Deserialize)]
enum Role {
    Claude,
    Codex,
    Grok,
}
#[derive(Serialize, Deserialize)]
enum Quota {
    Unlimited,
    Remaining(u64),
}
#[derive(Serialize, Deserialize)]
enum Expiry {
    Never,
    At(u64),
}

impl Entry {
    fn from_record(record: Pending) -> Result<Self> {
        if !record.valid() {
            return Err(INVALID);
        }
        Ok(Self {
            tool: match record.tool {
                Tool::Claude => Role::Claude,
                Tool::Codex => Role::Codex,
                Tool::Grok => Role::Grok,
                _ => return Err(INVALID),
            },
            old_id: record.old_id,
            quota: match record.limits.quota {
                ManagedQuota::Unlimited => Quota::Unlimited,
                ManagedQuota::Remaining(n) => Quota::Remaining(n),
                ManagedQuota::Unknown => return Err(INVALID),
            },
            expiry: record.limits.expires_at.map_or(Expiry::Never, Expiry::At),
            phase: record.phase,
        })
    }
    fn record(self) -> Pending {
        Pending {
            tool: match self.tool {
                Role::Claude => Tool::Claude,
                Role::Codex => Tool::Codex,
                Role::Grok => Tool::Grok,
            },
            old_id: self.old_id,
            phase: self.phase,
            limits: ManagedLimits {
                quota: match self.quota {
                    Quota::Unlimited => ManagedQuota::Unlimited,
                    Quota::Remaining(n) => ManagedQuota::Remaining(n),
                },
                expires_at: match self.expiry {
                    Expiry::Never => None,
                    Expiry::At(t) => Some(t),
                },
            },
        }
    }
}

fn load(base: &Path, account: AccountId) -> Result<(Option<Vec<u8>>, Vec<Pending>)> {
    let Some(raw) =
        workspace_state::load(base, Slot::KeyReplacement(account)).map_err(|_| INVALID)?
    else {
        return Ok((None, Vec::new()));
    };
    let file: File = serde_json::from_slice(&raw).map_err(|_| INVALID)?;
    if file.version != 1
        || file.user != account.user_id()
        || file.legacy != (account.realm() == Realm::Legacy)
        || file.records.len() > crate::TOOLS.len()
    {
        return Err(INVALID);
    }
    let mut records = Vec::new();
    for row in file.records {
        let item = row.record();
        if !item.valid()
            || records
                .iter()
                .any(|r: &Pending| r.tool == item.tool || r.old_id == item.old_id)
        {
            return Err(INVALID);
        }
        records.push(item);
    }
    Ok((Some(raw), records))
}

pub fn entries(base: &Path, account: AccountId) -> Result<Vec<Pending>> {
    load(base, account).map(|(_, items)| items)
}

pub fn get(base: &Path, account: AccountId, tool: Tool) -> Result<Option<Pending>> {
    Ok(entries(base, account)?.into_iter().find(|r| r.tool == tool))
}

/// Compare the entire previous file under the storage layer's interprocess
/// lock. Missing or corrupt data must not silently remove a restriction.
pub fn change(
    base: &Path,
    account: AccountId,
    old: Option<Pending>,
    new: Option<Pending>,
) -> Result<()> {
    let tool = old.or(new).ok_or(INVALID)?.tool;
    let (raw, mut items) = load(base, account)?;
    if items.iter().find(|r| r.tool == tool).copied() != old {
        return Err(CHANGED);
    }
    items.retain(|r| r.tool != tool);
    if let Some(next) = new {
        if next.tool != tool || items.iter().any(|r| r.old_id == next.old_id) {
            return Err(INVALID);
        }
        items.push(next);
    }
    let file = File {
        version: 1,
        legacy: account.realm() == Realm::Legacy,
        user: account.user_id(),
        records: items
            .into_iter()
            .map(Entry::from_record)
            .collect::<Result<Vec<_>>>()?,
    };
    let next = serde_json::to_vec(&file).map_err(|_| INVALID)?;
    let slot = Slot::KeyReplacement(account);
    workspace_state::replace(base, slot, &next, raw.as_deref()).map_err(|_| WRITE)?;
    if workspace_state::load(base, slot)
        .map_err(|_| WRITE)?
        .as_deref()
        != Some(next.as_slice())
    {
        return Err(CHANGED);
    }
    Ok(())
}

impl ManagedResolver {
    /// A revoked tool must receive its own replacement. Neither a same-name
    /// sibling nor a stale cache entry may lift the customer's cap.
    pub fn replacement(
        &self,
        snapshot: &ManagedSnapshot<'_>,
        record: Pending,
        now: u64,
    ) -> std::result::Result<ManagedCreation, ManagedError> {
        if self.session != snapshot.session
            || record.tool != self.tool
            || snapshot.checked_ids()?.contains(&record.old_id)
            || record.phase == Phase::Revoking
        {
            return Err(ManagedError::Conflict);
        }
        let group = self.target(snapshot, None)?;
        let realm = self.session.account.realm();
        Ok(ManagedCreation {
            tool: self.tool,
            group: group.to_owned(),
            name: managed_key_name(self.tool, realm, &self.username, group)
                .ok_or(ManagedError::UnsupportedTool)?,
            limits: record.inherited(realm, now)?,
        })
    }
}

#[cfg(test)]
mod tests;
