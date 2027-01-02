/// <reference types="vite/client" />
import type { Env as ProjectsEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends ProjectsEnv {}
    interface GlobalProps {
      mainModule: typeof import("../src/index");
      durableNamespaces: "Account" | "Project" | "Operator";
    }
  }
}
