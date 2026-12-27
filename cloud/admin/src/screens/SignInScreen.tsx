import { type ReactNode, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { PortalIntent, SetupStatus, SignInStatus } from "../api";
import type { ScreenProps } from "../Console";
import { Heading, Notice } from "../ui";

const PORTAL: Record<PortalIntent, string> = {
  sso: "Set up single sign-on",
  dsync: "Set up directory sync",
  domain_verification: "Verify a domain",
};

export const UNAVAILABLE = "WorkOS did not report this just now. Reload to try again.";
/** How long an Admin Portal link works. */
const LINK_LIFETIME_MS = 5 * 60_000;

/** One thing to connect: what it is, where it stands, and the button that sets it up. */
function SetupCard({ title, action, children }: { title: string; action: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col rounded-card border border-border p-5">
      <h2 className="text-sm font-semibold">{title}</h2>
      <div className="mt-2 mb-5 grow">{children}</div>
      <div>{action}</div>
    </div>
  );
}

function StatusList({ empty, items }: { empty: string; items: SetupStatus[] | null }) {
  return (
    <>
      {items === null ? (
        <p className="text-ui text-muted-foreground">{UNAVAILABLE}</p>
      ) : items.length === 0 ? (
        <p className="text-ui text-muted-foreground">{empty}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((item, index) => (
            <li key={`${item.type}-${index}`} className="flex flex-wrap items-center gap-2 text-ui">
              <span>{item.name || item.type}</span>
              <span className="text-muted-foreground">{item.type}</span>
              <Badge variant={item.state === "active" || item.state === "linked" ? "outline" : "muted"}>{item.state}</Badge>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function SignInScreen({ api, org }: ScreenProps) {
  const [status, setStatus] = useState<SignInStatus | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [opening, setOpening] = useState<PortalIntent | null>(null);
  const [portalError, setPortalError] = useState<unknown>(null);
  // The link stays on screen as well: Safari blocks a tab opened after a round trip.
  const [link, setLink] = useState<string | null>(null);

  useEffect(() => {
    if (!link) return;
    const timer = setTimeout(() => setLink(null), LINK_LIFETIME_MS);
    return () => clearTimeout(timer);
  }, [link]);

  useEffect(() => {
    let live = true;
    api.signInStatus(org.id).then(
      (answer) => live && setStatus(answer),
      (failure: unknown) => live && setError(failure),
    );
    return () => {
      live = false;
    };
  }, [api, org.id]);

  const open = async (intent: PortalIntent) => {
    if (opening) return;
    setOpening(intent);
    setPortalError(null);
    setLink(null);
    try {
      const url = await api.portalLink(org.id, intent);
      setLink(url);
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (failure) {
      setPortalError(failure);
    } finally {
      setOpening(null);
    }
  };

  const setup = (intent: PortalIntent) => (
    <Button variant="outline" disabled={opening !== null} className={pendingClass(opening === intent) || undefined} onClick={() => void open(intent)}>
      {PORTAL[intent]}
    </Button>
  );

  return (
    <section aria-labelledby="sign-in-title">
      <Heading
        id="sign-in-title"
        title="Sign-in and directory"
        description="Connect your identity provider so people sign in with it, and your directory so people and teams stay in step."
      />
      {link ? (
        <p className="mb-4 text-ui" role="status">
          If no tab opened,{" "}
          <a
            href={link}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-2 hover:text-foreground"
            onClick={() => setLink(null)}
          >
            open the WorkOS setup page
          </a>
          .
        </p>
      ) : null}
      <div className="mb-4 flex flex-col gap-2 empty:hidden">
        <Notice error={portalError} />
        <Notice error={error} />
      </div>
      {status === null && !error ? (
        <SkeletonRegion label="Sign-in and directory">
          <SkeletonRows rows={3} />
        </SkeletonRegion>
      ) : status ? (
        <div className="grid gap-4 @min-[760px]/main:grid-cols-3">
          <SetupCard title="Domains" action={setup("domain_verification")}>
            {status.domains.length === 0 ? (
              <p className="text-ui text-muted-foreground">No domains yet.</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {status.domains.map((domain) => (
                  <li key={domain.domain} className="flex flex-wrap items-center gap-2 text-ui">
                    <span>{domain.domain}</span>
                    <Badge variant={domain.verified ? "outline" : "muted"}>{domain.verified ? "Verified" : "Not verified"}</Badge>
                  </li>
                ))}
              </ul>
            )}
          </SetupCard>
          <SetupCard title="Single sign-on" action={setup("sso")}>
            <StatusList empty="No identity provider connected." items={status.connections} />
          </SetupCard>
          <SetupCard title="Directory" action={setup("dsync")}>
            <StatusList empty="No directory connected." items={status.directories} />
          </SetupCard>
        </div>
      ) : error ? (
        // The status did not load; setting something up does not need it.
        <div className="flex flex-wrap gap-2">
          {setup("domain_verification")}
          {setup("sso")}
          {setup("dsync")}
        </div>
      ) : null}
      <p className="mt-4 text-meta text-muted-foreground">Each button opens the WorkOS setup page in a new tab. The link works for five minutes.</p>
    </section>
  );
}
