use std::io::Write;

pub fn record(message: &str) {
    let _ = writeln!(std::io::stderr().lock(), "{message}");
}
