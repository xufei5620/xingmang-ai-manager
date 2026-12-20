//! User-initiated account key management. The screen owns the manager, never
//! an account token. Ordinary replies contain only display metadata. Keep a
//! single Revealed only inside the explicit display/copy control.
use crate::{
    AccountId, Call, Failure, Realm, Session,
    installation::Installation,
    now,
    provision::{
        Op,
        decode::{self, Groups},
        protocol,
    },
    reports,
    transport::Body,
};
use serde::Deserialize;
use std::sync::{Arc, Mutex, Weak};
use zeroize::Zeroizing;

mod editor;
mod listing;
mod operation;
#[cfg(any(test, feature = "sample"))]
mod practice;
mod replacement;
#[cfg(test)]
mod tests;
mod write;

pub use editor::{Changes, Expiry, Limit, NameEdit, NewKey, limit_name_edit};
pub use listing::{Key, Page, Query, ToolLimit};
pub(crate) use operation::Action;
pub(crate) use operation::Operation;
#[cfg(any(test, feature = "sample"))]
pub(crate) use practice::sample;
pub use replacement::{Replacement, ReplacementState, RevokeResult, RevokeReview};
pub use write::EnableResult;
pub use xingmang_cli_config::key_options::KeyStatus;

const MAX_ID: u64 = (1 << 53) - 1;
const MAX_TIME: u64 = 253_402_300_799;

#[derive(Default)]
pub(crate) struct State {
    display: Mutex<Display>,
    blocked: std::sync::RwLock<std::collections::HashMap<u64, Revocation>>,
    #[cfg(any(test, feature = "sample"))]
    practice: practice::Practice,
}

enum Revocation {
    Blocked,
    AwaitingPersonalRead,
}

impl crate::provision::AccountWork {
    // Only the ID is shared with provisioning and chat. No worker should
    // wait for the network while holding this lock.
    pub(crate) fn key_current(&self, id: u64) -> bool {
        (1..=MAX_ID).contains(&id)
            && self
                .2
                .blocked
                .try_read()
                .is_ok_and(|blocked| !blocked.contains_key(&id))
    }
}

#[derive(Default)]
struct Display {
    page: Arc<()>,
    selection: Option<Arc<()>>,
}

pub struct KeyManager {
    permit: Installation,
    active: Weak<()>,
    username: String,
    groups: Mutex<Option<Vec<String>>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Problem {
    Service(Failure),
    InvalidQuery,
    Incomplete,
    Name,
    NameTooLong,
    Group,
    Amount,
    Date,
    Expired,
    Exhausted,
    MissingDetails,
    Unavailable,
    NoToolKey,
    Unconfirmed,
    ExpiryUnconfirmed,
    Refused,
    Storage,
    UncertainSource,
    StillPresent,
    Changed,
}

impl From<Failure> for Problem {
    fn from(f: Failure) -> Self {
        Self::Service(f)
    }
}

impl Problem {
    pub fn message(self) -> &'static str {
        match self {
            Self::Service(Failure::Stale | Failure::WrongRealm) => {
                "账号或密钥选择已变化，请重新读取。"
            }
            Self::Service(Failure::Busy) => "密钥正在同步，请稍后再试。",
            Self::Service(Failure::Restricted) | Self::Refused => {
                "当前账号无法完成这次密钥操作，请检查分组和额度。"
            }
            Self::Service(Failure::InvalidIdentifier) => "密钥信息格式错误，请检查后重试。",
            Self::Service(reason) => reason.message(),
            Self::InvalidQuery => "请检查密钥搜索词和分页设置。",
            Self::Incomplete => "未能读取完整的密钥列表，请刷新后重试。",
            Self::Name => "请输入有效的密钥名称。",
            Self::NameTooLong => "密钥名称过长，中文最多 16 个字，英文和数字最多 50 个。",
            Self::Group => "请选择当前账号可用的分组。请刷新分组后重试。",
            Self::Amount => "请填写大于 0 的有效额度。",
            Self::Date => "请选择晚于现在的有效到期时间。",
            Self::Expired => "该密钥已过到期时间。请先编辑密钥，延后到期时间，再点击「启用」。",
            Self::Exhausted => {
                "该密钥的额度已用完。请先调高额度或改为「不限额度」，再点击「启用」。"
            }
            Self::MissingDetails => "密钥详情数据不完整，暂未修改。请刷新后重试。",
            Self::Storage => "无法安全读取或保存换新进度，请检查本地目录后刷新核对。",
            Self::UncertainSource => "无法确认当前工具的密钥来源，请先在工具配置中核对。",
            Self::StillPresent => "账号中仍有这把密钥，未重新提交撤销。请刷新后核对。",
            Self::Changed => "密钥、额度或工具配置已有变化，请刷新后重新确认。",
            Self::Unavailable => "密钥当前不可用，请刷新列表后重新选择。",
            Self::NoToolKey => "该工具尚无对应的密钥，请先在首页配置该工具。",
            Self::Unconfirmed => "未能确认密钥操作结果，请先刷新列表核对。不会自动重新提交。",
            Self::ExpiryUnconfirmed => {
                "密钥已创建，但未能确认准确的到期时间。请刷新列表核对，勿重复创建。"
            }
        }
    }
}

