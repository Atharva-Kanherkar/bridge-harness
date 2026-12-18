import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { Api } from "./api";
import { beginSignIn, completeSignIn, Session, SIGNED_OUT_PATH, SignInError } from "./auth";
import type { ConsoleConfig } from "./config";
import { Console } from "./Console";
import { deviceId, forgetDevice } from "./device";
import { messageFor } from "./errors";
import { wordsFor } from "./ui";

type State =
  | { phase: "starting" }
  | { phase: "ready"; api: Api; session: Session }
  | { phase: "stopped"; message: string }
  | { phase: "signed-out" };

const REVOKE_WAIT_MS = 3_000;

export async function signOut(
  api: Api,
  signOutUrl: string,
  go: (url: string) => void = (url) => window.location.assign(url),
  storage: Storage = sessionStorage,
): Promise<void> {
  api.onSignedOut = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      api.revokeDevice(),
      new Promise((done) => {
        timer = setTimeout(done, REVOKE_WAIT_MS);
      }),
    ]);
  } catch {
  } finally {
    clearTimeout(timer);
  }
  forgetDevice(storage);
  go(signOutUrl);
}

function Centered({ children }: { children: React.ReactNode }) {
  return <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 px-6">{children}</main>;
}

export function App({ config }: { config: ConsoleConfig | null }) {
  const [state, setState] = useState<State>({ phase: "starting" });

  useEffect(() => {
    if (!config) return;
    let live = true;
    const run = async () => {
      if (window.location.pathname === SIGNED_OUT_PATH) {
        if (live) setState({ phase: "signed-out" });
        return;
      }
      if (window.location.pathname !== "/callback") {
        await beginSignIn(config, window.location.pathname);
        return;
      }
      const { tokens, returnTo } = await completeSignIn(config, new URLSearchParams(window.location.search));
      window.history.replaceState(null, "", returnTo);
      const session = new Session(config, tokens);
      const api = new Api(config, session, deviceId(session.user.id));
      let registered = false;
      api.onSignedOut = (code) => {
        if (code === "device_revoked" || !registered) forgetDevice();
        if (live) setState({ phase: "stopped", message: messageFor(code) });
      };
      await api.registerDevice();
      registered = true;
      if (live) setState({ phase: "ready", api, session });
    };
    run().catch((error: unknown) => {
      if (!live) return;
      const message = error instanceof SignInError ? error.message : wordsFor(error);
      setState((current) => (current.phase === "stopped" ? current : { phase: "stopped", message }));
    });
    return () => {
      live = false;
    };
  }, [config]);

  if (!config) {
    return (
      <Centered>
        <h1 className="text-title font-semibold">Bridge admin</h1>
        <p className="text-ui text-muted-foreground">This page is not set up to reach Bridge Cloud.</p>
      </Centered>
    );
  }
  if (state.phase === "starting") {
    return (
      <Centered>
        <SkeletonRegion label="Signing in">
          <SkeletonRows rows={2} />
        </SkeletonRegion>
      </Centered>
    );
  }
  if (state.phase === "signed-out") {
    return (
      <Centered>
        <h1 className="text-title font-semibold">Bridge admin</h1>
        <p className="text-ui text-muted-foreground">You are signed out.</p>
        <div>
          <Button onClick={() => void beginSignIn(config, "/")}>Sign in</Button>
        </div>
      </Centered>
    );
  }
  if (state.phase === "stopped") {
    return (
      <Centered>
        <h1 className="text-title font-semibold">Bridge admin</h1>
        <p className="text-ui text-muted-foreground" role="alert">
          {state.message}
        </p>
        <div>
          <Button onClick={() => void beginSignIn(config, "/")}>Sign in again</Button>
        </div>
      </Centered>
    );
  }
  const { api, session } = state;
  return (
    <Console
      api={api}
      email={session.user.email}
      name={session.user.name}
      onSignOut={() => void signOut(api, session.signOutUrl())}
    />
  );
}
