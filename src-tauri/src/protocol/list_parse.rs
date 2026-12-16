use jiff::Timestamp;
use jiff::civil::{Date, DateTime};
use jiff::tz::Offset;
use std::sync::OnceLock;

pub struct RawEntry {
    pub name: String,
    pub is_directory: bool,
    /// A symbolic link, whose target LIST and MLSD do not say the kind of.
    pub is_symlink: bool,
    pub size: u64,
    pub modified_at: Option<Timestamp>,
    pub permissions: Option<String>,
    pub owner: Option<String>,
    pub group: Option<String>,
}

fn posix_re() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(
            r#"^([\-ld])([\-rwxsStT]{9})[.@+]?\s+(\d+)\s+([^ ]+)\s+([^ ]+)\s+(\d+)\s+([^ ]+\s+\d{1,2}\s+(?:\d{1,2}:\d{1,2}|\d{4})) (.+)$"#,
        )
        .unwrap()
    })
}

/// IIS puts every name in one column: one space after the size, ten after
/// `<DIR>`. Only that separator is taken, so a name's own leading spaces stay.
fn dos_re() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(
            r#"^(\d{2}-\d{2}-\d{2}\s+\d{2}:\d{2}\s*[AP]M)\s+(?:(<DIR>)(?: {10}| )|([\d,]+) )(.+)$"#,
        )
        .unwrap()
    })
}

fn permissions_string(raw9: &str) -> Option<String> {
    if raw9.len() != 9 || !raw9.is_ascii() {
        return None;
    }
    let mut permissions = String::with_capacity(9);
    for triplet in raw9.as_bytes().as_chunks::<3>().0 {
        permissions.push(if triplet[0] == b'r' { 'r' } else { '-' });
        permissions.push(if triplet[1] == b'w' { 'w' } else { '-' });
        permissions.push(if matches!(triplet[2], b'x' | b's' | b't') {
            'x'
        } else {
            '-'
        });
    }
    Some(permissions)
}

fn resolve_ambiguous_date(token: &str, now: Timestamp) -> Option<Timestamp> {
    if let Ok(date) = Date::strptime("%b %d %Y", token) {
        return Offset::UTC.to_timestamp(date.at(0, 0, 0, 0)).ok();
    }
    let this_year = Offset::UTC.to_datetime(now).year();
    let with_year = format!("{token} {this_year}");
    let mut parsed = DateTime::strptime("%b %d %H:%M %Y", &with_year).ok()?;
    let as_utc = Offset::UTC.to_timestamp(parsed).ok()?;
    if as_utc.as_second() - now.as_second() > 180 * 24 * 3600 {
        let with_prev_year = format!("{token} {}", this_year - 1);
        parsed = DateTime::strptime("%b %d %H:%M %Y", &with_prev_year).ok()?;
    }
    Offset::UTC.to_timestamp(parsed).ok()
}

fn parse_dos_datetime(token: &str) -> Option<Timestamp> {
    let parsed = DateTime::strptime("%m-%d-%y %I:%M%p", token)
        .or_else(|_| DateTime::strptime("%m-%d-%y %I:%M %p", token))
        .ok()?;
    Offset::UTC.to_timestamp(parsed).ok()
}

pub fn parse_line(line: &str, now: Timestamp) -> Option<RawEntry> {
    if let Some(caps) = posix_re().captures(line) {
        let file_type = caps.get(1)?.as_str();
        let name_field = caps.get(8)?.as_str();
        let name = if file_type == "l" {
            name_field.split(" -> ").next().unwrap_or(name_field)
        } else {
            name_field
        }
        .to_string();
        return Some(RawEntry {
            name,
            is_directory: file_type == "d",
            is_symlink: file_type == "l",
            size: caps.get(6)?.as_str().parse().ok()?,
            modified_at: resolve_ambiguous_date(caps.get(7)?.as_str(), now),
            permissions: permissions_string(caps.get(2)?.as_str()),
            owner: Some(caps.get(4)?.as_str().to_string()),
            group: Some(caps.get(5)?.as_str().to_string()),
        });
    }
    if let Some(caps) = dos_re().captures(line) {
        let is_directory = caps.get(2).is_some();
        let size = if is_directory {
            0
        } else {
            caps.get(3)
                .map(|m| m.as_str().replace(',', ""))
                .and_then(|s| s.parse().ok())
                .unwrap_or(0)
        };
        return Some(RawEntry {
            name: caps.get(4)?.as_str().to_string(),
            is_directory,
            is_symlink: false,
            size,
            modified_at: parse_dos_datetime(caps.get(1)?.as_str()),
            permissions: None,
            owner: None,
            group: None,
        });
    }
    None
}

