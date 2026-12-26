// The report form for a public page (A12): a reason, an optional note, and a
// Turnstile check. Posts to the page's own `/report`; the answer is the same
// whether or not the page still opens.

import { useEffect, useRef, useState } from "react";
import { Flag } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";

export const REASONS = [
  { value: "phishing", label: "Phishing or a scam" },
  { value: "malware", label: "Malware or a harmful download" },
  { value: "harassment", label: "Harassment or hate" },
  { value: "copyright", label: "Copyright infringement" },
  { value: "pii", label: "Someone's private information" },
  { value: "other", label: "Something else" },
] as const;

const DETAIL_MAX = 1_000;
const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

interface TurnstileOptions {
  sitekey: string;
  action: string;
  theme: "auto";
  callback: (token: string) => void;
  "expired-callback": () => void;
  "error-callback": () => void;
  "timeout-callback": () => void;
}

interface Turnstile {
  render(container: HTMLElement, options: TurnstileOptions): string;
  reset(id?: string): void;
  remove(id: string): void;
}

declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

let loading: Promise<Turnstile> | null = null;

/** Load `api.js` once; a failed load is forgotten, so the next mount tries again. */
function loadTurnstile(): Promise<Turnstile> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  loading ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = TURNSTILE_SCRIPT;
    script.async = true;
    script.addEventListener("load", () => {
      if (window.turnstile) return resolve(window.turnstile);
      // Loaded but empty (a blocker's stub): drop the tag so a retry adds a fresh one.
      script.remove();
      reject(new Error("turnstile"));
    });
    script.addEventListener("error", () => {
      script.remove();
      reject(new Error("turnstile"));
    });
    document.head.append(script);
  }).catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}

type Sent = "idle" | "sending" | "sent" | "failed" | "busy" | "check";

/** The refusal's `error` code, or null when the body is not ours (a proxy's page, say). */
async function errorOf(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === "string" ? body.error : null;
  } catch {
    return null;
  }
}

/** Where the reading page is, from `/p/<token>/report`. */
export function pageOf(pathname: string): string {
  return pathname.replace(/\/report\/?$/, "");
}

