import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { processMailbox } from "./sequencer";
import { createDb } from "./store";

/**
 * One per inbox. Its only job is timing: wake at the second the next email is
 * due, hand over to processMailbox, set the next alarm. All state lives in D1,
 * so losing this object loses nothing; the every-minute cron wakes it again.
 */
export class MailboxDO extends DurableObject<Env> {
  /** Called by the cron and after approvals. Sends anything due, then arms the alarm. */
  async poke(mailboxId: string): Promise<void> {
    await this.ctx.storage.put("mailboxId", mailboxId);
    await this.run(mailboxId);
  }

  override async alarm(): Promise<void> {
    const mailboxId = await this.ctx.storage.get<string>("mailboxId");
    if (mailboxId) await this.run(mailboxId);
  }

  private async run(mailboxId: string): Promise<void> {
    const now = Date.now();
    let nextAt: number | null = null;
    try {
      ({ nextAt } = await processMailbox(this.env, createDb(this.env.DB), mailboxId, now));
    } catch (err) {
      // Alarms are retried by the platform; never let one throw. Try again in a minute.
      console.error("mailbox run failed", mailboxId, err);
      nextAt = now + 60_000;
    }
    if (nextAt !== null) await this.ctx.storage.setAlarm(Math.max(nextAt, now + 1_000));
    else await this.ctx.storage.deleteAlarm();
  }
}