/// Reads one line of an MLSD listing (RFC 3659): `fact=value;...; name`.
/// Unlike LIST, whose output is whatever the server chooses to print, MLSD
/// names every entry in the folder, dot-files included. The folder itself and
/// its parent are listed too, and come back as `None`.
pub fn parse_mlsd_line(line: &str) -> Option<RawEntry> {
    // RFC 3659 terminates the fact list with `; ` before the pathname; fall
    // back to a plain space only when a server omits the trailing semicolon.
    let (facts, name) = if let Some(name) = line.strip_prefix(' ') {
        ("", name)
    } else {
        line.split_once("; ").or_else(|| line.split_once(' '))?
    };
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }
    let mut kind = None;
    let mut size = 0;
    let mut modified_at = None;
    let mut mode = None;
    let (mut owner_name, mut owner_id) = (None, None);
    let (mut group_name, mut group_id) = (None, None);
    for fact in facts.split(';') {
        let Some((key, value)) = fact.split_once('=') else {
            continue;
        };
        match key.to_ascii_lowercase().as_str() {
            "type" => kind = Some(value.to_ascii_lowercase()),
            "size" => size = value.parse().unwrap_or(0),
            "modify" => modified_at = parse_mlsd_time(value),
            "unix.mode" => mode = u32::from_str_radix(value, 8).ok(),
            "unix.ownername" | "unix.owner" => owner_name = Some(value.to_string()),
            "unix.uid" => owner_id = Some(value.to_string()),
            "unix.groupname" | "unix.group" => group_name = Some(value.to_string()),
            "unix.gid" => group_id = Some(value.to_string()),
            _ => {}
        }
    }
    let kind = kind?;
    let is_directory = match kind.as_str() {
        "cdir" | "pdir" => return None,
        "dir" => true,
        _ => false,
    };
    Some(RawEntry {
        name: name.to_string(),
        is_directory,
        // ProFTPD writes `OS.unix=symlink`, others `OS.unix=slink:target`.
        is_symlink: kind.starts_with("os.unix=symlink") || kind.starts_with("os.unix=slink"),
        size: if is_directory { 0 } else { size },
        modified_at,
        permissions: mode.map(mode_string),
        owner: owner_name.or(owner_id),
        group: group_name.or(group_id),
    })
}

/// `YYYYMMDDHHMMSS`, in UTC, with optional fractional seconds.
fn parse_mlsd_time(value: &str) -> Option<Timestamp> {
    let parsed = DateTime::strptime("%Y%m%d%H%M%S", value.get(..14)?).ok()?;
    Offset::UTC.to_timestamp(parsed).ok()
}

fn mode_string(mode: u32) -> String {
    (0..9)
        .map(|bit| {
            if mode & (0o400 >> bit) == 0 {
                '-'
            } else {
                ['r', 'w', 'x'][bit % 3]
            }
        })
        .collect()
}

