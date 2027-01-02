import type { Membership } from "../../../shared/cloud-projects/rights";
import type { Account } from "./account";
import type { Chat } from "./chat";
import type { Operator } from "./operator";
import type { Project } from "./project";

export interface Env {
  /** One per person: their GitHub connection and the list of their projects. */
  ACCOUNT: DurableObjectNamespace<Account>;
  /** One per project: its setup, keys and websites. */
  PROJECT: DurableObjectNamespace<Project>;
  /** One per chat: its computer, conversation and pull request. */
  CHAT: DurableObjectNamespace<Chat>;
  /** Exactly one: the GitHub App this deployment acts as, and the plain computer it copies. */
  OPERATOR: DurableObjectNamespace<Operator>;
  /** The Bridge Cloud API, which knows organizations (`CloudAccess` in `cloud/src/cloud-access.ts`). Unset, nobody has rights in one. */
  CLOUD?: { membership(person: string, org: string): Promise<Membership | null> };
  /** Comma-separated WorkOS client ids whose tokens this Worker accepts. */
  WORKOS_CLIENT_IDS: string;
  /** This Worker's own origin, which GitHub sends people back to. */
  PUBLIC_ORIGIN: string;
  /** Comma-separated WorkOS person ids that may use projects. Empty lets nobody in. */
  ALLOWED_PEOPLE?: string;
  /** The people among them who may create this deployment's GitHub App. */
  OPERATORS?: string;
  /** Where the Bridge server for the computers is, up to the processor's name. The released one unless set. */
  SERVER_ARCHIVE?: string;
  /** Makes and controls the computers. Never sent to one. */
  SPRITES_TOKEN?: string;
  /** Base64 of 32 random bytes: every stored secret is encrypted under a key derived from it. */
  KEY_SECRET?: string;
}