export function Report({ title, siteKey }: { title: string; siteKey: string | null }) {
  const [reason, setReason] = useState<string>("");
  const [detail, setDetail] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [sent, setSent] = useState<Sent>("idle");
  const [widget, setWidget] = useState<"loading" | "ready" | "failed" | "stuck">("loading");
  const box = useRef<HTMLDivElement>(null);
  const id = useRef<string | null>(null);
  // Set before the first await: a second click in the same tick sends nothing.
  const inFlight = useRef(false);
  // Turnstile throws on an id it no longer knows; neither call may break the form.
  const resetWidget = () => {
    try {
      if (window.turnstile && id.current) window.turnstile.reset(id.current);
    } catch {
      // Gone already; the next render makes a new one.
    }
  };
  const removeWidget = () => {
    try {
      if (window.turnstile && id.current) window.turnstile.remove(id.current);
    } catch {
      // Gone already.
    }
    id.current = null;
  };
  useEffect(() => {
    if (!siteKey) return;
    let live = true;
    const mount = async () => {
      try {
        const turnstile = await loadTurnstile();
        if (!live || !box.current || id.current) return;
        // An error or a timeout leaves no token; say so and offer a retry rather than a Send button that never wakes.
        const stuck = () => {
          if (!live) return;
          setToken(null);
          setWidget("stuck");
        };
        // Ready before render: an error Turnstile reports during render() must stay shown.
        setWidget("ready");
        id.current = turnstile.render(box.current, {
          sitekey: siteKey,
          action: "report",
          theme: "auto",
          callback: (value) => {
            if (!live) return;
            setToken(value);
            setWidget("ready");
          },
          "expired-callback": () => {
            if (live) setToken(null);
          },
          "error-callback": stuck,
          "timeout-callback": stuck,
        });
      } catch {
        if (live) setWidget("failed");
      }
    };
    void mount();
    return () => {
      live = false;
      removeWidget();
    };
  }, [siteKey]);
  const retryCheck = () => {
    resetWidget();
    setWidget("ready");
  };
  const back = pageOf(window.location.pathname);
  if (!siteKey) {
    return (
      <Shell>
        <p className="text-ui text-muted-foreground">Reporting isn't available here right now.</p>
        <a className="text-ui text-foreground underline" href={back}>
          Back to the page
        </a>
      </Shell>
    );
  }
  if (sent === "sent") {
    return (
      <Shell>
        <h1 className="text-heading font-semibold">Thanks for the report</h1>
        <p className="text-ui text-muted-foreground">We'll look at this page. You won't hear back, and the page's owner won't see who reported it.</p>
        <a className="text-ui text-foreground underline" href={back}>
          Back to the page
        </a>
      </Shell>
    );
  }
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!reason || !token || inFlight.current) return;
    inFlight.current = true;
    setSent("sending");
    try {
      const response = await fetch(window.location.pathname, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason, detail, turnstile: token }),
        credentials: "omit",
      });
      if (response.status === 202) {
        // Accepted: inFlight stays set so nothing else is sent, and the
        // widget goes before the thanks replaces the form it lived in.
        removeWidget();
        setToken(null);
        setSent("sent");
        return;
      }
      setSent(response.status === 429 ? "busy" : (await errorOf(response)) === "turnstile_failed" ? "check" : "failed");
    } catch {
      setSent("failed");
    }
    inFlight.current = false;
    setToken(null);
    resetWidget();
  };
  return (
    <Shell>
      <div className="flex flex-col gap-1">
        <h1 className="text-heading font-semibold">Report this page</h1>
        <p className="text-ui text-muted-foreground">{title || "Untitled"}</p>
      </div>
      <form className="flex flex-col gap-5" onSubmit={(event) => void submit(event)}>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-ui font-medium">What's wrong with it?</legend>
          <RadioGroup value={reason} onValueChange={(value) => setReason(String(value))} aria-label="Reason">
            <div className="flex flex-col gap-2">
              {REASONS.map((item) => (
                <label key={item.value} className="flex items-center gap-2 text-ui">
                  <Radio value={item.value} />
                  {item.label}
                </label>
              ))}
            </div>
          </RadioGroup>
        </fieldset>
        <label className="flex flex-col gap-2 text-ui font-medium">
          Anything else we should know? (optional)
          <Textarea value={detail} maxLength={DETAIL_MAX} rows={4} onChange={(event) => setDetail(event.target.value)} />
        </label>
        <div ref={box} aria-label="Bot check" className="min-h-16" />
        {widget === "failed" && <p role="alert" className="text-ui text-destructive">The bot check didn't load. Turn off blockers for this page and reload.</p>}
        {widget === "stuck" && (
          <div className="flex items-center gap-3">
            <p role="alert" className="text-ui text-destructive">The bot check stopped.</p>
            <Button type="button" variant="outline" size="compact" onClick={retryCheck}>
              Try the check again
            </Button>
          </div>
        )}
        {sent === "check" && <p role="alert" className="text-ui text-destructive">The bot check didn't pass. Try it again.</p>}
        {sent === "busy" && <p role="alert" className="text-ui text-destructive">Too many reports from here. Wait a minute and try again.</p>}
        {sent === "failed" && <p role="alert" className="text-ui text-destructive">Couldn't send the report. Try again.</p>}
        <div className="flex items-center gap-3">
          <Button type="submit" loading={sent === "sending"} disabled={!reason || !token}>
            Send report
          </Button>
          <a className="text-ui text-muted-foreground underline" href={back}>
            Cancel
          </a>
        </div>
      </form>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-6 px-6 py-10">
      <Flag size={20} aria-hidden="true" className="text-muted-foreground" />
      {children}
    </main>
  );
}