type Result<T> = std::result::Result<T, Problem>;

impl Session {
    pub fn keys(&self) -> std::result::Result<KeyManager, Failure> {
        Ok(KeyManager {
            permit: self.installation()?,
            active: Arc::downgrade(self.active.as_ref().ok_or(Failure::SessionLost)?),
            username: self.profile.name.clone(),
            groups: Mutex::default(),
        })
    }
}

impl KeyManager {
    fn state(&self) -> &State {
        &self.permit.provisioning.2
    }

    fn account(&self) -> AccountId {
        self.permit.account()
    }

    pub fn realm(&self) -> Realm {
        self.account().realm()
    }

    fn check(&self) -> Result<()> {
        self.permit.authorized()?;
        Ok(())
    }

    fn owns(&self, key: &Key) -> Result<()> {
        self.check()?;
        if !Weak::ptr_eq(&self.active, &key.login) {
            return Err(Failure::Stale.into());
        }
        if !self.permit.provisioning.key_current(key.id) {
            return Err(Problem::Unavailable);
        }
        Ok(())
    }

    // There is deliberately no HTTP retry. A lost response to a write can
    // represent a successful mutation. A received 401 is never a new login.
    fn send(&self, action: Action) -> Result<Body> {
        let auth = self.permit.authorized()?;
        let write = matches!(
            &action,
            Action::Update(..)
                | Action::Revoke(_)
                | Action::Enable(_)
                | Action::Common(Op::Create(..) | Op::EndTime(..))
        );
        let op = Operation::new(auth.account, action, self.state());
        op.path(self.realm(), auth.account)?;
        let response = self.permit.owner.request(Call::Keys(&auth, op));
        self.check()?;
        let response = response.map_err(|e| match e {
            Failure::Network | Failure::Offline | Failure::Timeout | Failure::Dns if write => {
                Problem::Unconfirmed
            }
            _ => e.into(),
        })?;
        match response.status {
            200..=299 => (),
            401 => return Err(Failure::SessionLost.into()),
            402 | 403 => return Err(Failure::Restricted.into()),
            404 => return Err(Problem::Unavailable),
            429 => return Err(Failure::RateLimited.into()),
            400..=499 => return Err(Problem::Refused),
            _ if write => return Err(Problem::Unconfirmed),
            _ => return Err(Failure::Network.into()),
        }
        #[derive(Deserialize)]
        struct Receipt {
            success: Option<bool>,
            code: Option<i64>,
            #[serde(default, deserialize_with = "decode::present")]
            user_id: Option<u64>,
        }
        let malformed = if write {
            Problem::Unconfirmed
        } else {
            Problem::Incomplete
        };
        let receipt: Receipt = serde_json::from_slice(&response.body).map_err(|_| malformed)?;
        if receipt
            .user_id
            .is_some_and(|id| id != auth.account.user_id())
        {
            return Err(malformed);
        }
        match (self.realm(), receipt.success, receipt.code) {
            (Realm::Xingmang, Some(true), None) | (Realm::Legacy, None, Some(0)) => {
                Ok(response.body)
            }
            (Realm::Xingmang, Some(false), None) | (Realm::Legacy, None, Some(_)) => {
                Err(Problem::Refused)
            }
            _ => Err(malformed),
        }
    }

