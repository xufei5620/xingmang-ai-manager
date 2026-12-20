//! Capacity decisions adapted from AGY's project_limits.rs. Calls run under
//! the account lock, so the complete on-disk count already includes every
//! preceding commit. There is no second queue of in-flight reservations.

use super::{ProjectError, Result};

pub const MAX_ACTIVE_PROJECTS: usize = 100;
pub const MAX_TOTAL_PROJECTS: usize = 500;

#[derive(Debug, Clone, Copy, Default, Eq, PartialEq)]
pub struct ProjectCounts {
    pub active: usize,
    pub archived: usize,
}

impl ProjectCounts {
    pub const fn total(self) -> Option<usize> {
        self.active.checked_add(self.archived)
    }

    pub fn check_create(self) -> Result<()> {
        if self.total().ok_or(ProjectError::InvalidRecord)? >= MAX_TOTAL_PROJECTS {
            return Err(ProjectError::TotalLimit);
        }
        self.check_restore()
    }

    // Restoring an existing project never consumes another total slot.
    pub fn check_restore(self) -> Result<()> {
        if self.active >= MAX_ACTIVE_PROJECTS {
            return Err(ProjectError::ActiveLimit);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_does_not_release_total_quota_but_frees_active_slot() {
        let full = ProjectCounts {
            active: 100,
            archived: 400,
        };
        assert_eq!(full.total(), Some(500));
        assert_eq!(full.check_create(), Err(ProjectError::TotalLimit));
        assert_eq!(full.check_restore(), Err(ProjectError::ActiveLimit));
        let archived = ProjectCounts {
            active: 99,
            archived: 401,
        };
        assert_eq!(archived.check_create(), Err(ProjectError::TotalLimit));
        assert_eq!(archived.check_restore(), Ok(()));
    }

    #[test]
    fn create_priority_and_historical_over_quota_consistency() {
        for (active, archived, error) in [
            (100, 50, ProjectError::ActiveLimit),
            (50, 450, ProjectError::TotalLimit),
            (50, 500, ProjectError::TotalLimit),
            (120, 450, ProjectError::TotalLimit),
            (usize::MAX, 1, ProjectError::InvalidRecord),
        ] {
            let counts = ProjectCounts { active, archived };
            assert_eq!(counts.check_create(), Err(error));
            assert_eq!(counts.check_restore().is_ok(), active < 100);
        }
    }
}
