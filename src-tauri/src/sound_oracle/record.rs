//! Enregistrement canonique : une ligne JSON par (entrée, route, réglage, rôle).
//!
//! Clés triées, nombres rendus tels que le code les produit (le plus court texte
//! qui relit le même `f64`), aucun chemin absolu, aucun temporaire, aucune
//! durée. Un nombre non fini devient une chaîne (`"inf"`, `"-inf"`, `"nan"`),
//! car JSON n'a pas d'infini.

use std::path::Path;

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::support::user_message::UserMessage;

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) fn sha256_bytes(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

pub(crate) fn sha256_file(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex(&hasher.finalize()))
}

/// Un nombre tel que le code le rend, sans arrondi.
pub(crate) fn num(value: f64) -> Value {
    match serde_json::Number::from_f64(value) {
        Some(number) => Value::Number(number),
        None if value.is_nan() => Value::String("nan".into()),
        None if value > 0.0 => Value::String("inf".into()),
        None => Value::String("-inf".into()),
    }
}

pub(crate) fn opt_num(value: Option<f64>) -> Value {
    value.map_or(Value::Null, num)
}

/// Sérialisation canonique : clés triées à chaque niveau, sans espace.
pub(crate) fn canonical(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).unwrap_or_default());
                out.push(':');
                write_canonical(&map[key], out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        other => out.push_str(&serde_json::to_string(other).unwrap_or_default()),
    }
}

/// Ce qui change à chaque lancement et ne dit rien du son : les adresses mémoire que
/// ffmpeg écrit dans ses messages (`[in#0 @ 0000019e08fa7540]`) et les noms de dossiers
/// temporaires du moteur (`story_studio_…`, `.story-studio-…`) sont remplacés par un jeton fixe.
fn mask_addresses(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    'scan: while at < text.len() {
        if text[at..].starts_with("@ ") {
            let prefix = if text[at + 2..].starts_with("0x") {
                2
            } else {
                0
            };
            let hex = text[at + 2 + prefix..]
                .bytes()
                .take_while(u8::is_ascii_hexdigit)
                .count();
            if hex >= 8 {
                out.push_str("@ <addr>");
                at += 2 + prefix + hex;
                continue;
            }
        }
        for prefix in ["story_studio_", ".story-studio-"] {
            if text[at..].starts_with(prefix) {
                let name = text[at + prefix.len()..]
                    .bytes()
                    .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
                    .count();
                out.push_str("<temp-name>");
                at += prefix.len() + name;
                continue 'scan;
            }
        }
        let character = text[at..].chars().next().unwrap_or(' ');
        out.push(character);
        at += character.len_utf8();
    }
    out
}

/// Remplace les racines de la séance (travail, témoins, corpus) par un jeton fixe.
#[derive(Default)]
pub(crate) struct Scrubber {
    roots: Vec<(String, String)>,
}

impl Scrubber {
    pub(crate) fn new() -> Scrubber {
        Scrubber::default()
    }

    pub(crate) fn root(mut self, root: &Path, token: &str) -> Scrubber {
        let plain = root.to_string_lossy().replace("\\\\?\\", "");
        let slash = plain.replace('\\', "/");
        let back = plain.replace('/', "\\");
        let doubled = back.replace('\\', "\\\\");
        for form in [doubled, back, slash] {
            if !form.is_empty() && !self.roots.iter().any(|(known, _)| *known == form) {
                self.roots.push((form, token.to_string()));
            }
        }
        // Les formes les plus longues d'abord : `\\` avant `\`.
        self.roots
            .sort_by_key(|(form, _)| std::cmp::Reverse(form.len()));
        self
    }

    pub(crate) fn text(&self, text: &str) -> String {
        let mut out = text.to_string();
        for (form, token) in &self.roots {
            out = out.replace(form.as_str(), token);
        }
        mask_addresses(&out)
    }

