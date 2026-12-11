// fork: Writing Git configuration files: the same rendering for every file
// Mjolnir writes for Git (a session's own configuration, the credential
// helpers a controller installs beside a worker), so quoting rules live once.
// Port of fork's mj-core/src/git_config_file.rs.

package core

import (
	"fmt"
	"strings"
	"unicode"
)

// GitConfigEntry is one `section.subsection.key` setting and its value.
type GitConfigEntry struct {
	Key   string
	Value string
}

// RenderGitConfig renders entries as a Git configuration file. Keys arrive in
// the `section.subsection.key` form `GIT_CONFIG_KEY_*` and `git -c` accept.
func RenderGitConfig(entries []GitConfigEntry) (string, error) {
	var text strings.Builder
	text.WriteString("# Written by Mjolnir for this session; edits are overwritten.\n")
	openSection, open := "", false
	for _, entry := range entries {
		section, name, err := SplitGitConfigKey(entry.Key)
		if err != nil {
			return "", err
		}
		if !open || openSection != section {
			text.WriteString(section + "\n")
			openSection, open = section, true
		}
		quoted, err := QuoteGitConfigValue(entry.Value)
		if err != nil {
			return "", err
		}
		text.WriteString("\t" + name + " = " + quoted + "\n")
	}
	return text.String(), nil
}

// SplitGitConfigKey splits a configuration key into its rendered section
// header and its name.
func SplitGitConfigKey(key string) (header, name string, err error) {
	section, rest, found := strings.Cut(key, ".")
	if !found {
		return "", "", fmt.Errorf("Git configuration key %s names no section", RustDebugString(key))
	}
	var subsection *string
	name = rest
	if index := strings.LastIndex(rest, "."); index >= 0 {
		value := rest[:index]
		subsection, name = &value, rest[index+1:]
	}
	for _, part := range [...]struct{ text, label string }{{section, "section"}, {name, "name"}} {
		usable := part.text != ""
		for _, character := range part.text {
			if !gitConfigIsASCIIAlphanumeric(character) && character != '-' {
				usable = false
				break
			}
		}
		if !usable {
			return "", "", fmt.Errorf("Git configuration key %s has an unusable %s", RustDebugString(key), part.label)
		}
	}
	if subsection == nil {
		return "[" + section + "]", name, nil
	}
	// A subsection name keeps its own quoting rules: only a backslash and a
	// double quote are escapes, so no other character may be encoded.
	for _, character := range *subsection {
		if gitConfigIsControl(character) {
			return "", "", fmt.Errorf("Git configuration key %s has a control character %s in its subsection",
				RustDebugString(key), gitConfigDebugChar(character))
		}
	}
	return "[" + section + " \"" + EscapeGitConfigText(*subsection) + "\"]", name, nil
}

// QuoteGitConfigValue quotes a Git config value string.
func QuoteGitConfigValue(value string) (string, error) {
	var quoted strings.Builder
	quoted.Grow(len(value) + 2)
	quoted.WriteByte('"')
	for _, character := range value {
		switch {
		case character == '\\':
			quoted.WriteString(`\\`)
		case character == '"':
			quoted.WriteString(`\"`)
		case character == '\n':
			quoted.WriteString(`\n`)
		case character == '\t':
			quoted.WriteString(`\t`)
		case character == '\b':
			quoted.WriteString(`\b`)
		case gitConfigIsControl(character):
			// Git has no escape for any other control character.
			return "", fmt.Errorf("Git configuration value %s has a control character %s",
				RustDebugString(value), gitConfigDebugChar(character))
		default:
			quoted.WriteRune(character)
		}
	}
	quoted.WriteByte('"')
	return quoted.String(), nil
}

// EscapeGitConfigText escapes backslashes and double quotes in a Git config
// subsection header.
func EscapeGitConfigText(text string) string {
	text = strings.ReplaceAll(text, `\`, `\\`)
	return strings.ReplaceAll(text, `"`, `\"`)
}

func gitConfigIsASCIIAlphanumeric(character rune) bool {
	return (character >= 'a' && character <= 'z') ||
		(character >= 'A' && character <= 'Z') ||
		(character >= '0' && character <= '9')
}

// gitConfigIsControl is Rust's char::is_control: the Unicode Cc category.
func gitConfigIsControl(character rune) bool {
	return unicode.Is(unicode.Cc, character)
}

// gitConfigDebugChar formats a character as Rust's `{:?}` does for a char.
func gitConfigDebugChar(character rune) string {
	switch character {
	case '\t':
		return `'\t'`
	case '\r':
		return `'\r'`
	case '\n':
		return `'\n'`
	case '\\':
		return `'\\'`
	case '\'':
		return `'\''`
	case 0:
		return `'\0'`
	}
	if !unicode.IsGraphic(character) || unicode.In(character, unicode.Mn, unicode.Me) {
		return fmt.Sprintf(`'\u{%x}'`, character)
	}
	return "'" + string(character) + "'"
}
