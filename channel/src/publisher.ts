// Posts this agent's heartbeat to the status room (architecture §4.4 item 5):
// once at start, early when something changed enough, and at least every intervalMs.
import { log } from "./log.ts";
import { changedEnough, type Heartbeat } from "./status.ts";

export function startPublisher(o: {
  build: () => Heartbeat;
  publish: (hb: Heartbeat) => Promise<void>;
  intervalMs: number;
  pollMs?: number;
}): { stop: () => void; publishNow: (hb: Heartbeat) => Promise<void> } {
  let last: Heartbeat | undefined;
  let lastSent = 0;
  let sending = false;

  async function send(hb: Heartbeat): Promise<void> {
    sending = true;
    try {
      await o.publish(hb);
      last = hb;
      lastSent = Date.now();
    } catch (e: any) {
      log("Heartbeat failed:", e?.body?.error ?? e?.message ?? e);
    } finally {
      sending = false;
    }
  }

  async function tick(): Promise<void> {
    if (sending) return;
    const hb = o.build();
    if (Date.now() - lastSent < o.intervalMs && !changedEnough(last, hb)) return;
    await send(hb);
  }

  void tick();
  const timer = setInterval(() => void tick(), o.pollMs ?? 15_000);
  return { stop: () => clearInterval(timer), publishNow: send };
}
