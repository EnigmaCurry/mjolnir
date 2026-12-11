// fork: Settings for every session container: `[containers]` in config.toml.
// Port of fork's mj-core/src/config/containers.rs.

package core

import (
	"encoding/json"
	"fmt"
	"slices"
)

// ContainersConfig is the `[containers]` table, which applies to every Podman,
// Docker and Apple container session, on this computer and over SSH.
//
// Default mounts are added whenever a container is created, after the
// session's own attached directories, so an edit here reaches every session
// at its next new container. They are never written into a session's own
// attachments.
type ContainersConfig struct {
	Mounts []DefaultMount `json:"mounts,omitempty" toml:"mounts,omitempty"`
}

// DefaultMount is one directory every container gets.
type DefaultMount struct {
	Source      string      `json:"source" toml:"source"`
	Destination string      `json:"destination" toml:"destination"`
	Access      MountAccess `json:"access,omitempty" toml:"access,omitempty"`
}

func (m DefaultMount) effectiveAccess() MountAccess {
	if m.Access == "" {
		return MountAccessRo
	}
	return m.Access
}

func (m DefaultMount) MarshalJSON() ([]byte, error) {
	var object serdeObject
	object.field("source", m.Source)
	object.field("destination", m.Destination)
	access := m.effectiveAccess()
	object.fieldUnless(access == MountAccessRo, "access", access)
	return object.finish()
}

func (m *DefaultMount) UnmarshalJSON(data []byte) error {
	fields, err := decodeObject(data)
	if err != nil {
		return err
	}
	if _, ok := fields["source"]; !ok {
		return missingField("source")
	}
	if _, ok := fields["destination"]; !ok {
		return missingField("destination")
	}
	type plain DefaultMount
	value := plain{Access: MountAccessRo}
	if err := json.Unmarshal(data, &value); err != nil {
		return err
	}
	if !slices.Contains(MountAccessAll[:], value.Access) {
		return fmt.Errorf("unknown mount access %q; expected one of ro, cow, rw", value.Access)
	}
	*m = DefaultMount(value)
	return nil
}

func (c ContainersConfig) MarshalJSON() ([]byte, error) {
	var object serdeObject
	object.fieldUnless(len(c.Mounts) == 0, "mounts", c.Mounts)
	return object.finish()
}

func (c *ContainersConfig) UnmarshalJSON(data []byte) error {
	type plain ContainersConfig
	var value plain
	if err := json.Unmarshal(data, &value); err != nil {
		return err
	}
	*c = ContainersConfig(value)
	return nil
}

// IsDefault reports whether no container defaults are configured.
func (c ContainersConfig) IsDefault() bool {
	return len(c.Mounts) == 0
}

// DefaultMounts returns the configured default mounts in the shape a container
// is created with.
func (c ContainersConfig) DefaultMounts() []AdditionalMount {
	mounts := make([]AdditionalMount, len(c.Mounts))
	for i, mount := range c.Mounts {
		mounts[i] = AdditionalMount{
			Source:      mount.Source,
			Destination: mount.Destination,
			Access:      mount.effectiveAccess(),
		}
	}
	return mounts
}

// Validate checks every configured default mount.
func (c ContainersConfig) Validate() error {
	if err := ValidateAdditionalMounts(c.DefaultMounts()); err != nil {
		return fmt.Errorf("invalid [containers] mounts: %w", err)
	}
	return nil
}
