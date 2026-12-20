use super::*;

pub(super) enum Target {
    One(Device),
    Others,
}

pub(super) enum Request {
    Display(String),
    Reload,
    Password([Secret; 3]),
    Devices,
    Remove(Target),
}

impl Request {
    pub(super) fn label(&self) -> &'static str {
        match self {
            Self::Display(_) => "正在保存显示名称…",
            Self::Reload => "正在核对最新资料…",
            Self::Password(_) => "正在修改密码，请稍候…",
            Self::Devices => "正在读取登录设备…",
            Self::Remove(_) => "正在下线所选设备…",
        }
    }
}

pub(in crate::desk::account) struct Job {
    pub(super) session: Session,
    pub(super) request: Request,
}

pub(in crate::desk::account) struct Completion {
    pub(super) session: Session,
    pub(super) reply: Reply,
}

pub(super) enum Reply {
    Lost,
    Display(Result<(), Problem>),
    Reload(Result<(), Failure>),
    Password(Result<PasswordChange, Problem>),
    Devices(Result<Vec<Device>, Problem>),
    Removed {
        result: Result<u64, Problem>,
        refreshed: Option<Result<Vec<Device>, Problem>>,
    },
}

impl Job {
    pub(in crate::desk::account) fn perform(self) -> Box<Completion> {
        let Self {
            mut session,
            request,
        } = self;
        let reply = if session.expired() {
            Reply::Lost
        } else {
            match request {
                Request::Display(name) => Reply::Display(session.update_display_name(&name)),
                Request::Reload => Reply::Reload(session.refresh_profile()),
                Request::Password([old, new, confirm]) => {
                    Reply::Password(session.change_password(&old, &new, &confirm))
                }
                Request::Devices => Reply::Devices(session.devices()),
                Request::Remove(target) => {
                    let result = match target {
                        Target::One(row) => session.revoke_device(&row),
                        Target::Others => session.revoke_other_devices(),
                    };
                    // A write receipt may be missing. Read once, never retry
                    // the write or reuse a selection from the earlier list.
                    let refreshed = (!session.expired()
                        && matches!(result, Ok(_) | Err(Problem::Unconfirmed)))
                    .then(|| session.devices());
                    Reply::Removed { result, refreshed }
                }
            }
        };
        Box::new(Completion { session, reply })
    }
}
