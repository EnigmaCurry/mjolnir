//! Writing Git configuration files: the same rendering for every file
//! Mjolnir writes for Git (a session's own configuration, the credential
//! helpers a controller installs beside a worker), so quoting rules live once.

use anyhow::{Context, Result, bail};

/// Render entries as a Git configuration file. Keys arrive in the
/// `section.subsection.key` form `GIT_CONFIG_KEY_*` and `git -c` accept.
pub fn render_git_config(entries: &[(String, String)]) -> Result<String> {
    let mut text = String::from("# Written by Mjolnir for this session; edits are overwritten.\n");
    let mut open_section: Option<String> = None;
    for (key, value) in entries {
        let (section, name) = split_git_config_key(key)?;
        if open_section.as_deref() != Some(section.as_str()) {
            text.push_str(&section);
            text.push('\n');
            open_section = Some(section);
        }
        text.push('\t');
        text.push_str(&name);
        text.push_str(" = ");
        text.push_str(&quote_git_config_value(value)?);
        text.push('\n');
    }
    Ok(text)
}

/// Split a configuration key into its rendered section header and its name.
pub fn split_git_config_key(key: &str) -> Result<(String, String)> {
    let (section, rest) = key
        .split_once('.')
        .with_context(|| format!("Git configuration key {key:?} names no section"))?;
    let (subsection, name) = match rest.rsplit_once('.') {
        Some((subsection, name)) => (Some(subsection), name),
        None => (None, rest),
    };
    for (part, label) in [(section, "section"), (name, "name")] {
        if part.is_empty()
            || !part
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || character == '-')
        {
            bail!("Git configuration key {key:?} has an unusable {label}");
        }
    }
    let header = match subsection {
        // A subsection name keeps its own quoting rules: only a backslash and
        // a double quote are escapes, so no other character may be encoded.
        Some(subsection) => {
            if let Some(control) = subsection.chars().find(|character| character.is_control()) {
                bail!(
                    "Git configuration key {key:?} has a control character {control:?} in its subsection"
                );
            }
            format!("[{section} \"{}\"]", escape_git_config_text(subsection))
        }
        None => format!("[{section}]"),
    };
    Ok((header, name.to_owned()))
}

pub fn quote_git_config_value(value: &str) -> Result<String> {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('"');
    for character in value.chars() {
        match character {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            '\n' => quoted.push_str("\\n"),
            '\t' => quoted.push_str("\\t"),
            '\u{8}' => quoted.push_str("\\b"),
            // Git has no escape for any other control character.
            control if control.is_control() => {
                bail!("Git configuration value {value:?} has a control character {control:?}")
            }
            plain => quoted.push(plain),
        }
    }
    quoted.push('"');
    Ok(quoted)
}

pub fn escape_git_config_text(text: &str) -> String {
    text.replace('\\', "\\\\").replace('"', "\\\"")
}
