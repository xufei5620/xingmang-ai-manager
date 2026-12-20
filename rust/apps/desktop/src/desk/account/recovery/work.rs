//! Recovery work travels through the same generation and busy guards as
//! ordinary login. A late response owns its secrets and drops them unopened.
use super::{
    Client, Error, Failure, Outcome, RecoveryMail, Secret, Session, TemporaryPassword, Ticket,
};

pub(in crate::desk::account) enum Job {
    Mail(Ticket, Secret),
    Reset(Ticket, RecoveryMail, Secret),
    Login(TemporaryPassword, Option<(Secret, Secret)>, bool),
    Verify(TemporaryPassword, Secret, bool),
    Continue(Session),
}

pub(in crate::desk::account) enum Completion {
    Mail(Ticket, Secret, Result<RecoveryMail, Failure>),
    Reset(Ticket, RecoveryMail, Result<TemporaryPassword, Error>),
    Login(TemporaryPassword, Result<Outcome, Failure>),
    Continue(Session, Result<(), Failure>),
}

impl Job {
    pub(in crate::desk::account) fn perform(self, client: &Client) -> Box<Completion> {
        Box::new(match self {
            Self::Mail(ticket, address) => {
                let reply = client.send_recovery_email(&address);
                Completion::Mail(ticket, address, reply)
            }
            Self::Reset(ticket, mut mail, token) => {
                let reply = mail.reset(&token);
                Completion::Reset(ticket, mail, reply)
            }
            Self::Login(mut temp, chosen, agreed) => {
                let choice = chosen.as_ref().map(|(p, q)| (p.as_str(), q.as_str()));
                let reply = temp.login(choice, agreed);
                Completion::Login(temp, reply)
            }
            Self::Verify(mut temp, code, backup) => {
                let reply = temp.verify(&code, backup);
                Completion::Login(temp, reply)
            }
            Self::Continue(mut session) => {
                let reply = session.refresh_profile();
                Completion::Continue(session, reply)
            }
        })
    }
}
