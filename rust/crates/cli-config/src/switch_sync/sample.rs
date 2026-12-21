use super::{
    Failure, Host, Profile, ReadBack, Running, Scope, Source, Status, Target, Tool, profile::Pin,
};
use std::cell::Cell;

/// A deliberately isolated exercise. No file paths, service, launch handle,
/// account credentials or installation discovery exist in this host.
pub struct SampleHost {
    scope: Scope,
    claude: Cell<Scope>,
}

impl SampleHost {
    pub fn new(scope: Scope) -> Self {
        Self {
            scope,
            claude: Cell::new(scope),
        }
    }

    pub fn switch_to(&mut self, new_scope: Scope) {
        self.scope = new_scope;
    }
}

impl Host for SampleHost {
    fn scope(&self) -> Option<Scope> {
        Some(self.scope)
    }

    fn installed(&self, tool: Tool) -> Status {
        if crate::TOOLS.contains(&tool) {
            Status::Verified
        } else {
            Status::NotInstalled
        }
    }

    fn profile(&self, tool: Tool, previous: Scope) -> Result<Profile, Failure> {
        let (source, revision) = match tool {
            Tool::Claude if self.claude.get() == previous => (
                Source::Managed(previous.account),
                self.claude.get().generation,
            ),
            Tool::Claude => (Source::Unknown, self.claude.get().generation),
            Tool::Codex => (Source::Manual, 1),
            Tool::Grok => (Source::Official, 1),
            _ => return Err(Failure::Unavailable),
        };
        Ok(Profile {
            tool,
            source,
            model: crate::default_model(tool).ok().map(str::to_owned),
            base: None,
            pin: Pin::Sample(revision),
        })
    }

    fn apply(&self, target: Target) -> Result<ReadBack, Failure> {
        if target.scope() != self.scope {
            return Err(Failure::AccountChanged);
        }
        if target.tool() != Tool::Claude {
            // Explicitly selecting the manual fixture exercises partial failure.
            return Err(Failure::Credential);
        }
        if target.profile.pin != Pin::Sample(self.claude.get().generation) {
            return Err(Failure::Changed);
        }
        self.claude.set(self.scope);
        let after = self.profile(Tool::Claude, self.scope)?;
        if after.source != Source::Managed(self.scope.account) {
            return Err(Failure::ReadBack);
        }
        Ok(ReadBack::confirmed(Tool::Claude, self.scope, after.pin))
    }

    fn running(&self, tool: Tool) -> Running {
        if tool == Tool::Claude {
            Running::Open
        } else {
            Running::Closed
        }
    }
}
