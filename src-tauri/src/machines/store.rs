//! The machines a person added: a name and an address each, never a secret.

use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::fly::FlyMachine;
use super::ssh::Target;

const FILE_NAME: &str = "machines.json";
const MAX_NAME: usize = 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    pub id: String,
    pub name: String,
    /// As the person typed it; [`Target::parse`] reads it.
    pub address: String,
    /// Set when Bridge made this machine on Fly.io.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fly: Option<FlyMachine>,
}

#[derive(Debug)]
pub struct Store {
    path: PathBuf,
    machines: Vec<Machine>,
}

impl Store {
    pub fn open(data_dir: &Path) -> Result<Store, String> {
        let path = data_dir.join(FILE_NAME);
        let machines = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| format!("Bridge could not read {}: {error}", path.display()))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(format!("Bridge could not read {}: {error}", path.display())),
        };
        Ok(Store { path, machines })
    }

    pub fn all(&self) -> &[Machine] {
        &self.machines
    }

    pub fn find(&self, id: &str) -> Option<&Machine> {
        self.machines.iter().find(|machine| machine.id == id)
    }

    pub fn has(&self, address: &str) -> bool {
        Target::parse(address).is_ok_and(|target| self.at(&target).is_some())
    }

    fn at(&self, target: &Target) -> Option<&Machine> {
        self.machines.iter().find(|machine| Target::parse(&machine.address).as_ref() == Ok(target))
    }

    /// Add a machine. The same address twice answers the one already there.
    pub fn add(&mut self, name: &str, address: &str) -> Result<Machine, String> {
        let target = Target::parse(address)?;
        if let Some(known) = self.at(&target) {
            return Ok(known.clone());
        }
        self.push(name, address, &target, None)
    }

    pub fn add_fly(&mut self, name: &str, address: &str, fly: FlyMachine) -> Result<Machine, String> {
        self.push(name, address, &Target::parse(address)?, Some(fly))
    }

    fn push(&mut self, name: &str, address: &str, target: &Target, fly: Option<FlyMachine>) -> Result<Machine, String> {
        let name: String = name.trim().chars().filter(|c| !c.is_control()).take(MAX_NAME).collect();
        let machine = Machine {
            id: uuid::Uuid::new_v4().to_string(),
            name: if name.is_empty() { target.host.rsplit('@').next().unwrap_or(&target.host).to_owned() } else { name },
            address: address.trim().to_owned(),
            fly,
        };
        let mut machines = self.machines.clone();
        machines.push(machine.clone());
        self.save(machines)?;
        Ok(machine)
    }

    pub fn set_fly(&mut self, id: &str, fly: FlyMachine) -> Result<(), String> {
        let mut machines = self.machines.clone();
        let machine = machines.iter_mut().find(|machine| machine.id == id).ok_or_else(super::forgotten)?;
        machine.fly = Some(fly);
        self.save(machines)
    }

    pub fn remove(&mut self, id: &str) -> Result<(), String> {
        let machines = self.machines.iter().filter(|machine| machine.id != id).cloned().collect();
        self.save(machines)
    }

    fn save(&mut self, machines: Vec<Machine>) -> Result<(), String> {
        let partial = self.path.with_extension("json.partial");
        let write = || -> std::io::Result<()> {
            let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&partial)?;
            file.write_all(&serde_json::to_vec_pretty(&machines)?)?;
            file.sync_all()?;
            std::fs::rename(&partial, &self.path)
        };
        write().map_err(|error| format!("Bridge could not save your machines: {error}"))?;
        self.machines = machines;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machines_survive_a_restart_and_an_address_is_kept_once() {
        let folder = tempfile::tempdir().unwrap();
        let mut store = Store::open(folder.path()).unwrap();
        let first = store.add("", "ssh -p 2222 me@devbox").unwrap();
        assert_eq!(first.name, "devbox");
        assert_eq!(store.add("Other", "me@devbox:2222").unwrap(), first);
        let second = store.add(" Build box ", "me@build").unwrap();
        assert_eq!(second.name, "Build box");
        assert_eq!(Store::open(folder.path()).unwrap().all(), [first.clone(), second.clone()]);
        store.remove(&first.id).unwrap();
        assert_eq!(Store::open(folder.path()).unwrap().all(), [second]);
    }

    #[test]
    fn a_bad_address_saves_nothing_and_a_damaged_file_is_not_overwritten() {
        let folder = tempfile::tempdir().unwrap();
        assert!(Store::open(folder.path()).unwrap().add("x", "-oProxyCommand=id").is_err());
        assert!(!folder.path().join(FILE_NAME).exists());
        std::fs::write(folder.path().join(FILE_NAME), "{").unwrap();
        assert!(Store::open(folder.path()).is_err());
    }
}
