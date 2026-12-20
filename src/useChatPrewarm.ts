import { useEffect, useState } from "react";
import { bridgeApi } from "./api";
import type { PrewarmChatParams } from "./protocol/generated/protocol";

export type ChatPrewarmRequest = Omit<PrewarmChatParams, "reservedId">;

export const PREWARM_DEBOUNCE_MS = 400;
export const PREWARM_TOUCH_MS = 60_000;

export type ChatPrewarm = {
  arm: () => void;
  touch: () => void;
  consume: () => string | undefined;
  restore: (reservedId: string | undefined) => void;
};

function quietly(what: string) {
  return (error: unknown) => {
    console.debug(`[chat-prewarm] ${what} failed`, error);
  };
}

const RESOLVING = "resolving";
const INELIGIBLE = "ineligible";

class DraftPrewarm implements ChatPrewarm {
  private open = false;
  private request: ChatPrewarmRequest | null | undefined = undefined;
  private key = RESOLVING;
  private armed = false;
  private reserved: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastCall = 0;
  private inFlight = false;
  private again = false;
  private sent = false;
  private unsupported = false;

  update(open: boolean, request: ChatPrewarmRequest | null | undefined) {
    this.request = request;
    const key = request ? JSON.stringify(request) : request === null ? INELIGIBLE : RESOLVING;
    if (open === this.open && key === this.key) return;
    const closed = this.open && !open;
    this.open = open;
    this.key = key;
    if (closed) {
      this.armed = false;
      this.sent = false;
      this.cancel();
      return;
    }
    this.reconcile();
  }

  private reconcile() {
    if (!this.open || !this.armed || this.sent) return;
    if (this.key === INELIGIBLE) { this.cancel(); return; }
    this.stopTimer();
    if (this.key === RESOLVING) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.send(); }, PREWARM_DEBOUNCE_MS);
  }

  private stopTimer() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private cancel() {
    this.stopTimer();
    this.again = false;
    const id = this.reserved;
    this.reserved = undefined;
    if (id) void bridgeApi.cancelChatPrewarm(id).catch(quietly("cancel"));
  }

  private send() {
    const request = this.request;
    if (!request || this.sent || this.unsupported) return;
    if (this.inFlight) {
      this.again = true;
      return;
    }
    this.inFlight = true;
    this.lastCall = Date.now();
    const asked = this.reserved;
    void bridgeApi.prewarmChat({ ...request, ...(asked ? { reservedId: asked } : {}) }).then(answer => {
      if (answer.unsupported) this.unsupported = true;
      if (answer.outcome === "skipped" && answer.reason === "consumed" && this.reserved === asked) this.reserved = undefined;
      const id = answer.reservedId ?? undefined;
      if (!id) return;
      if (this.sent || !this.open || this.key === INELIGIBLE) {
        if (id !== this.reserved) void bridgeApi.cancelChatPrewarm(id).catch(quietly("cancel"));
        return;
      }
      this.reserved = id;
    }).catch(quietly("prewarm")).finally(() => {
      this.inFlight = false;
      if (this.again) {
        this.again = false;
        this.send();
      }
    });
  }

  arm = () => {
    if (this.armed) return;
    this.armed = true;
    this.reconcile();
  };

  touch = () => {
    if (!this.armed) { this.arm(); return; }
    if (!this.open || this.sent || this.timer !== undefined || !this.reserved) return;
    if (Date.now() - this.lastCall >= PREWARM_TOUCH_MS) this.send();
  };

  consume = () => {
    this.sent = true;
    this.stopTimer();
    this.again = false;
    const id = this.reserved;
    this.reserved = undefined;
    return id;
  };

  restore = (id: string | undefined) => {
    this.sent = false;
    if (id && !this.reserved) this.reserved = id;
  };

  dispose() {
    this.armed = false;
    this.cancel();
  }
}

export function useChatPrewarm(open: boolean, request: ChatPrewarmRequest | null | undefined): ChatPrewarm {
  const [draft] = useState(() => new DraftPrewarm());
  useEffect(() => { draft.update(open, request); });
  useEffect(() => () => draft.dispose(), [draft]);
  return draft;
}
