import { useEffect, useState } from "react";
import { bridgeApi } from "./api";
import type { PrewarmChatParams } from "./protocol/generated/protocol";

/** What a prewarm asks for: the draft's settings, without its reservation. */
export type ChatPrewarmRequest = Omit<PrewarmChatParams, "reservedId">;

/** A settings change is sent this long after the last one, so a burst of picker changes is one call. A draft's first call does not wait. */
export const PREWARM_DEBOUNCE_MS = 400;
/** While the person types, the warm process is touched at most this often; the host keeps it 3 minutes idle. */
export const PREWARM_TOUCH_MS = 60_000;

export type ChatPrewarm = {
  /** The person showed intent on the new-chat surface: New Chat, or a keystroke. */
  arm: () => void;
  /** A keystroke in the draft composer: arms on the first, then touches at most once a minute. */
  touch: () => void;
  /** Send: hand over the reservation and stop calling. */
  consume: () => string | undefined;
  /** The Send failed and the draft stays open: take the reservation back. */
  restore: (reservedId: string | undefined) => void;
};

function quietly(what: string) {
  return (error: unknown) => {
    // A missed prewarm is a cold launch, never an error the person sees.
    console.debug(`[chat-prewarm] ${what} failed`, error);
  };
}

const RESOLVING = "resolving";
const INELIGIBLE = "ineligible";

/**
 * One new-chat draft's prewarm: when to ask the host for a warm
 * harness, under which reservation, and when to let it go. Plain state, no
 * React, so the timing rules read in one place.
 */
class DraftPrewarm implements ChatPrewarm {
  private open = false;
  private request: ChatPrewarmRequest | null | undefined = undefined;
  private key = RESOLVING;
  private armed = false;
  /** This draft has asked for a warm process, so what follows is a change. */
  private asked = false;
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
      // The draft closed: selected chat, another view, or Send. A sent
      // reservation was already handed over, so this cancels only a live one.
      this.armed = false;
      this.asked = false;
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
    // Even the first call goes out after the click has rendered: New Chat arms
    // before its own draft's settings are here.
    this.timer = setTimeout(() => { this.timer = undefined; this.send(); }, this.asked ? PREWARM_DEBOUNCE_MS : 0);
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
      // One call at a time, so a draft never holds two reservations; the
      // latest settings go out when this one answers.
      this.again = true;
      return;
    }
    this.asked = true;
    this.inFlight = true;
    this.lastCall = Date.now();
    const asked = this.reserved;
    void bridgeApi.prewarmChat({ ...request, ...(asked ? { reservedId: asked } : {}) }).then(answer => {
      if (answer.unsupported) this.unsupported = true;
      if (answer.outcome === "skipped" && answer.reason === "consumed" && this.reserved === asked) this.reserved = undefined;
      const id = answer.reservedId ?? undefined;
      if (!id) return;
      // The draft was sent, closed or became ineligible while this was in
      // flight: the reservation is nobody's, so it is released now rather
      // than left to the host's idle timeout.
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

/**
 * Start the harness for a new chat while the person is still typing
 * its first message (testing/perf-prewarm-claude-launch.md).
 *
 * `open` is whether the new-chat surface is showing. `request` is the draft's
 * prewarm request, `null` when the draft cannot be warmed (another harness,
 * Auto mode, a worktree, an agent, a carry), and `undefined` while its
 * settings are still resolving. Nothing is asked until the draft is armed, so
 * the landing surface at app start never boots a harness.
 */
export function useChatPrewarm(open: boolean, request: ChatPrewarmRequest | null | undefined): ChatPrewarm {
  const [draft] = useState(() => new DraftPrewarm());
  // Every render: `update` compares the serialized request itself.
  useEffect(() => { draft.update(open, request); });
  useEffect(() => () => draft.dispose(), [draft]);
  return draft;
}