#[cfg(test)]
fn utc(year: i16, month: i8, day: i8, hour: i8, minute: i8, second: i8) -> Timestamp {
    Offset::UTC
        .to_timestamp(jiff::civil::date(year, month, day).at(hour, minute, second, 0))
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_posix_line_with_year() {
        let now = utc(2026, 6, 15, 12, 0, 0);
        let entry = parse_line("-rw-r--r-- 1 user group 1234 Nov 5 2018 example.txt", now).unwrap();
        assert_eq!(entry.name, "example.txt");
        assert_eq!(entry.size, 1234);
        assert!(!entry.is_directory);
        assert_eq!(entry.owner.as_deref(), Some("user"));
        assert_eq!(entry.group.as_deref(), Some("group"));
        assert_eq!(entry.permissions.as_deref(), Some("rw-r--r--"));
        let modified = Offset::UTC.to_datetime(entry.modified_at.unwrap());
        assert_eq!(modified.year(), 2018);
        assert_eq!(modified.month(), 11);
        assert_eq!(modified.day(), 5);
    }

    #[test]
    fn resolves_ambiguous_recent_date_to_current_year() {
        let now = utc(2026, 6, 15, 12, 0, 0);
        let entry = parse_line("drwxr-xr-x 2 user group 4096 Jun 1 09:00 recent", now).unwrap();
        assert!(entry.is_directory);
        let modified = Offset::UTC.to_datetime(entry.modified_at.unwrap());
        assert_eq!(modified.year(), 2026);
        assert_eq!(modified.month(), 6);
        assert_eq!(modified.day(), 1);
    }

    #[test]
    fn rolls_back_a_year_when_guess_is_far_in_the_future() {
        // "now" is mid-June; "Dec 15" with the current year would be ~6
        // months out — past the window, so it must resolve to last December.
        let now = utc(2026, 6, 15, 12, 0, 0);
        let entry = parse_line("-rw-r--r-- 1 user group 10 Dec 15 08:00 file.txt", now).unwrap();
        let modified = Offset::UTC.to_datetime(entry.modified_at.unwrap());
        assert_eq!(modified.year(), 2025);
    }

    #[test]
    fn parses_dos_line() {
        let now = Timestamp::now();
        let entry = parse_line("04-08-14  03:09PM  8192 omar.txt", now).unwrap();
        assert_eq!(entry.name, "omar.txt");
        assert_eq!(entry.size, 8192);
        assert!(!entry.is_directory);
        assert!(entry.permissions.is_none());
        let modified = Offset::UTC.to_datetime(entry.modified_at.unwrap());
        assert_eq!(modified.year(), 2014);
        assert_eq!(modified.month(), 4);
        assert_eq!(modified.day(), 8);
        assert_eq!(modified.hour(), 15);
        assert_eq!(modified.minute(), 9);
    }

    #[test]
    fn parses_dos_directory() {
        let now = Timestamp::now();
        let entry = parse_line("04-08-14  03:09PM <DIR> docs", now).unwrap();
        assert!(entry.is_directory);
        assert_eq!(entry.size, 0);
    }

    #[test]
    fn strips_symlink_target_from_name() {
        let now = utc(2026, 6, 15, 12, 0, 0);
        let entry = parse_line(
            "lrwxrwxrwx 1 root root 9 Nov 5 2018 link -> /tmp/target",
            now,
        )
        .unwrap();
        assert_eq!(entry.name, "link");
        assert!(entry.is_symlink && !entry.is_directory);
    }

    #[test]
    fn keeps_the_spaces_a_name_starts_with() {
        let now = utc(2026, 6, 15, 12, 0, 0);
        let entry = parse_line("-rw-r--r-- 1 ftp ftp 3 Nov  5  2018   spaced.txt", now).unwrap();
        assert_eq!(entry.name, "  spaced.txt");
        assert_eq!(entry.modified_at, Some(utc(2018, 11, 5, 0, 0, 0)));
        let entry = parse_line("-rw-r--r-- 1 ftp ftp 3 Jun 14 09:30  lead", now).unwrap();
        assert_eq!(entry.name, " lead");
        // IIS, as it lists them.
        let entry = parse_line(
            "09-21-26  09:27PM                   36   leading and trailing spaces  .txt",
            now,
        )
        .unwrap();
        assert_eq!(entry.name, "  leading and trailing spaces  .txt");
        assert_eq!(entry.size, 36);
        let entry = parse_line("09-21-26  09:27PM       <DIR>           spaced dir", now).unwrap();
        assert_eq!(entry.name, " spaced dir");
        assert!(entry.is_directory);
    }

    #[test]
    fn unparseable_line_returns_none() {
        assert!(parse_line("total 42", Timestamp::now()).is_none());
    }

    #[test]
    fn generated_valid_list_lines_round_trip_names_sizes_and_kinds() {
        let now = utc(2026, 6, 15, 12, 0, 0);
        let alphabet = ["a", "Z", "0", "-", "_", " ", "é", "文件", "🙂"];
        let mut state = 0x5eed_u64;
        for case in 0..500_u64 {
            let mut name = String::from("n");
            for _ in 0..(1 + case % 24) {
                state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
                name.push_str(alphabet[(state as usize) % alphabet.len()]);
            }
            let size = state % 10_000_000;
            let posix = format!("-rw-r--r-- 1 owner group {size} Nov 5 2018 {name}");
            let parsed = parse_line(&posix, now).unwrap();
            assert_eq!(parsed.name, name);
            assert_eq!(parsed.size, size);
            assert!(!parsed.is_directory);

            let dos = format!("04-08-14  03:09PM <DIR> {name}");
            let parsed = parse_line(&dos, now).unwrap();
            assert_eq!(parsed.name, name);
            assert!(parsed.is_directory);
        }
    }

    #[test]
    fn arbitrary_generated_list_input_never_panics() {
        let now = utc(2026, 6, 15, 12, 0, 0);
        let mut state = 0xc0ffee_u64;
        for case in 0..2_000_u64 {
            let mut input = String::new();
            for _ in 0..(case % 128) {
                state = state
                    .wrapping_mul(2862933555777941757)
                    .wrapping_add(3037000493);
                let ch = char::from_u32(1 + (state % 0x10ffff) as u32).unwrap_or('\u{fffd}');
                input.push(ch);
            }
            assert!(std::panic::catch_unwind(|| parse_line(&input, now)).is_ok());
        }
    }
}

