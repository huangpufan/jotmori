//! Test-only stdio driver. Not part of the installed application or its IPC surface.
use notes_core::{Database, Request};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
fn main() {
    let path = std::env::args()
        .nth(1)
        .expect("test database path required");
    let db = Database::new(path.clone().into());
    for line in io::stdin().lock().lines() {
        let result = (|| -> Result<Value, String> {
            let line = line.map_err(|e| e.to_string())?;
            let value: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
            if let Some(control) = value.get("control").and_then(Value::as_str) {
                let conn = rusqlite::Connection::open(&path).map_err(|e| e.to_string())?;
                match control {
                    "fail_content"=>conn.execute_batch("CREATE TRIGGER IF NOT EXISTS test_fail_content BEFORE UPDATE OF content ON notes BEGIN SELECT RAISE(FAIL,'test: disk write failed'); END;"),
                    "fail_versions"=>conn.execute_batch("CREATE TRIGGER IF NOT EXISTS test_fail_versions BEFORE INSERT ON versions BEGIN SELECT RAISE(FAIL,'test: version write failed'); END;"),
                    "recover"=>conn.execute_batch("DROP TRIGGER IF EXISTS test_fail_content; DROP TRIGGER IF EXISTS test_fail_versions;"),
                    _=>return Err("unknown test control".into()),
                }.map_err(|e|e.to_string())?;
                return Ok(Value::Null);
            }
            let request: Request = serde_json::from_value(value).map_err(|e| e.to_string())?;
            futures_executor::block_on(db.request(request))
        })();
        let output = match result {
            Ok(value) => json!({"ok":true,"value":value}),
            Err(error) => json!({"ok":false,"error":error}),
        };
        println!("{output}");
        io::stdout().flush().unwrap();
    }
}
