use tauri::{
    menu::{Menu, MenuEvent, MenuItem, MenuItemBuilder, SubmenuBuilder},
    AppHandle, Emitter, Runtime,
};

pub const MENU_COMMAND_EVENT: &str = "bridge-menu-command";

const APP_COMMANDS: &[Command] = &[Command("open-settings", "Settings…", "CmdOrCtrl+,")];
const FILE_COMMANDS: &[Command] = &[
    Command("new-chat", "New Chat", "CmdOrCtrl+N"),
    Command("new-project", "New Project", "Shift+CmdOrCtrl+N"),
    Command("interrupt-turn", "Interrupt Turn", "CmdOrCtrl+."),
];
const VIEW_COMMANDS: &[Command] = &[
    Command("toggle-sidebar", "Toggle Sidebar", "CmdOrCtrl+B"),
    Command("toggle-fullscreen", "Fullscreen Layout", "Alt+CmdOrCtrl+F"),
    Command("zoom-in", "Zoom In", "CmdOrCtrl+="),
    Command("zoom-out", "Zoom Out", "CmdOrCtrl+-"),
    Command("zoom-reset", "Actual Size", "CmdOrCtrl+0"),
];
const DOCK_COMMANDS: &[Command] = &[
    Command("toggle-dock", "Toggle Dock", "Alt+CmdOrCtrl+0"),
    Command("expand-dock", "Expand Dock", "Alt+CmdOrCtrl+Enter"),
];
const GO_COMMANDS: &[Command] = &[
    Command("open-launcher", "Apps", "CmdOrCtrl+K"),
    Command("open-recall", "Search This Chat", "CmdOrCtrl+F"),
    Command("open-projects", "Projects", "Shift+CmdOrCtrl+P"),
    Command("open-notes", "Notes", "Shift+CmdOrCtrl+O"),
    Command("capture-note", "Capture a Note", "Alt+CmdOrCtrl+N"),
];
const CHAT_COMMANDS: &[Command] = &[
    Command("next-chat", "Next Chat", "Alt+CmdOrCtrl+Down"),
    Command("previous-chat", "Previous Chat", "Alt+CmdOrCtrl+Up"),
];
const HELP_COMMANDS: &[Command] = &[Command("show-shortcuts", "Keyboard Shortcuts", "CmdOrCtrl+/")];

#[derive(Clone, Copy)]
struct Command(&'static str, &'static str, &'static str);

fn groups() -> [&'static [Command]; 7] {
    [
        APP_COMMANDS,
        FILE_COMMANDS,
        VIEW_COMMANDS,
        DOCK_COMMANDS,
        GO_COMMANDS,
        CHAT_COMMANDS,
        HELP_COMMANDS,
    ]
}

fn is_command(id: &str) -> bool {
    groups()
        .iter()
        .any(|group| group.iter().any(|command| command.0 == id))
}

fn items<R: Runtime>(
    handle: &AppHandle<R>,
    commands: &[Command],
) -> tauri::Result<Vec<MenuItem<R>>> {
    commands
        .iter()
        .map(|command| {
            MenuItemBuilder::new(command.1)
                .id(command.0)
                .accelerator(command.2)
                .build(handle)
        })
        .collect()
}

fn refs<R: Runtime>(items: &[MenuItem<R>]) -> Vec<&dyn tauri::menu::IsMenuItem<R>> {
    items
        .iter()
        .map(|item| item as &dyn tauri::menu::IsMenuItem<R>)
        .collect()
}

pub fn build<R: Runtime>(handle: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let app_items = items(handle, APP_COMMANDS)?;
    let file_items = items(handle, FILE_COMMANDS)?;
    let view_items = items(handle, VIEW_COMMANDS)?;
    let dock_items = items(handle, DOCK_COMMANDS)?;
    let go_items = items(handle, GO_COMMANDS)?;
    let chat_items = items(handle, CHAT_COMMANDS)?;
    let help_items = items(handle, HELP_COMMANDS)?;

    let app = SubmenuBuilder::new(handle, "Bridge")
        .about(None)
        .separator()
        .items(&refs(&app_items))
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let file = SubmenuBuilder::new(handle, "File")
        .items(&refs(&file_items))
        .separator()
        .close_window()
        .build()?;
    let edit = SubmenuBuilder::new(handle, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let view = SubmenuBuilder::new(handle, "View")
        .items(&refs(&view_items))
        .separator()
        .items(&refs(&dock_items))
        .build()?;
    let go = SubmenuBuilder::new(handle, "Go")
        .items(&refs(&go_items))
        .separator()
        .items(&refs(&chat_items))
        .build()?;
    let window = SubmenuBuilder::new(handle, "Window")
        .minimize()
        .maximize()
        .build()?;
    let help = SubmenuBuilder::new(handle, "Help")
        .items(&refs(&help_items))
        .build()?;

    Menu::with_items(
        handle,
        &[&app, &file, &edit, &view, &go, &window, &help],
    )
}

pub fn dispatch<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    let id = event.id().as_ref();
    if is_command(id) {
        let _ = app.emit(MENU_COMMAND_EVENT, id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_menu_command_is_forwarded_and_nothing_else_is() {
        assert!(is_command("new-chat"));
        assert!(is_command("show-shortcuts"));
        assert!(!is_command("quit"));
        assert!(!is_command("copy"));
    }

    #[test]
    fn no_command_is_declared_twice() {
        let mut ids: Vec<&str> = groups()
            .iter()
            .flat_map(|group| group.iter().map(|command| command.0))
            .collect();
        let declared = ids.len();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), declared, "a command id appears in two submenus");
    }

    #[test]
    fn every_accelerator_names_a_modifier() {
        for group in groups() {
            for command in group {
                assert!(
                    command.2.contains("CmdOrCtrl"),
                    "{} has no command modifier",
                    command.0
                );
            }
        }
    }
}
