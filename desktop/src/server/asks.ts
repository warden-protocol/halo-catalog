import { randomBytes } from "node:crypto";
import type { ConfirmView } from "../shared/api.js";

/**
 * Questions only a person at the interface can answer: "confirm this transaction" and "which
 * folder?". In the Mac app these are native dialogs; here the server sends the question to the
 * open pages and waits for one of them to post an answer. With no page open, or no answer in
 * time, the answer is no.
 */

export type Ask =
  | { kind: "confirm"; message: string; detail: string; button: string; view: ConfirmView }
  | { kind: "folder"; title: string; roots: string[]; suggestion: string };

export type AskEvent = Ask & { id: string };

/** What a validator makes of a posted answer: the value to resolve with, or a message to show and keep asking. */
export type Judged<T> = { ok: true; value: T } | { ok: false; error: string };

interface Pending {
  ask: AskEvent;
  judge: (answer: unknown) => Promise<Judged<unknown>> | Judged<unknown>;
  resolve: (value: unknown) => void;
  timer: NodeJS.Timeout;
}

export const ASK_TIMEOUT_MS = 3 * 60 * 1000;

export class Asks {
  private pending = new Map<string, Pending>();

  constructor(
    private readonly emit: (ask: AskEvent) => void,
    private readonly listeners: () => number,
    private readonly timeoutMs = ASK_TIMEOUT_MS,
  ) {}

  /** Ask, and resolve with what `judge` accepts; `fallback` when nobody answers. */
  ask<T>(ask: Ask, judge: (answer: unknown) => Promise<Judged<T>> | Judged<T>, fallback: T): Promise<T> {
    if (this.listeners() === 0) return Promise.resolve(fallback);
    const id = randomBytes(12).toString("hex");
    const event = { ...ask, id } as AskEvent;
    return new Promise<T>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(fallback);
      }, this.timeoutMs);
      this.pending.set(id, { ask: event, judge, resolve: resolve as (v: unknown) => void, timer });
      this.emit(event);
    });
  }

  /** Questions still open, for a page that connects while one is waiting. */
  open(): AskEvent[] {
    return [...this.pending.values()].map((p) => p.ask);
  }

  /** A page's answer. Returns an error message when it isn't accepted (the question stays open). */
  async answer(id: unknown, answer: unknown): Promise<string | null> {
    const p = typeof id === "string" ? this.pending.get(id) : undefined;
    if (!p) return "This question is no longer open.";
    const judged = await p.judge(answer);
    if (!judged.ok) return judged.error;
    if (!this.pending.delete(p.ask.id)) return "This question is no longer open.";
    clearTimeout(p.timer);
    p.resolve(judged.value);
    return null;
  }
}
