//! The Android backend over `adb` and the SDK `emulator`.

pub mod adb;
pub mod apps;
pub mod boot;
pub mod input;
pub mod inventory;
pub mod logcat;
pub mod runner;
pub mod sdk;
pub mod ui_tree;

/// Quote one argument for the device's shell: `adb shell` re-parses its
/// arguments there, so `$`, spaces and `;` would otherwise take effect.
pub fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

#[cfg(test)]
pub(crate) mod fake {
    use std::sync::Mutex;
    use std::time::Duration;

    use super::runner::{CommandOutput, Runner};

    type Answer = Box<dyn Fn(&[String]) -> CommandOutput + Send + Sync>;

    /// Answers each command from a closure and records what was run.
    pub struct FakeRunner {
        answer: Answer,
        pub calls: Mutex<Vec<Vec<String>>>,
    }

    impl FakeRunner {
        pub fn new(answer: impl Fn(&[String]) -> CommandOutput + Send + Sync + 'static) -> Self {
            Self { answer: Box::new(answer), calls: Mutex::default() }
        }
    }

    impl Runner for FakeRunner {
        fn run(&self, _program: &std::path::Path, args: &[String], _timeout: Duration) -> CommandOutput {
            self.calls.lock().unwrap().push(args.to_vec());
            (self.answer)(args)
        }
    }

    pub fn ok(stdout: &str) -> CommandOutput {
        CommandOutput { stdout: stdout.into(), stderr: String::new(), code: 0 }
    }

    pub fn sdk() -> super::sdk::AndroidSdk {
        super::sdk::AndroidSdk { root: None, adb: "adb".into(), emulator: Some("emulator".into()) }
    }
}
