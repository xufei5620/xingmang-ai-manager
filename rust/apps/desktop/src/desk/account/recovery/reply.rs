use super::*;

impl Desk {
    pub(in crate::desk::account) fn finish_recovery(
        &mut self,
        reply: Completion,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), Failure> {
        let a = &mut self.account;
        if a.page != Screen::Recovery || a.realm != Realm::Xingmang || a.session.is_some() {
            return Err(Failure::Stale);
        }
        let now = a.now();
        match reply {
            Completion::Mail(ticket, address, reply) => {
                let status = reply.as_ref().map(|_| ()).map_err(|reason| *reason);
                if let Err(reason) = a.mail.reply(MailPurpose::Recovery, ticket, status, now) {
                    if reason == Failure::MailRejected {
                        a.notice = Some("重置邮件未能发送，请核对注册邮箱后重试。");
                        return Ok(());
                    }
                    return Err(reason);
                }
                let resend = a.recovery.stage == Stage::Code;
                a.recovery.discard_edits(w, cx);
                a.recovery.mail = Some(reply?);
                a.recovery.address = address;
                a.recovery.stage = Stage::Code;
                a.watch_recovery(w, cx);
                a.notice = if !a.online {
                    Some("离线练习使用示例重置码，没有发送邮件。")
                } else if resend {
                    Some("已重新请求重置邮件，请查看最新一封。")
                } else {
                    None
                };
            }
            Completion::Reset(ticket, mail, reply) => {
                let status = reply
                    .as_ref()
                    .map(|_| ())
                    .map_err(|reason| reason.failure());
                let receipt = a.mail.reset_reply(ticket, status);
                if receipt == Err(Failure::Stale) {
                    return Err(Failure::Stale);
                }
                match reply {
                    Ok(temp) => {
                        receipt?;
                        a.recovery.timer = None;
                        a.recovery.temp = Some(temp);
                        a.recovery.stage = Stage::Password;
                    }
                    Err(error) => {
                        if error == Error::Unconfirmed {
                            a.mail.restart_recovery();
                            a.recovery.edit_address(w, cx);
                        } else {
                            a.recovery.mail = Some(mail);
                        }
                        a.notice = Some(error.message());
                    }
                }
            }
            Completion::Login(temp, reply) => a.recovery_login_reply(temp, reply, w, cx)?,
            Completion::Continue(session, result) => {
                if result.is_ok() && !session.expired() && a.matches_recovered(&session) {
                    a.finish_recovered(session, true, w, cx)?;
                } else {
                    a.recovery.stage = Stage::Temporary;
                    a.notice = Some("登录状态未能保持，请用临时密码重新登录。");
                }
            }
        }
        self.focus_recovery_input(w, cx);
        Ok(())
    }
}

impl Panel {
    fn matches_recovered(&self, session: &Session) -> bool {
        session.profile().account.realm() == self.realm
            && session.profile().email.as_deref().is_some_and(|email| {
                let Ok(address) = normalize_login_identifier(self.recovery.address()) else {
                    return false;
                };
                normalize_login_identifier(email).is_ok_and(|id| id == address)
            })
    }

    fn finish_recovered(
        &mut self,
        session: Session,
        temporary: bool,
        w: &mut Window,
        cx: &mut Context<Desk>,
    ) -> Result<(), Failure> {
        if session.expired() || !self.matches_recovered(&session) {
            self.return_to_login(None, w, cx);
            return Err(Failure::SessionLost);
        }
        if let Err(reason) = self.accept_recovered(session, w, cx) {
            // The host may reject an expired session or be unable to add a
            // record. Do not leave a spent factor or password form on screen.
            if self.page == Screen::Recovery {
                self.return_to_login(None, w, cx);
            }
            return Err(reason);
        }
        self.notice = Some(match (self.online, temporary) {
            (false, true) => "离线练习已用临时密码登录。正式登录后请及时修改密码。",
            (false, false) => "离线练习已完成，没有修改真实账号的密码。",
            (true, true) => "已使用临时密码登录，请及时修改密码。",
            (true, false) => "已设置新密码并登录。",
        });
        Ok(())
    }

    fn recovery_login_reply(
        &mut self,
        mut temp: TemporaryPassword,
        reply: Result<Outcome, Failure>,
        w: &mut Window,
        cx: &mut Context<Desk>,
    ) -> Result<(), Failure> {
        match reply {
            Ok(Outcome::Changed(session)) => return self.finish_recovered(session, false, w, cx),
            Ok(Outcome::Temporary(session)) => return self.finish_recovered(session, true, w, cx),
            Ok(Outcome::Factor) => {
                self.recovery.stage = Stage::Factor;
                self.recovery.backup = false;
                self.recovery.discard_edits(w, cx);
            }
            Ok(Outcome::Refused { session, reason }) => {
                self.recovery.stage = if session.is_some() {
                    Stage::SignedIn
                } else {
                    Stage::Temporary
                };
                self.recovery.signed_in = session;
                self.notice = Some(match reason {
                    Failure::WebsiteRequired => {
                        "此账号需要额外验证，请登录后前往账号官网修改密码。"
                    }
                    Failure::RateLimited => "操作过于频繁，新密码未能设置。请先保管好临时密码。",
                    _ if self.recovery.stage == Stage::SignedIn => {
                        "新密码未能设置，仍可使用临时密码。请先保管好临时密码，再继续。"
                    }
                    _ => "新密码未能设置，请用临时密码登录。",
                });
            }
            Ok(result @ (Outcome::Unconfirmed | Outcome::ChangedSignInAgain)) => {
                self.return_to_login(temp.take_login_password(), w, cx);
                self.notice = Some(if matches!(result, Outcome::Unconfirmed) {
                    "未能确认改密结果，请先用刚才填写的新密码尝试登录。"
                } else {
                    "密码已修改，登录状态未能保持。请用新密码重新登录。"
                });
                return Ok(());
            }
            Err(reason) if self.recovery.stage == Stage::Factor => {
                if !temp.factor_pending() {
                    self.recovery.backup = false;
                    self.recovery.stage = self.recovery.factor_from;
                }
                self.notice = Some(if reason == Failure::FactorExpired {
                    "两步验证已超时，请重新提交。"
                } else {
                    reason.message()
                });
            }
            Err(reason) if self.recovery.stage == Stage::Temporary => {
                self.return_to_login(Some(Secret::new(temp.reveal().to_owned())), w, cx);
                self.notice = Some(reason.message());
                return Ok(());
            }
            Err(reason) => {
                self.recovery.stage = Stage::Temporary;
                self.notice = Some(reason.message());
            }
        }
        self.recovery.temp = Some(temp);
        Ok(())
    }
}
