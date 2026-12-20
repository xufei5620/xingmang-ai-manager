//! User-initiated profile and account security operations, bound to a
//! verified login. The UI never supplies a user ID, login name, or device ID.
use crate::{Bearer, Call, Failure, Realm, Response, Session, encode, now};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::sync::Mutex;

mod device;
mod operation;
mod password;
#[cfg(any(test, feature = "sample"))]
mod practice;
#[cfg(test)]
mod scenarios;
#[cfg(test)]
mod tests;

pub use device::Device;
use operation::Action;
pub(crate) use operation::Operation;
pub use password::{PasswordChange, remembered_password_action, validate_password_change};
#[cfg(any(test, feature = "sample"))]
pub(crate) use practice::sample;

#[derive(Default)]
pub(crate) struct State {
    pub(crate) display: Option<String>,
    devices: Mutex<Option<device::Page>>,
    #[cfg(any(test, feature = "sample"))]
    practice: practice::Practice,
}

impl State {
    pub(crate) fn new(display: Option<String>) -> Self {
        Self {
            display,
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Problem {
    Service(Failure),
    DisplayName,
    Unchanged,
    Original,
    PasswordLength(Realm),
    Mismatch,
    IncorrectPassword,
    PasswordUnconfirmed,
    ProfileRefresh,
    DevicesUnsupported,
    CurrentDevice,
    InvalidDevices,
    Refused,
    Unconfirmed,
}

impl From<Failure> for Problem {
    fn from(reason: Failure) -> Self {
        Self::Service(reason)
    }
}

impl Problem {
    pub fn message(self) -> &'static str {
        match self {
            Self::Service(Failure::Stale) => "登录或设备列表已变化，请重新加载。",
            Self::Service(Failure::Busy) => "账号仍在同步，请稍后再试。",
            Self::Service(reason) => reason.message(),
            Self::DisplayName => "请填写有效的显示名称，最多 20 个字。",
            Self::Unchanged => "显示名称没有变化。",
            Self::Original => "请输入原密码，最多 256 位。",
            Self::PasswordLength(Realm::Xingmang) => "新密码长度需为 8 到 20 位。",
            Self::PasswordLength(Realm::Legacy) => "新密码长度需为 6 到 256 位。",
            Self::Mismatch => "两次输入的新密码不一致。",
            Self::IncorrectPassword => "原密码错误，请重新输入。",
            Self::PasswordUnconfirmed => {
                "未能确认修改结果，新密码可能已生效。请勿重复修改。请先使用新密码登录，如无法登录再使用原密码。"
            }
            Self::ProfileRefresh => "资料已保存，暂未读到最新资料，请刷新。",
            Self::DevicesUnsupported => "当前账号暂不支持设备管理。",
            Self::CurrentDevice => "本机不能在这里下线，请使用退出登录。",
            Self::InvalidDevices => "登录设备信息不完整，请重新加载。",
            Self::Refused => "账号服务未接受这次操作，请检查后重试。",
            Self::Unconfirmed => "操作结果尚未确认，请先重新加载核对，勿重复提交。",
        }
    }
}

type Result<T> = std::result::Result<T, Problem>;

fn trim_name(value: &str) -> &str {
    value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

pub fn validate_display_name(current: &str, new: &str) -> Result<()> {
    let name = trim_name(new);
    if name.is_empty() || name.encode_utf16().count() > 20 || name.chars().any(char::is_control) {
        return Err(Problem::DisplayName);
    }
    if name == trim_name(current) {
        return Err(Problem::Unchanged);
    }
    Ok(())
}

pub(crate) fn display_name(
    profile: &crate::Profile,
    auth: &Bearer,
    response: &Response,
) -> Option<String> {
    #[derive(Deserialize)]
    struct Field {
        display_name: Option<String>,
    }
    #[derive(Deserialize)]
    struct Envelope {
        data: Field,
    }
    let name = match profile.account.realm() {
        Realm::Legacy => profile.name.clone(),
        Realm::Xingmang => {
            serde_json::from_slice::<Envelope>(&response.body)
                .ok()?
                .data
                .display_name?
        }
    };
    let name = trim_name(&name);
    (!name.is_empty()
        && name.encode_utf16().count() <= 256
        && !name.chars().any(char::is_control)
        && !name.contains(auth.token.as_str()))
    .then(|| name.to_owned())
}

impl Session {
    pub fn display_name(&self) -> Option<&str> {
        self.personal.display.as_deref()
    }

    fn personal_auth(&self) -> Result<&Bearer> {
        let auth = self.auth.as_deref().ok_or(Failure::SessionLost)?;
        if self.active.is_none()
            || auth.account != self.profile.account
            || auth.account.realm() != self.owner.realm()
            || auth.expires_at_ms.is_some_and(|end| end <= now())
        {
            return Err(Failure::SessionLost.into());
        }
        Ok(auth)
    }

    fn personal_call(&self, action: Action<'_>) -> Result<Response> {
        let auth = self.personal_auth()?;
        let op = Operation {
            action,
            #[cfg(any(test, feature = "sample"))]
            practice: &self.personal.practice,
        };
        op.path(self.owner.realm(), auth.account)?;
        let write = !matches!(op.action, Action::List);
        self.owner
            .request(Call::Personal(auth, op))
            .map_err(|reason| {
                if write {
                    Problem::Unconfirmed
                } else {
                    reason.into()
                }
            })
    }

    fn retire_login(&mut self) {
        self.active = None;
        self.auth = None;
        self.forget_devices();
    }

    #[cfg(any(test, feature = "sample"))]
    pub(crate) fn apply_personal_example(&mut self) {
        self.personal
            .practice
            .apply(&mut self.profile, &mut self.personal.display);
    }

    pub fn update_display_name(&mut self, new: &str) -> Result<()> {
        #[derive(Serialize)]
        struct Primary<'a> {
            username: &'a str,
            display_name: &'a str,
        }
        #[derive(Serialize)]
        struct Historical<'a> {
            username: &'a str,
        }
        let auth = self.personal_auth()?;
        validate_display_name(self.display_name().unwrap_or(""), new)?;
        let name = trim_name(new);
        let realm = auth.account.realm();
        let body = match realm {
            // UpdateSelf replaces the login field if omitted. Never accept
            // that field from an editable profile form.
            Realm::Xingmang => encode(&Primary {
                username: &self.profile.name,
                display_name: name,
            })?,
            Realm::Legacy => encode(&Historical { username: name })?,
        };
        let response = self.personal_call(Action::Name(body))?;
        let data = receipt(realm, &response, true)?;
        if realm == Realm::Legacy {
            #[derive(Deserialize)]
            struct Identity {
                id: u64,
            }
            let Some(id) = data.and_then(|raw| object::<Identity>(raw).map(|v| v.id)) else {
                return Err(Problem::Unconfirmed);
            };
            if auth.account.user_id() != id {
                self.retire_login();
                return Err(Failure::SessionLost.into());
            }
        }
        match self.refresh_profile() {
            Ok(()) if self.display_name() == Some(name) => Ok(()),
            Err(e @ (Failure::Restricted | Failure::SessionLost)) => Err(e.into()),
            _ => Err(Problem::ProfileRefresh),
        }
    }
}

fn object<'a, T: Deserialize<'a>>(data: &'a RawValue) -> Option<T> {
    if !data.get().starts_with('{') {
        return None;
    }
    serde_json::from_str(data.get()).ok()
}

fn receipt(realm: Realm, response: &Response, write: bool) -> Result<Option<&RawValue>> {
    #[derive(Deserialize)]
    struct Envelope<'a> {
        success: Option<bool>,
        #[serde(borrow)]
        code: Option<&'a RawValue>,
        #[serde(borrow)]
        data: Option<&'a RawValue>,
    }
    let unknown = if write {
        Problem::Unconfirmed
    } else {
        Problem::InvalidDevices
    };
    match response.status {
        200..=299 => (),
        401 => return Err(Failure::SessionLost.into()),
        403 => return Err(Failure::Restricted.into()),
        429 => return Err(Failure::RateLimited.into()),
        408 | 500..=599 if write => return Err(unknown),
        408 | 504 => return Err(Failure::Timeout.into()),
        400..=499 => return Err(Problem::Refused),
        _ => return Err(Failure::Network.into()),
    }
    let raw: &RawValue = serde_json::from_slice(&response.body).map_err(|_| unknown)?;
    let reply: Envelope<'_> = object(raw).ok_or(unknown)?;
    match (realm, reply.success, reply.code) {
        (Realm::Xingmang, Some(true), None) => Ok(reply.data),
        (Realm::Xingmang, Some(false), _) => Err(Problem::Refused),
        (Realm::Legacy, None, Some(code)) => match serde_json::from_str::<i64>(code.get()) {
            Ok(0) => Ok(reply.data),
            Ok(_) => Err(Problem::Refused),
            Err(_) => Err(unknown),
        },
        _ => Err(unknown),
    }
}
