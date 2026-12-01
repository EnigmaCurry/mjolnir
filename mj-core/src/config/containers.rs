//! Settings for every session container: `[containers]` in config.toml.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

use crate::targets::{AdditionalMount, MountAccess};

/// The `[containers]` table applies to every Podman, Docker and Apple
/// container session, on this computer and over SSH.
///
/// ```toml
/// [[containers.mounts]]
/// source = "/home/me/mjolnir/away"       # a directory on the container host
/// destination = "/etc/agent-face/away"   # where the container sees it
/// access = "ro"                          # "ro" (default), "cow" or "rw"
/// ```
///
/// Default mounts are added whenever a container is created, after the
/// session's own attached directories, so an edit here reaches every session
/// at its next new container. They are never written into a session's own
/// attachments.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ContainersConfig {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub mounts: Vec<DefaultMount>,
}

/// One directory every container gets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DefaultMount {
    pub source: PathBuf,
    pub destination: PathBuf,
    /// Read-only unless the configuration says otherwise, as in the session
    /// wizard.
    #[serde(default = "read_only", skip_serializing_if = "is_read_only")]
    pub access: MountAccess,
}

fn read_only() -> MountAccess {
    MountAccess::Ro
}

fn is_read_only(access: &MountAccess) -> bool {
    *access == MountAccess::Ro
}

impl ContainersConfig {
    /// The default mounts in the shape a container is created with.
    pub fn default_mounts(&self) -> Vec<AdditionalMount> {
        self.mounts
            .iter()
            .map(|mount| AdditionalMount {
                source: mount.source.clone(),
                destination: mount.destination.clone(),
                access: mount.access,
            })
            .collect()
    }

    pub(super) fn validate(&self) -> Result<()> {
        crate::targets::validate_additional_mounts(&self.default_mounts())
            .context("invalid [containers] mounts")
    }

    pub(super) fn is_default(&self) -> bool {
        self == &Self::default()
    }
}