    fn unit(&self) -> Result<u64> {
        self.check()?;
        if self.realm() == Realm::Legacy {
            return Ok(1_000_000);
        }
        let response = self.permit.owner.request(Call::Status)?;
        self.check()?;
        match response.status {
            200..=299 => reports::unit(&response.body).ok_or(Problem::Amount),
            429 => Err(Failure::RateLimited.into()),
            _ => Err(Failure::Network.into()),
        }
    }

    fn directory(&self) -> Result<Groups> {
        let raw = self.send(Action::Common(Op::Groups))?;
        decode::groups(self.account(), &raw).map_err(|e| match e {
            Failure::Stale => e.into(),
            _ => Problem::Group,
        })
    }

    /// Multiple focus/hover events share one successful read per editor.
    /// A failed refresh drops the old choices and permits an explicit retry.
    pub fn groups(&self) -> Result<Vec<String>> {
        self.load_groups(false)
    }

    pub fn refresh_groups(&self) -> Result<Vec<String>> {
        self.load_groups(true)
    }

    fn load_groups(&self, refresh: bool) -> Result<Vec<String>> {
        self.check()?;
        let mut cache = self.groups.lock().map_err(|_| Failure::Busy)?;
        self.check()?;
        if refresh {
            *cache = None;
        }
        if let Some(names) = cache.as_ref() {
            return Ok(names.clone());
        }
        let names = self
            .directory()?
            .candidates
            .into_iter()
            .map(|g| g.name)
            .collect::<Vec<_>>();
        self.check()?;
        *cache = Some(names.clone());
        Ok(names)
    }

    /// Hide immediately when leaving the screen or clearing the selection.
    pub fn hide(&self) {
        if let Ok(mut screen) = self.state().display.lock() {
            screen.selection = None;
        }
    }

    /// The selected row must come from the currently displayed page of this
    /// login. Never use a list's key field even if a server accidentally sent it.
    pub fn reveal(&self, key: &Key) -> Result<Revealed> {
        self.owns(key)?;
        let selected = {
            let mut screen = self.state().display.lock().map_err(|_| Failure::Busy)?;
            if !Weak::ptr_eq(&Arc::downgrade(&screen.page), &key.page) {
                return Err(Failure::Stale.into());
            }
            let selection = screen.selection.insert(Arc::new(()));
            Arc::downgrade(selection)
        };
        let body = self.send(Action::Common(Op::Detail(key.id)))?;
        self.owns(key)?;
        let data = decode::payload(self.account(), &body)?;
        if self.realm() == Realm::Legacy {
            #[derive(Deserialize)]
            struct Identity {
                id: u64,
                user_id: u64,
            }
            let identity: Identity =
                serde_json::from_str(data.get()).map_err(|_| Problem::Unavailable)?;
            if identity.id != key.id || identity.user_id != self.account().user_id() {
                return Err(Failure::Stale.into());
            }
        }
        let value = protocol::selected_secret(self.account(), key.id, data)?;
        let auth = self.permit.authorized()?;
        if value.strip_prefix("sk-").unwrap_or(&value)
            == auth.token.strip_prefix("sk-").unwrap_or(&auth.token)
        {
            return Err(Problem::Unavailable);
        }
        let revealed = Revealed {
            id: key.id,
            selection: selected,
            active: self.active.clone(),
            expires_at_ms: auth.expires_at_ms,
            value,
        };
        revealed.expose().ok_or(Failure::Stale)?;
        Ok(revealed)
    }
}

/// No Debug, serialization or Clone. The host drops it on a selection change.
/// Stale reads fail even if a background worker retained its completed result.
pub struct Revealed {
    id: u64,
    selection: Weak<()>,
    active: Weak<()>,
    expires_at_ms: Option<u64>,
    value: Zeroizing<String>,
}

impl Revealed {
    pub fn id(&self) -> u64 {
        self.id
    }

    pub fn expose(&self) -> Option<&str> {
        (self.active.strong_count() != 0
            && self.selection.strong_count() != 0
            && self.expires_at_ms.is_none_or(|limit| now() < limit))
        .then_some(&self.value)
    }
}