    pub(crate) fn value(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => Value::String(self.text(text)),
            Value::Array(items) => {
                Value::Array(items.iter().map(|item| self.value(item)).collect())
            }
            Value::Object(map) => Value::Object(
                map.iter()
                    .filter(|(key, _)| !(key.as_str() == "detail" && map.contains_key("code")))
                    .map(|(key, item)| (key.clone(), self.value(item)))
                    .collect::<Map<_, _>>(),
            ),
            other => other.clone(),
        }
    }

    /// Un message d'erreur de transport (`{"code":…}`) devient `{code, params}` ;
    /// tout autre texte est gardé, nettoyé, sous la clé `text`.
    pub(crate) fn message(&self, raw: &str) -> Value {
        let mut out = Map::new();
        match serde_json::from_str::<UserMessage>(raw) {
            Ok(message) => {
                out.insert("code".into(), Value::String(message.code));
                out.insert("params".into(), self.value(&Value::Object(message.params)));
            }
            Err(_) => {
                out.insert("text".into(), Value::String(self.text(raw)));
            }
        }
        Value::Object(out)
    }

    /// Nettoie récursivement : un texte qui est un message de transport devient
    /// `{code, params}`, tout autre texte est nettoyé de ses chemins.
    pub(crate) fn deep(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => {
                let transport = text.starts_with("{\"code\"")
                    && serde_json::from_str::<UserMessage>(text).is_ok();
                if transport {
                    self.message(text)
                } else {
                    Value::String(self.text(text))
                }
            }
            Value::Array(items) => Value::Array(items.iter().map(|item| self.deep(item)).collect()),
            Value::Object(map) => Value::Object(
                map.iter()
                    .filter(|(key, _)| !(key.as_str() == "detail" && map.contains_key("code")))
                    .map(|(key, item)| (key.clone(), self.deep(item)))
                    .collect::<Map<_, _>>(),
            ),
            other => other.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Member {
    pub(crate) path: String,
    pub(crate) sha256: String,
    pub(crate) size: u64,
}

pub(crate) struct Record {
    pub(crate) input: String,
    pub(crate) family: String,
    pub(crate) route: String,
    pub(crate) settings: String,
    pub(crate) role: String,
    pub(crate) refusal: Option<Value>,
    pub(crate) notices: Vec<Value>,
    pub(crate) members: Vec<Member>,
    pub(crate) measures: Value,
}

impl Record {
    pub(crate) fn new(
        input: &str,
        family: &str,
        route: &str,
        settings: &str,
        role: &str,
    ) -> Record {
        Record {
            input: input.into(),
            family: family.into(),
            route: route.into(),
            settings: settings.into(),
            role: role.into(),
            refusal: None,
            notices: Vec::new(),
            members: Vec::new(),
            measures: Value::Object(Map::new()),
        }
    }

    pub(crate) fn to_value(&self) -> Value {
        let members: Vec<Value> = self
            .members
            .iter()
            .map(|member| {
                serde_json::json!({
                    "path": member.path, "sha256": member.sha256, "size": member.size,
                })
            })
            .collect();
        serde_json::json!({
            "input": self.input, "family": self.family, "route": self.route,
            "settings": self.settings, "role": self.role,
            "outcome": if self.refusal.is_some() { "refused" } else { "ok" },
            "refusal": self.refusal.clone().unwrap_or(Value::Null),
            "notices": self.notices, "members": members, "measures": self.measures,
        })
    }

    pub(crate) fn line(&self) -> String {
        canonical(&self.to_value())
    }
}

/// Les membres audio d'un ZIP de pack, triés par chemin.
pub(crate) fn audio_members_of_zip(zip_path: &Path) -> Result<Vec<Member>, String> {
    use std::io::Read;
    let file = std::fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    let mut members = Vec::new();
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|e| e.to_string())?;
        if entry.is_dir() || !is_audio_name(entry.name()) {
            continue;
        }
        let mut bytes = Vec::new();
        entry.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        members.push(Member {
            path: entry.name().replace('\\', "/"),
            sha256: sha256_bytes(&bytes),
            size: bytes.len() as u64,
        });
    }
    members.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(members)
}

pub(crate) fn is_audio_name(name: &str) -> bool {
    crate::support::media_formats::is_audio_path(std::path::Path::new(name))
}

#[test]
fn mask_addresses_handles_windows_and_posix_addresses() {
    assert_eq!(
        mask_addresses("[a @ 000002b81114ac80] [b @ 0x55d1c2a3b4c0] @ 0x12345678"),
        "[a @ <addr>] [b @ <addr>] @ <addr>"
    );
    assert_eq!(
        mask_addresses("@ 0x1 / @ 0x1234567 / @ 1234567 / @ texte"),
        "@ 0x1 / @ 0x1234567 / @ 1234567 / @ texte"
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_survive_a_round_trip_bit_for_bit() {
        let values = [
            0.1 + 0.2,
            -14.000000000000002,
            1e-300,
            123_456_789.123_456_79,
            0.0,
            -0.0,
        ];
        for value in values {
            let line = canonical(&serde_json::json!({ "x": num(value) }));
            let back: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(
                back["x"].as_f64().unwrap().to_bits(),
                value.to_bits(),
                "{line}"
            );
            assert_eq!(canonical(&back), line);
        }
        assert_eq!(num(f64::NEG_INFINITY), Value::String("-inf".into()));
    }

    #[test]
    fn ffmpeg_memory_addresses_are_masked() {
        let scrubber = Scrubber::new();
        assert_eq!(
            scrubber.text("[in#0 @ 0000019e08fa7540] Error opening input"),
            "[in#0 @ <addr>] Error opening input"
        );
        assert_eq!(scrubber.text("a @ b"), "a @ b");
        assert_eq!(
            scrubber.text("C:/Temp/story_studio_advanced_export_17_ab-cd/x"),
            "C:/Temp/<temp-name>/x"
        );
    }

    #[test]
    fn keys_are_sorted_at_every_level() {
        let value = serde_json::json!({"b": {"z": 1, "a": 2}, "a": [{"d": 1, "c": 2}]});
        assert_eq!(
            canonical(&value),
            r#"{"a":[{"c":2,"d":1}],"b":{"a":2,"z":1}}"#
        );
    }

    #[test]
    fn records_differing_only_by_an_absolute_path_are_equal() {
        let one = Path::new("C:\\Users\\a\\Temp\\run-1");
        let two = Path::new("D:/elsewhere/run-2");
        let build = |root: &Path| {
            let scrubber = Scrubber::new().root(root, "<WORK>");
            let raw = serde_json::json!({
                "code": "X",
                "params": {"path": format!("{}/out/pack.zip", root.to_string_lossy().replace('\\', "/"))}
            })
            .to_string();
            let mut record = Record::new("t", "temoin", "menus", "default", "title");
            record.refusal = Some(scrubber.message(&raw));
            record.line()
        };
        assert_eq!(build(one), build(two));
    }
}
