import { exports } from "cloudflare:workers";
import type { FakeWorkOS } from "./helpers";

let fakeSeq = 0;

/**
 * The WorkOS management API as enterprise sign-in uses it: organizations,
 * users found by email, organization memberships, and Admin Portal links.
 * Answers only requests made with the test API key, like WorkOS.
 */
export class WorkosDirectoryFake {
  readonly orgs = new Map<string, { id: string; name: string }>();
  readonly users = new Map<string, { id: string; email: string; email_verified: boolean }>();
  readonly memberships = new Map<
    string,
    { id: string; user_id: string; organization_id: string; status: string; directory_managed: boolean }
  >();
  readonly portalRequests: Record<string, unknown>[] = [];
  /** SSO connections and directories, as WorkOS lists them. */
  readonly connections: Record<string, unknown>[] = [];
  readonly directories: Record<string, unknown>[] = [];
  failNext = false;
  /** Paths that answer 500 until cleared. */
  readonly failPaths = new Set<string>();
  /** Runs when a user list by email is asked for: lets a test land a change mid-request. */
  onListUsers: (() => Promise<void>) | null = null;

  /** Ids stay unique across a file's tests, which share one D1. */
  private next(prefix: string): string {
    fakeSeq += 1;
    return `${prefix}_${fakeSeq.toString().padStart(5, "0")}`;
  }

  /** An AuthKit user. */
  addUser(id: string, email: string, emailVerified = true): void {
    this.users.set(id, { id, email, email_verified: emailVerified });
  }

  /** A membership in a WorkOS organization, as Directory Provisioning or SSO makes one. */
  addMembership(userId: string, organizationId: string, status = "active", directoryManaged = true): string {
    const id = this.next("om");
    this.memberships.set(id, {
      id,
      user_id: userId,
      organization_id: organizationId,
      status,
      directory_managed: directoryManaged,
    });
    return id;
  }

  setMembershipStatus(userId: string, organizationId: string, status: string): void {
    for (const membership of this.memberships.values()) {
      if (membership.user_id === userId && membership.organization_id === organizationId) {
        membership.status = status;
      }
    }
  }

  install(workos: FakeWorkOS): void {
    workos.other = async (request: Request) => {
      const url = new URL(request.url);
      if (url.origin !== "https://api.workos.com") return null;
      if (url.pathname.startsWith("/sso/jwks/") || url.pathname.endsWith("/.well-known/openid-configuration")) {
        return null;
      }
      if (request.headers.get("authorization") !== "Bearer sk_test_bridge_cloud_secret") {
        return Response.json({ message: "unauthorized" }, { status: 401 });
      }
      if (this.failNext || this.failPaths.has(url.pathname)) {
        this.failNext = false;
        return new Response("secret upstream error body", { status: 500 });
      }

      if (request.method === "POST" && url.pathname === "/organizations") {
        const body = (await request.json()) as { name: string };
        const org = { id: this.next("org_workos"), name: body.name };
        this.orgs.set(org.id, org);
        return Response.json(org, { status: 201 });
      }
      if (request.method === "POST" && url.pathname === "/user_management/organization_memberships") {
        const body = (await request.json()) as { user_id: string; organization_id: string };
        const id = this.addMembership(body.user_id, body.organization_id, "active", false);
        return Response.json(this.memberships.get(id), { status: 201 });
      }
      if (request.method === "GET" && url.pathname === "/user_management/organization_memberships") {
        const userId = url.searchParams.get("user_id");
        const orgId = url.searchParams.get("organization_id");
        const statuses = (url.searchParams.get("statuses") ?? "active").split(",");
        const data = [...this.memberships.values()].filter(
          (m) =>
            (!userId || m.user_id === userId) &&
            (!orgId || m.organization_id === orgId) &&
            statuses.includes(m.status),
        );
        return Response.json({ object: "list", data });
      }
      if (request.method === "GET" && url.pathname.startsWith("/user_management/users/")) {
        const user = this.users.get(decodeURIComponent(url.pathname.slice("/user_management/users/".length)));
        if (!user) return Response.json({ message: "not found" }, { status: 404 });
        return Response.json({ object: "user", ...user });
      }
      if (request.method === "GET" && url.pathname === "/user_management/users") {
        await this.onListUsers?.();
        const email = url.searchParams.get("email");
        const data = [...this.users.values()].filter((user) => user.email.toLowerCase() === email?.toLowerCase());
        return Response.json({ object: "list", data, list_metadata: {} });
      }
      if (request.method === "GET" && (url.pathname === "/connections" || url.pathname === "/directories")) {
        const list = url.pathname === "/connections" ? this.connections : this.directories;
        const orgId = url.searchParams.get("organization_id");
        return Response.json({ object: "list", data: list.filter((item) => item.organization_id === orgId), list_metadata: {} });
      }
      if (request.method === "POST" && url.pathname === "/portal/generate_link") {
        const body = (await request.json()) as Record<string, unknown>;
        this.portalRequests.push(body);
        return Response.json({ link: `https://setup.workos.test/init?token=${this.next("portal")}` });
      }
      return null;
    };
  }
}

export const WEBHOOK_SECRET = "whsec_test_bridge_cloud";

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface DeliverOptions {
  /** Milliseconds since the epoch in the signature. */
  at?: number;
  secret?: string;
  /** Replaces the whole header. */
  header?: string | null;
  /** Sign this, but send `body`. */
  signedBody?: string;
}

/** What the Worker's `fetch` takes: a request as the edge hands it over. */
type IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

/** A webhook delivery signed the way WorkOS signs one. */
export async function signedRequest(body: string, options: DeliverOptions = {}): Promise<IncomingRequest> {
  const at = options.at ?? Date.now();
  const mac = await hmacHex(options.secret ?? WEBHOOK_SECRET, `${at}.${options.signedBody ?? body}`);
  const headers = new Headers({ "content-type": "application/json" });
  const header = options.header === undefined ? `t=${at}, v1=${mac}` : options.header;
  if (header !== null) headers.set("workos-signature", header);
  return new Request("https://cloud.test/v1/webhooks/workos", { method: "POST", headers, body }) as IncomingRequest;
}

let eventSeq = 0;

/** A fresh, valid WorkOS event id. */
export function eventId(): string {
  eventSeq += 1;
  return `event_test${Date.now().toString(36)}${eventSeq.toString().padStart(5, "0")}`;
}

export interface Delivered {
  status: number;
  body: Record<string, unknown>;
}

export async function deliver(
  event: string,
  data: Record<string, unknown>,
  options: DeliverOptions & { id?: string; createdAt?: string } = {},
): Promise<Delivered> {
  const body = JSON.stringify({
    object: "event",
    id: options.id ?? eventId(),
    event,
    data,
    created_at: options.createdAt ?? new Date().toISOString(),
  });
  const response = await exports.default.fetch(await signedRequest(body, options));
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}
