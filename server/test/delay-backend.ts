/**
 * A stand-in for the shared database (ADR 0014): every query takes a fixed time and the backend
 * counts how many run at once, overall and per team. Several engines (servers) can share one
 * instance, as several servers share one database.
 *
 * It returns one row for any SQL and does not enforce layer 2, so it is for measuring load only.
 */
import type { Backend, Runner } from "../src/engine.js";
import type { Principal, RolePolicy } from "../src/policy.js";

export class DelayBackend implements Backend {
  readonly name = "delay";
  inFlight = 0;
  peak = 0;
  started = 0;
  private together: { n: number; all: Promise<void>; arrived: () => void } | null = null;
  private readonly teamInFlight = new Map<string, number>();
  readonly teamPeak = new Map<string, number>();

  /** `teamOf` is how the test knows a caller's team; it is not how the server will learn it. */
  constructor(
    private readonly delayMs: number,
    private readonly teamOf: (p: Principal) => string = () => "-",
  ) {}

  reset() {
    this.inFlight = 0;
    this.peak = 0;
    this.started = 0;
    this.together = null;
    this.teamInFlight.clear();
    this.teamPeak.clear();
  }

  /**
   * Until the next reset, queries stay on the database until `n` of them have started, or for `maxMs`
   * if something keeps them out. The peak then shows whether anything limits them, not how fast this
   * machine can send them.
   */
  holdUntilStarted(n: number, maxMs: number) {
    let arrived = () => {};
    const all = new Promise<void>((r) => {
      arrived = r;
      setTimeout(r, maxMs).unref();
    });
    this.together = { n, all, arrived };
  }

  async runner(principal: Principal, _role: RolePolicy, _scopeKey: string): Promise<Runner> {
    const team = this.teamOf(principal);
    const run = async <T>(out: T): Promise<T> => {
      this.started++;
      this.inFlight++;
      this.peak = Math.max(this.peak, this.inFlight);
      const t = (this.teamInFlight.get(team) ?? 0) + 1;
      this.teamInFlight.set(team, t);
      this.teamPeak.set(team, Math.max(this.teamPeak.get(team) ?? 0, t));
      const together = this.together;
      if (together && this.started >= together.n) together.arrived();
      try {
        await together?.all;
        await new Promise((r) => setTimeout(r, this.delayMs));
        return out;
      } finally {
        this.inFlight--;
        this.teamInFlight.set(team, this.teamInFlight.get(team)! - 1);
      }
    };
    return {
      rows: () => run({ columns: ["x"], rows: [{ x: 1 }] }),
      // The group-size check: large groups, so it never denies.
      values: () => run([[1_000_000]]),
    };
  }
}
