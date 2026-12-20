use super::*;
use work::Reply;

impl Reply {
    fn session_lost(&self) -> bool {
        // A device read takes &Session. The service can report logout before
        // the local expiry clock or profile watch has observed it.
        use Failure::SessionLost;
        use Problem::Service;
        matches!(
            self,
            Self::Lost
                | Self::Reload(Err(SessionLost))
                | Self::Display(Err(Service(SessionLost)))
                | Self::Password(Err(Service(SessionLost)))
                | Self::Devices(Err(Service(SessionLost)))
                | Self::Removed {
                    result: Err(Service(SessionLost)),
                    ..
                }
                | Self::Removed {
                    refreshed: Some(Err(Service(SessionLost))),
                    ..
                }
        )
    }
}

fn password_exit(reply: &Reply, online: bool) -> Option<&'static str> {
    match reply {
        Reply::Password(Ok(PasswordChange::SignInAgain)) => Some(if online {
            "密码已修改，请使用新密码重新登录。"
        } else {
            "改密练习已完成，请重新登录示例账号。"
        }),
        Reply::Password(Err(Problem::PasswordUnconfirmed)) => {
            Some(Problem::PasswordUnconfirmed.message())
        }
        _ => None,
    }
}

impl From<Result<Vec<Device>, Problem>> for Devices {
    fn from(value: Result<Vec<Device>, Problem>) -> Self {
        match value {
            Ok(list) => Self::Ready(list),
            Err(reason) => Self::Failed(reason),
        }
    }
}

impl Desk {
    pub(in crate::desk::account) fn finish_personal(
        &mut self,
        completion: Completion,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        if a.page != Screen::Personal || a.session.is_some() || a.personal.loading.take().is_none()
        {
            return Err(Failure::Stale);
        }
        let Completion { session, reply } = completion;
        let owner = session.profile().account;
        if a.personal.owner != Some(owner) || owner.realm() != a.realm {
            a.expire_personal(Failure::SessionLost.message(), w, cx);
            return Ok(());
        }
        // A legacy success and an uncertain write both retire the login.
        // Preserve this exact receipt before the generic expiry path runs.
        if let Some(message) = password_exit(&reply, a.online) {
            a.expire_personal(message, w, cx);
            return Ok(());
        }
        if session.expired() || reply.session_lost() {
            let message = if matches!(reply, Reply::Password(Ok(PasswordChange::Renewed))) {
                "密码已修改，登录状态已过期，请使用新密码重新登录。"
            } else {
                Failure::SessionLost.message()
            };
            a.expire_personal(message, w, cx);
            return Ok(());
        }
        if matches!(reply, Reply::Password(Ok(PasswordChange::Renewed))) {
            // The replacement credential may have a different lifetime.
            if a.install_personal_session(session, w, cx).is_err() {
                // The host already retired the old login and cleared the form.
                a.notice = Some("密码已修改，本机登录状态未能保持，请使用新密码重新登录。");
            } else {
                a.notice = Some(if a.online {
                    "密码已修改。本机保持登录，其他设备需要重新登录。"
                } else {
                    "改密练习已完成，本机示例账号保持登录，其他示例设备已下线。"
                });
            }
            return Ok(());
        }
        a.session = Some(session);
        match reply {
            Reply::Display(Ok(())) => {
                a.personal_back();
                a.notice = Some(if a.online {
                    "资料已保存。"
                } else {
                    "本次登录的示例显示名称已更新。"
                });
            }
            Reply::Display(Err(reason @ (Problem::ProfileRefresh | Problem::Unconfirmed))) => {
                if let Form::Display { reload, .. } = &mut a.personal.form {
                    *reload = Some(reason);
                }
            }
            Reply::Display(Err(reason)) | Reply::Password(Err(reason)) => {
                a.notice = Some(reason.message());
                if a.editable() {
                    a.personal.form.focus(w, cx);
                }
            }
            Reply::Reload(result) => {
                result?;
                let session = a.session.as_ref().ok_or(Failure::SessionLost)?;
                let form = Form::display(session, w, cx);
                a.personal.edit(form, a.editable(), w, cx);
                a.notice = Some("已重新读取资料，请核对显示名称。");
            }
            Reply::Devices(rows) => a.personal.devices = rows.into(),
            Reply::Removed { result, refreshed } => {
                if let Some(list) = refreshed {
                    a.personal.devices = list.into();
                    a.notice = Some(match result {
                        Ok(0) => "没有其他设备需要下线。",
                        Ok(_) => {
                            if a.online {
                                "已下线所选设备，本机保持登录。"
                            } else {
                                "已下线所选示例设备。"
                            }
                        }
                        Err(reason) => reason.message(),
                    });
                } else {
                    a.personal.devices =
                        Devices::Failed(result.err().unwrap_or(Problem::InvalidDevices));
                }
            }
            Reply::Lost | Reply::Password(Ok(_)) => return Err(Failure::Stale),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_explicit_session_loss_overrides_a_live_local_device_snapshot() {
        let lost = Problem::Service(Failure::SessionLost);
        assert!(Reply::Devices(Err(lost)).session_lost());
        assert!(
            Reply::Removed {
                result: Ok(1),
                refreshed: Some(Err(lost))
            }
            .session_lost()
        );
        assert!(
            Reply::Removed {
                result: Err(lost),
                refreshed: None
            }
            .session_lost()
        );
        assert!(!Reply::Devices(Err(Problem::Service(Failure::Network))).session_lost());
        assert!(!Reply::Display(Err(Problem::ProfileRefresh)).session_lost());
    }

    #[test]
    fn expired_password_receipts_keep_their_specific_guidance() {
        assert_eq!(
            password_exit(&Reply::Password(Err(Problem::PasswordUnconfirmed)), true),
            Some(Problem::PasswordUnconfirmed.message())
        );
        assert!(
            password_exit(&Reply::Password(Ok(PasswordChange::SignInAgain)), true)
                .is_some_and(|m| m.contains("新密码重新登录"))
        );
        assert!(password_exit(&Reply::Password(Err(Problem::IncorrectPassword)), true).is_none());
        assert!(password_exit(&Reply::Password(Ok(PasswordChange::Renewed)), true).is_none());
    }
}
