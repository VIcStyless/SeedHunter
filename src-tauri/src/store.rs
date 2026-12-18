//! Scanned seeds (records.jsonl) and the item catalog (catalog.json), kept in
//! the app's data folder. A seed is identified by seed + difficulty + character;
//! a deeper scan of the same seed replaces the shallower one.

use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;

pub struct Store {
    dir: PathBuf,
    keys: HashMap<String, usize>,
    catalog: BTreeMap<u32, Value>,
    pending: Vec<String>,
}

/// Returns (key, floors) for a valid record line.
pub fn record_key(line: &str) -> Option<(String, usize)> {
    let v: Value = serde_json::from_str(line).ok()?;
    let s = v.get("s")?.as_str()?;
    let d = v.get("d")?.as_i64()?;
    if !(0..=3).contains(&d) {
        return None;
    }
    let c = v.get("c").and_then(Value::as_str).unwrap_or("?");
    let floors = v.get("f")?.as_array()?.len();
    Some((format!("{s}|{d}|{c}"), floors))
}

/// The JSON part of a records.jsonl line or of a raw log.txt line.
pub fn record_json(line: &str) -> Option<&str> {
    if let Some(at) = line.find("[SH]R") {
        return Some(&line[at + 5..]);
    }
    let t = line.trim();
    t.starts_with('{').then_some(t)
}

impl Store {
    pub fn open(dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&dir);
        let mut s = Store { dir, keys: HashMap::new(), catalog: BTreeMap::new(), pending: Vec::new() };
        if let Ok(text) = fs::read_to_string(s.records_path()) {
            for line in text.lines() {
                if let Some((k, n)) = record_key(line) {
                    let e = s.keys.entry(k).or_insert(0);
                    *e = (*e).max(n);
                }
            }
        }
        if let Ok(text) = fs::read_to_string(s.catalog_path()) {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&text) {
                for (id, v) in map {
                    if let Ok(id) = id.parse() {
                        s.catalog.insert(id, v);
                    }
                }
            }
        }
        s
    }

    pub fn dir(&self) -> &PathBuf {
        &self.dir
    }
    fn records_path(&self) -> PathBuf {
        self.dir.join("records.jsonl")
    }
    fn catalog_path(&self) -> PathBuf {
        self.dir.join("catalog.json")
    }

    pub fn records_text(&self) -> String {
        fs::read_to_string(self.records_path()).unwrap_or_default()
    }

    pub fn catalog_value(&self) -> Value {
        if self.catalog.is_empty() {
            return Value::Null;
        }
        Value::Object(self.catalog.iter().map(|(k, v)| (k.to_string(), v.clone())).collect())
    }

    /// Queues a record if it is new or deeper than the stored one.
    pub fn add_record(&mut self, json: &str) -> bool {
        let Some((key, floors)) = record_key(json) else { return false };
        match self.keys.get(&key) {
            Some(&have) if have >= floors => false,
            _ => {
                self.keys.insert(key, floors);
                self.pending.push(json.to_string());
                true
            }
        }
    }

    pub fn flush(&mut self) -> std::io::Result<()> {
        if self.pending.is_empty() {
            return Ok(());
        }
        let mut f = OpenOptions::new().create(true).append(true).open(self.records_path())?;
        let mut buf = String::with_capacity(self.pending.iter().map(|l| l.len() + 1).sum());
        for l in self.pending.drain(..) {
            buf.push_str(&l);
            buf.push('\n');
        }
        f.write_all(buf.as_bytes())
    }

    /// Merges one `[SH]C` chunk; writes the file when the dump is complete.
    pub fn add_catalog_chunk(&mut self, json: &str) {
        let Ok(v) = serde_json::from_str::<Value>(json) else { return };
        if let Some(items) = v.get("items").and_then(Value::as_array) {
            for it in items {
                if let (Some(id), Some(arr)) = (it.get(0).and_then(Value::as_u64), it.as_array()) {
                    self.catalog.insert(id as u32, Value::Array(arr[1..].to_vec()));
                }
            }
        }
        if v.get("done").and_then(Value::as_bool) == Some(true) {
            let _ = fs::write(self.catalog_path(), self.catalog_value().to_string());
        }
    }

    pub fn import(&mut self, text: &str) -> usize {
        let n = text.lines().filter_map(record_json).filter(|j| self.add_record(j)).count();
        let _ = self.flush();
        n
    }

    pub fn clear(&mut self) -> std::io::Result<()> {
        self.keys.clear();
        self.pending.clear();
        fs::write(self.records_path(), "")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("sh-store-{}-{}", std::process::id(), rand_suffix()));
        let _ = fs::remove_dir_all(&d);
        d
    }
    fn rand_suffix() -> u128 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    }

    #[test]
    fn dedupes_and_keeps_deeper_scans() {
        let dir = tmp();
        let mut s = Store::open(dir.clone());
        let one = r#"{"s":"ABCD EFGH","d":1,"c":"Isaac","f":[{"n":1,"r":[{"k":4,"i":[1]}]}]}"#;
        let two = r#"{"s":"ABCD EFGH","d":1,"c":"Isaac","f":[{"n":1,"r":[]},{"n":2,"r":[]}]}"#;
        assert!(s.add_record(one));
        assert!(!s.add_record(one));
        assert!(s.add_record(two));
        assert!(!s.add_record("not json"));
        s.flush().unwrap();
        let reopened = Store::open(dir.clone());
        assert_eq!(reopened.records_text().lines().count(), 2);
        assert_eq!(reopened.keys.get("ABCD EFGH|1|Isaac"), Some(&2));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn imports_log_lines() {
        let dir = tmp();
        let mut s = Store::open(dir.clone());
        let log = "[INFO] - Lua Debug: [SH]R{\"s\":\"AAAA BBBB\",\"d\":2,\"c\":\"Eve\",\"f\":[]}\n[INFO] - other\n";
        assert_eq!(s.import(log), 1);
        s.add_catalog_chunk(r#"{"p":1,"items":[[1,"Item One",3,1]]}"#);
        s.add_catalog_chunk(r#"{"done":true}"#);
        let again = Store::open(dir.clone());
        assert_eq!(again.catalog_value()["1"][0], "Item One");
        let _ = fs::remove_dir_all(dir);
    }
}