#[cfg(test)]
mod permission_tests {
    use super::permissions_string;

    #[test]
    fn normalizes_special_permission_bits() {
        assert_eq!(
            permissions_string("rwsr-Sr-t").as_deref(),
            Some("rwxr--r-x")
        );
        assert_eq!(
            permissions_string("--S--T--s").as_deref(),
            Some("--------x")
        );
        assert_eq!(
            permissions_string("rwxrwxrwx").as_deref(),
            Some("rwxrwxrwx")
        );
    }

    #[test]
    fn rejects_invalid_length_and_non_ascii() {
        for raw in ["", "rwx", "rwxrwxrwxr", "é-------"] {
            assert!(permissions_string(raw).is_none());
        }
    }
}

#[cfg(test)]
mod mlsd_tests {
    use super::*;

    #[test]
    fn reads_a_hidden_file_as_pure_ftpd_lists_it() {
        let entry = parse_mlsd_line(
            "type=file;size=33792;modify=20260910195812;UNIX.mode=0644;UNIX.uid=1000;UNIX.gid=1000;unique=7bg6efc; .ftpeach-4e0c2019-7ae4-4528-a828-3c3993027c55.part",
        )
        .unwrap();
        assert_eq!(
            entry.name,
            ".ftpeach-4e0c2019-7ae4-4528-a828-3c3993027c55.part"
        );
        assert!(!entry.is_directory);
        assert_eq!(entry.size, 33792);
        assert_eq!(entry.modified_at, Some(utc(2026, 9, 10, 19, 58, 12)));
        assert_eq!(entry.permissions.as_deref(), Some("rw-r--r--"));
        assert_eq!(entry.owner.as_deref(), Some("1000"));
        assert_eq!(entry.group.as_deref(), Some("1000"));
    }

