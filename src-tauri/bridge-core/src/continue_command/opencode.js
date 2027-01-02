// Written by Bridge: `/bridge` opens this chat in the Bridge app.
import { spawn } from "node:child_process";

const script = "@SCRIPT@";

export default {
  id: "bridge-continue",
  tui: async api => {
    const say = message => api.ui.toast({ message });
    api.keymap.registerLayer({
      commands: [{
        name: "bridge.continue",
        title: "Continue in Bridge",
        category: "Bridge",
        namespace: "palette",
        slashName: "bridge",
        run() {
          const route = api.route.current;
          if (route.name !== "session") return say("Send a message first, then type /bridge.");
          const child = spawn(script, ["opencode", route.params.sessionID], { stdio: ["ignore", "pipe", "ignore"] });
          let said = "";
          child.stdout.on("data", chunk => { said += chunk; });
          child.on("error", () => say("Bridge isn't on this computer any more."));
          child.on("close", () => { if (said.trim()) say(said.trim()); });
        },
      }],
      bindings: [],
    });
  },
};
