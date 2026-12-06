import { pollInbound, recheckDns, runAutoPause, runWarmup } from "./deliverability";
import { runProbe } from "./probe";
import { verifyPending } from "./address-check";
import { runBackup } from "./backup";
import type { Env } from "./env";
import { runAbWinners } from "./sequencer";
import { deliverWebhooks } from "./webhooks";
import { planAll, processMailbox, recoverStuck } from "./sequencer";
import { createDb, mailboxesWithDueJobs } from "./store";

/** Wakes the timer object of every inbox that has an approved email due soon. */
export async function pokeMailboxes(env: Env, mailboxIds: string[]): Promise<void> {
  await Promise.all(
    mailboxIds.map(async (id) => {
      try {
        await env.MAILBOX.get(env.MAILBOX.idFromName(id)).poke(id);
      } catch (err) {
        console.error("could not wake inbox", id, err);
      }
    }),
  );
}

/** Runs every minute. Each part is independent: one failing must not stop the others. */
export const PLAN_EVERY_MINUTES = 15;

export async function runCron(env: Env, now = Date.now()): Promise<void> {
  const db = createDb(env.DB);
  const startedAt = Date.now();
  const step = async (name: string, work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (err) {
      console.error(`cron step failed: ${name}`, err);
    }
  };

  await step("recover", () => recoverStuck(env, db, now));
  const minute = Math.floor(now / 60_000);
  // Planning looks 36 hours ahead, so every 15 minutes is plenty. Every minute, it read about 5 million
  // rows a day with 740 leads and used up D1's free daily reads (2026-12-02). Starting a campaign,
  // changing it and the Plan button still plan at once.
  if (minute % PLAN_EVERY_MINUTES === 0) await step("plan", () => planAll(env, db, now));
  await step("wake", async () => pokeMailboxes(env, await mailboxesWithDueJobs(db, now + 90_000)));
  await step("poll", () => pollInbound(env, db, now));
  await step("verify", () => verifyPending(db));
  if (minute % 5 === 0) await step("auto-pause", () => runAutoPause(env, db, now));
  if (minute % 10 === 0) await step("warm-up", () => runWarmup(env, db, now));
  await step("webhooks", () => deliverWebhooks(env, db, now));
  if (minute % 60 === 7) await step("ab-winners", () => runAbWinners(db));
  // Each sending domain about once a day, a few per hour.
  if (minute % 60 === 23) await step("dns", () => recheckDns(env, db, now));
  // Once a day, at 18:13 UTC.
  if (minute % 1440 === 18 * 60 + 13) await step("backup", () => runBackup(env, now));
  // Safety net: an email more than three minutes late means its timer did not fire. Send it from here.
  // The steps above can take a while (mail polling, webhooks); send with the clock as it is now, not as it was
  // when the run began, so the send lease and the gap between sends are measured from the real time.
  await step("late", async () => {
    for (const id of await mailboxesWithDueJobs(db, now - 3 * 60_000)) await processMailbox(env, db, id, now + (Date.now() - startedAt));
  });
  // Last, so a run of hellos never holds up campaign sends. Every PROBE_EVERY_MINUTES, or every minute in fast mode.
  await step("probe", () => runProbe(env, db, now));
}
