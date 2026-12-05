import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { PortalIntent, SetupStatus, SignInStatus } from "../api";
import type { ScreenProps } from "../Console";
import { Heading, Notice } from "../ui";

const PORTAL: { intent: PortalIntent; label: string }[] = [
  { intent: "sso", label: "Set up single sign-on" },
  { intent: "dsync", label: "Set up directory sync" },
  { intent: "domain_verification", label: "Verify a domain" },
];

export const UNAVAILABLE = "WorkOS did not report this just now. Reload to try again.";
/** How long an Admin Portal link works. */
const LINK_LIFETIME_MS = 5 * 60_000;

function StatusList({ title, empty, items }: { title: string; empty: string; items: SetupStatus[] | null }) {
  return (
    <div className="rounded-card border border-border p-4">
      <h2 className="text-body font-medium">{title}</h2>
      {items === null ? (
        <p className="mt-2 text-ui text-muted-foreground">{UNAVAILABLE}</p>
      ) : items.length === 0 ? (
        <p className="mt-2 text-ui text-muted-foreground">{empty}</p>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {items.map((item, index) => (
            <li key={`${item.type}-${index}`} className="flex flex-wrap items-center gap-2 text-ui">
              <span>{item.name || item.type}</span>
              <span className="text-muted-foreground">{item.type}</span>
              <Badge variant={item.state === "active" || item.state === "linked" ? "outline" : "muted"}>{item.state}</Badge>
            </li>
          ))}
        </ul>
      )}
    </div>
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

  return (
    <section aria-labelledby="sign-in-title">
      <Heading
        id="sign-in-title"
        title="Sign-in and directory"
        description="Connect your identity provider so people sign in with it, and your directory so people and teams stay in step."
      />
      <div className="mb-5 flex flex-wrap gap-2">
        {PORTAL.map(({ intent, label }) => (
          <Button
            key={intent}
            variant="outline"
            disabled={opening !== null}
            className={pendingClass(opening === intent) || undefined}
            onClick={() => void open(intent)}
          >
            {label}
          </Button>
        ))}
      </div>
      <p className="mb-4 text-meta text-muted-foreground">
        Each button opens the WorkOS setup page in a new tab. The link works for five minutes.
      </p>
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
      <div className="mb-4 flex flex-col gap-2">
        <Notice error={portalError} />
        <Notice error={error} />
      </div>
      {status === null && !error ? (
        <SkeletonRegion label="Sign-in and directory">
          <SkeletonRows rows={3} />
        </SkeletonRegion>
      ) : status ? (
        <div className="grid gap-4 md:grid-cols-3">
          <div className="rounded-card border border-border p-4">
            <h2 className="text-body font-medium">Domains</h2>
            {status.domains.length === 0 ? (
              <p className="mt-2 text-ui text-muted-foreground">No domains yet.</p>
            ) : (
              <ul className="mt-2 flex flex-col gap-2">
                {status.domains.map((domain) => (
                  <li key={domain.domain} className="flex flex-wrap items-center gap-2 text-ui">
                    <span>{domain.domain}</span>
                    <Badge variant={domain.verified ? "outline" : "muted"}>{domain.verified ? "Verified" : "Not verified"}</Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <StatusList title="Single sign-on" empty="No identity provider connected." items={status.connections} />
          <StatusList title="Directory" empty="No directory connected." items={status.directories} />
        </div>
      ) : null}
    </section>
  );
}