    #[test]
    fn skips_the_listed_folder_and_its_parent() {
        for line in [
            "type=cdir;sizd=4096;modify=20260910203307;UNIX.mode=0755; .",
            "type=pdir;sizd=4096;modify=20260910203330;UNIX.mode=0755; ..",
            "type=cdir; /home/testuser/1",
        ] {
            assert!(parse_mlsd_line(line).is_none(), "{line}");
        }
    }

    #[test]
    fn reads_folders_names_with_spaces_and_fact_case_freely() {
        let entry = parse_mlsd_line(
            "Type=Dir;Sizd=4096;Modify=20181105000000.123;UNIX.ownername=anna; my folder ",
        )
        .unwrap();
        assert_eq!(entry.name, "my folder ");
        assert!(entry.is_directory);
        assert_eq!(entry.size, 0);
        assert_eq!(entry.owner.as_deref(), Some("anna"));
        assert_eq!(entry.modified_at, Some(utc(2018, 11, 5, 0, 0, 0)));
    }

    #[test]
    fn a_line_without_a_type_or_a_name_is_not_an_entry() {
        for line in [
            "size=5; file.txt",
            "type=file;size=5;",
            "type=file;size=5; ",
            "",
        ] {
            assert!(parse_mlsd_line(line).is_none(), "{line:?}");
        }
    }

    #[test]
    fn arbitrary_generated_mlsd_input_never_panics() {
        let mut state = 0xfeed_u64;
        for case in 0..2_000_u64 {
            let mut input = String::from("type=file;modify=");
            for _ in 0..(case % 64) {
                state = state
                    .wrapping_mul(2862933555777941757)
                    .wrapping_add(3037000493);
                let ch = char::from_u32(1 + (state % 0x10ffff) as u32).unwrap_or('\u{fffd}');
                input.push(ch);
            }
            assert!(std::panic::catch_unwind(|| parse_mlsd_line(&input)).is_ok());
        }
    }

    #[test]
    fn parses_posix_selinux_acl_and_xattr_markers() {
        let now = utc(2026, 6, 15, 12, 0, 0);
        for (marker, file) in [('.', "selinux.txt"), ('+', "acl.txt"), ('@', "xattr.txt")] {
            let line = format!("-rw-r--r--{marker} 1 user group 42 Nov 5 2018 {file}");
            let entry = parse_line(&line, now)
                .unwrap_or_else(|| panic!("failed to parse marker {marker:?}: {line}"));
            assert_eq!(entry.name, file);
            assert_eq!(entry.permissions.as_deref(), Some("rw-r--r--"));
            assert_eq!(entry.size, 42);
        }
    }

    #[test]
    fn preserves_arrow_in_regular_file_and_dir_names() {
        let now = utc(2026, 6, 15, 12, 0, 0);
        let file = parse_line("-rw-r--r-- 1 user group 10 Nov 5 2018 A -> B.txt", now).unwrap();
        assert_eq!(file.name, "A -> B.txt");
        assert!(!file.is_symlink);

        let dir = parse_line("drwxr-xr-x 2 user group 4096 Nov 5 2018 X -> Y", now).unwrap();
        assert_eq!(dir.name, "X -> Y");
        assert!(dir.is_directory);

        let link = parse_line("lrwxrwxrwx 1 user group 5 Nov 5 2018 sym -> target", now).unwrap();
        assert_eq!(link.name, "sym");
        assert!(link.is_symlink);
    }

    #[test]
    fn parses_mlsd_with_spaces_in_fact_values() {
        let entry = parse_mlsd_line(
            "type=file;size=42;UNIX.groupname=Domain Users;UNIX.ownername=John Doe; report.txt",
        )
        .unwrap();
        assert_eq!(entry.name, "report.txt");
        assert_eq!(entry.size, 42);
        assert_eq!(entry.group.as_deref(), Some("Domain Users"));
        assert_eq!(entry.owner.as_deref(), Some("John Doe"));

        let semicolon_name = parse_mlsd_line("type=file;size=10; a; b.txt").unwrap();
        assert_eq!(semicolon_name.name, "a; b.txt");
    }
}
