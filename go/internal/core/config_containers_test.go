// fork: Tests for [[containers.mounts]] configuration.
// Port of default_container_mounts_load_from_toml from fork's mj-core/src/config/tests.rs.

package core

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestDefaultContainerMountsLoadFromTOML(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, "config.toml")
	contents := fmt.Sprintf("version = %d\n"+
		"[[containers.mounts]]\n"+
		"source = \"/home/me/mjolnir/away\"\n"+
		"destination = \"/etc/agent-face/away\"\n"+
		"[[containers.mounts]]\n"+
		"source = \"/srv/scratch\"\n"+
		"destination = \"/scratch\"\n"+
		"access = \"rw\"\n", ConfigVersion)
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}

	config, err := ConfigLoadFrom(path)
	if err != nil {
		t.Fatalf("ConfigLoadFrom failed: %v", err)
	}
	want := []AdditionalMount{
		{
			Source:      "/home/me/mjolnir/away",
			Destination: "/etc/agent-face/away",
			Access:      MountAccessRo,
		},
		{
			Source:      "/srv/scratch",
			Destination: "/scratch",
			Access:      MountAccessRw,
		},
	}
	if got := config.Containers.DefaultMounts(); !reflect.DeepEqual(got, want) {
		t.Fatalf("DefaultMounts() = %+v, want %+v", got, want)
	}
	if err := config.SaveTo(path); err != nil {
		t.Fatalf("SaveTo failed: %v", err)
	}
	reloaded, err := ConfigLoadFrom(path)
	if err != nil {
		t.Fatalf("ConfigLoadFrom after SaveTo failed: %v", err)
	}
	if !reflect.DeepEqual(reloaded.Containers, config.Containers) {
		t.Fatalf("reloaded Containers = %+v, want %+v", reloaded.Containers, config.Containers)
	}

	// Relative / tilde source path is refused with a [containers] mounts message.
	badSource := fmt.Sprintf("version = %d\n"+
		"[[containers.mounts]]\n"+
		"source = \"~/away\"\n"+
		"destination = \"/etc/agent-face/away\"\n", ConfigVersion)
	if err := os.WriteFile(path, []byte(badSource), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = ConfigLoadFrom(path)
	if err == nil {
		t.Fatal("expected tilde source to be refused")
	}
	if !strings.Contains(err.Error(), "[containers] mounts") {
		t.Fatalf("error %q should mention [containers] mounts", err)
	}

	// Duplicate destination is refused.
	dupDest := fmt.Sprintf("version = %d\n"+
		"[[containers.mounts]]\n"+
		"source = \"/a\"\n"+
		"destination = \"/mnt/same\"\n"+
		"[[containers.mounts]]\n"+
		"source = \"/b\"\n"+
		"destination = \"/mnt/same\"\n", ConfigVersion)
	if err := os.WriteFile(path, []byte(dupDest), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ConfigLoadFrom(path); err == nil {
		t.Fatal("expected duplicate destination to be refused")
	}

	// Unknown access mode is refused.
	badAccess := fmt.Sprintf("version = %d\n"+
		"[[containers.mounts]]\n"+
		"source = \"/a\"\n"+
		"destination = \"/mnt/a\"\n"+
		"access = \"bogus\"\n", ConfigVersion)
	if err := os.WriteFile(path, []byte(badAccess), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ConfigLoadFrom(path); err == nil {
		t.Fatal("expected unknown access mode to be refused")
	}

	// Unknown key inside [[containers.mounts]] is refused.
	badKey := fmt.Sprintf("version = %d\n"+
		"[[containers.mounts]]\n"+
		"source = \"/a\"\n"+
		"destination = \"/mnt/a\"\n"+
		"extra_bogus = true\n", ConfigVersion)
	if err := os.WriteFile(path, []byte(badKey), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ConfigLoadFrom(path); err == nil {
		t.Fatal("expected unknown key in [[containers.mounts]] to be refused")
	}
}

func TestValidateAdditionalMountsRejectsOptionInjectionAndTraversal(t *testing.T) {
	// Plain absolute paths (including spaces and dots in filenames) remain valid.
	valid := []AdditionalMount{
		{Source: "/home/me/mjolnir/away", Destination: "/etc/agent-face/away", Access: MountAccessRo},
		{Source: "/srv/my data/v1.2", Destination: "/mnt/my data/v1.2", Access: MountAccessRw},
	}
	if err := ValidateAdditionalMounts(valid); err != nil {
		t.Fatalf("expected valid mounts to pass, got: %v", err)
	}

	badSources := []string{
		"/tmp/a:rw",
		"/tmp/a,readonly=false",
		"/tmp/a\n/etc",
		"/tmp/a\r/etc",
		"/tmp/a\x00/etc",
		"/tmp/a\t/etc",
		"/tmp/a\x7f/etc",
		"/tmp/safe/../etc",
		"/../etc",
	}
	for _, src := range badSources {
		err := ValidateAdditionalMounts([]AdditionalMount{
			{Source: src, Destination: "/mnt/data", Access: MountAccessRo},
		})
		if err == nil {
			t.Errorf("expected bad source %q to be refused", src)
		}
	}

	badDestinations := []string{
		"/mnt/a:rw",
		"/mnt/a,readonly=false",
		"/mnt/a\n/etc",
		"/mnt/a\r/etc",
		"/mnt/a\x00/etc",
		"/mnt/a\t/etc",
		"/mnt/a\x7f/etc",
		"/mnt/safe/../etc",
	}
	for _, dst := range badDestinations {
		err := ValidateAdditionalMounts([]AdditionalMount{
			{Source: "/srv/data", Destination: dst, Access: MountAccessRo},
		})
		if err == nil {
			t.Errorf("expected bad destination %q to be refused", dst)
		}
	}

	// ConfigLoadFrom also rejects option injection via [[containers.mounts]].
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.toml")
	injected := fmt.Sprintf("version = %d\n"+
		"[[containers.mounts]]\n"+
		"source = \"/srv/data:rw\"\n"+
		"destination = \"/etc/agent-face/away\"\n", ConfigVersion)
	if err := os.WriteFile(cfgPath, []byte(injected), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ConfigLoadFrom(cfgPath); err == nil {
		t.Fatal("expected colon-injected [[containers.mounts]] source to be refused")
	}
}
