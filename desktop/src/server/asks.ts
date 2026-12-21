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

/** Why a question got no answer: no page was open to ask, or nobody answered in time. */
export type Unanswered = "nobody" | "timeout";

interface Pending {
  ask: AskEvent;
  judge: (answer: unknown) => Promise<Judged<unknown>> | Judged<unknown>;
  resolve: (value: unknown) => void;
  fallback: (why: Unanswered) => unknown;
  timer: NodeJS.Timeout | null;
}

export const ASK_TIMEOUT_MS = 3 * 60 * 1000;

/**
 * One question at a time, in the order they were asked: the next one goes to the pages once the
 * one before is answered, and its time to answer starts then. Several models shared at once each
 * get their full time, instead of the later ones running out while the first is on screen.
 */
export class Asks {
  private pending = new Map<string, Pending>();
  private queue: Pending[] = [];
  private current: Pending | null = null;

  constructor(
    private readonly emit: (ask: AskEvent) => void,
    private readonly listeners: () => number,
    private readonly timeoutMs = ASK_TIMEOUT_MS,
    /** A question on screen is closed (answered, or out of time): pages stop showing it. */
    private readonly closed: (id: string) => void = () => {},
  ) {}

  /** Ask, and resolve with what `judge` accepts; `fallback` (or what it returns for the reason) when nobody answers. */
  ask<T>(ask: Ask, judge: (answer: unknown) => Promise<Judged<T>> | Judged<T>, fallback: T | ((why: Unanswered) => T)): Promise<T> {
    const unanswered = (why: Unanswered) => (typeof fallback === "function" ? (fallback as (why: Unanswered) => T)(why) : fallback);
    if (this.listeners() === 0) return Promise.resolve(unanswered("nobody"));
    const id = randomBytes(12).toString("hex");
    const event = { ...ask, id } as AskEvent;
    return new Promise<T>((resolve) => {
      const p: Pending = { ask: event, judge, resolve: resolve as (v: unknown) => void, fallback: unanswered, timer: null };
      this.pending.set(id, p);
      this.queue.push(p);
      this.next();
    });
  }

  /** Put the next waiting question on screen, if none is. */
  private next(): void {
    while (!this.current && this.queue.length) {
      const p = this.queue.shift()!;
      if (this.listeners() === 0) {
        this.pending.delete(p.ask.id);
        p.resolve(p.fallback("nobody"));
        continue;
      }
      this.current = p;
      p.timer = setTimeout(() => this.finish(p, p.fallback("timeout")), this.timeoutMs);
      this.emit(p.ask);
    }
  }

  private finish(p: Pending, value: unknown): void {
    if (!this.pending.delete(p.ask.id)) return;
    if (p.timer) clearTimeout(p.timer);
    if (this.current === p) {
      this.current = null;
      this.closed(p.ask.id);
    }
    p.resolve(value);
    this.next();
  }

  /** The question on screen, for a page that connects while it is waiting. */
  open(): AskEvent[] {
    return this.current ? [this.current.ask] : [];
  }

  /** A page's answer. Returns an error message when it isn't accepted (the question stays open). */
  async answer(id: unknown, answer: unknown): Promise<string | null> {
    const p = typeof id === "string" ? this.pending.get(id) : undefined;
    if (!p || p !== this.current) return "This question is no longer open.";
    const judged = await p.judge(answer);
    if (!judged.ok) return judged.error;
    if (!this.pending.has(p.ask.id)) return "This question is no longer open.";
    this.finish(p, judged.value);
    return null;
  }
}
