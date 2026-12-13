import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/**
 * Who may use the server's web interface: whoever knows the admin password. A successful login
 * gets a random session token in an HttpOnly, SameSite=Strict cookie; sessions live in memory and
 * end when the server restarts or after a while without use. Wrong passwords are slowed down per
 * caller and overall, so the password can't be guessed over the network at any useful rate.
 */

export const SESSION_COOKIE = "halo_session";
export const SESSION_IDLE_MS = 7 * 24 * 3600 * 1000;
const MAX_SESSIONS = 64;
/** Failed logins allowed per caller in the window, then per server. */
const WINDOW_MS = 10 * 60 * 1000;
const PER_CALLER = 8;
const OVERALL = 60;

export class Auth {
  private readonly salt = randomBytes(16);
  private readonly want: Buffer;
  private sessions = new Map<string, number>();
  private failures: Array<{ at: number; who: string }> = [];

  constructor(password: string, private readonly now: () => number = Date.now) {
    if (password.length < 8) throw new Error("the password must be at least 8 characters");
    this.want = this.stretch(password);
  }

  private stretch(password: string): Buffer {
    return scryptSync(password, this.salt, 32, { N: 1 << 14, r: 8, p: 1 });
  }

  /** Is the password right? Constant time, and the same work whether it is or not. */
  checkPassword(password: unknown): boolean {
    if (typeof password !== "string" || password.length > 1024) return false;
    return timingSafeEqual(this.stretch(password), this.want);
  }

  /** How long this caller must wait before another attempt, in ms (0: go ahead). */
  retryAfter(who: string): number {
    const now = this.now();
    this.failures = this.failures.filter((f) => now - f.at < WINDOW_MS);
    const mine = this.failures.filter((f) => f.who === who);
    const over = mine.length >= PER_CALLER ? mine[0]! : this.failures.length >= OVERALL ? this.failures[0]! : null;
    return over ? Math.max(1, over.at + WINDOW_MS - now) : 0;
  }

  /** A session token for the right password; null for a wrong one (which is counted). */
  login(password: unknown, who: string): string | null {
    if (this.retryAfter(who) > 0) return null;
    if (!this.checkPassword(password)) {
      this.failures.push({ at: this.now(), who });
      return null;
    }
    const token = randomBytes(32).toString("hex");
    if (this.sessions.size >= MAX_SESSIONS) {
      const oldest = [...this.sessions].sort((a, b) => a[1] - b[1])[0];
      if (oldest) this.sessions.delete(oldest[0]);
    }
    this.sessions.set(digest(token), this.now());
    return token;
  }

  /** Is this a live session? Using it keeps it alive. */
  check(token: unknown): boolean {
    if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return false;
    const key = digest(token);
    const seen = this.sessions.get(key);
    if (seen === undefined) return false;
    if (this.now() - seen > SESSION_IDLE_MS) {
      this.sessions.delete(key);
      return false;
    }
    this.sessions.set(key, this.now());
    return true;
  }

  logout(token: unknown): void {
    if (typeof token === "string") this.sessions.delete(digest(token));
  }
}

/** Sessions are kept by the hash of their token, so a memory dump holds nothing that logs in. */
function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The session cookie's value from a Cookie header. */
export function sessionFromCookie(header: string | undefined): string | null {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === SESSION_COOKIE) return part.slice(i + 1).trim();
  }
  return null;
}
