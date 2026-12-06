/**
 * The planner: given the leads of a campaign that are due, decides which inbox
 * sends each next email and at what second. Pure, so it can be tested with a
 * fake clock. It never sends anything; it only proposes jobs.
 */
import { seededRandom } from "../content/spintax";
import { gapMs } from "./pacing";
import { nextWindow, type WindowSchedule } from "./windows";

export type PlanMailbox = {
  id: string;
  /** Which recipients this inbox suits best. */
  kind: "google" | "microsoft" | "other";
  /** Today's ceiling for this inbox (ramp already applied). */
  dailyCap: number;
  minGapSeconds: number;
  maxGapSeconds: number;
};

export type PlanLead = {
  campaignLeadId: string;
  leadId: string;
  timezone: string | null;
  /** Recipient's mail provider, from the address check. */
  provider: string;
  /** How many steps this lead has already been sent. */
  stepsSent: number;
  /** Earliest moment the next step may go. */
  nextDueAt: number;
  /** The inbox that sent step 1. Follow-ups must come from the same one. */
  mailboxId: string | null;
  /** False for a lead outside the country the schedule's holidays belong to (default true). */
  observesHolidays?: boolean;
};

export type PlanStep = { id: string };

export type PlanSchedule = Omit<WindowSchedule, "timezone"> & {
  /** "recipient": each lead's own zone (falling back to `timezone`). "fixed": always `timezone`. */
  timezoneMode: "recipient" | "fixed";
  timezone: string;
};

/**
 * Send times (ms) already booked per inbox, from every campaign, sorted. The
 * daily cap counts them by the UTC day of each send, the same way the sender
 * counts what went out, so the two never disagree.
 */
export type MailboxLoad = Map<string, number[]>;

export type PlanInput = {
  now: number;
  /** Only plan sends that start within this long from now. */
  horizonMs: number;
  schedule: PlanSchedule;
  /** First emails allowed per local day for this campaign. */
  dailyNewLeads: number;
  /** First emails already booked per local date. Mutated as jobs are planned. */
  newLeadsByDay: Map<string, number>;
  steps: PlanStep[];
  leads: PlanLead[];
  mailboxes: PlanMailbox[];
  /** Mutated as jobs are planned. */
  load: MailboxLoad;
  seed: string;
};

export type PlannedJob = {
  campaignLeadId: string;
  leadId: string;
  stepId: string;
  stepIndex: number;
  mailboxId: string;
  scheduledAt: number;
  /** Local date of the send, used to group the approval queue. */
  dateKey: string;
};

export type PlanResult = {
  jobs: PlannedJob[];
  /** Leads with no step left: the sequence is complete for them. */
  finished: string[];
  /** Leads that could not be placed, with the reason. */
  unplaced: { campaignLeadId: string; reason: "inbox_missing" | "no_capacity" | "outside_horizon" | "no_window" }[];
};

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function providerKind(provider: string): PlanMailbox["kind"] {
  return provider === "google" || provider === "microsoft" ? provider : "other";
}

export function planSends(input: PlanInput): PlanResult {
  const { now, horizonMs, schedule, steps, mailboxes, load } = input;
  const random = seededRandom(input.seed);
  const result: PlanResult = { jobs: [], finished: [], unplaced: [] };
  const byId = new Map(mailboxes.map((m) => [m.id, m]));

  // Follow-ups go before new leads: someone mid-sequence must not be starved by fresh volume.
  const ordered = [...input.leads].sort((a, b) => b.stepsSent - a.stepsSent || a.nextDueAt - b.nextDueAt);

  const booked = (id: string) => load.get(id) ?? [];
  const sentOnDay = (id: string, day: string) => booked(id).filter((t) => utcDay(t) === day).length;

  /**
   * The first free second in this window: after anything this inbox already
   * has booked inside it, and at least one gap away from every other booking
   * (windows of different time zones overlap). Earlier free time in the window
   * is used too, so leads in one zone never starve leads in another.
   */
  const slotFor = (mailbox: PlanMailbox, window: { startMs: number; endMs: number }): number | null => {
    const times = booked(mailbox.id);
    const gap = gapMs(mailbox.minGapSeconds, mailbox.maxGapSeconds, random);
    // The first send of a window starts a random few minutes in, never on the dot.
    const lead = Math.round(random() * Math.min(10 * 60_000, (window.endMs - window.startMs) / 4));
    const inWindow = times.filter((t) => t >= window.startMs && t < window.endMs);
    let at = inWindow.length > 0 ? inWindow[inWindow.length - 1]! + gap : window.startMs + lead;
    for (const t of times) {
      if (t + gap <= at) continue;
      if (t >= at + gap) break;
      at = t + gap;
    }
    if (at >= window.endMs) return null;
    if (sentOnDay(mailbox.id, utcDay(at)) >= mailbox.dailyCap) return null;
    return at;
  };
  const book = (id: string, at: number) => {
    const times = [...booked(id), at].sort((a, b) => a - b);
    load.set(id, times);
  };

  for (const lead of ordered) {
    const step = steps[lead.stepsSent];
    if (!step) {
      result.finished.push(lead.campaignLeadId);
      continue;
    }
    const assigned = lead.mailboxId ? byId.get(lead.mailboxId) : undefined;
    if (lead.mailboxId && !assigned) {
      result.unplaced.push({ campaignLeadId: lead.campaignLeadId, reason: "inbox_missing" });
      continue;
    }
    const isNew = lead.stepsSent === 0;
    const timezone = schedule.timezoneMode === "recipient" && lead.timezone ? lead.timezone : schedule.timezone;
    const want = providerKind(lead.provider);

    let after = Math.max(now, lead.nextDueAt);
    let placed = false;
    let reason: PlanResult["unplaced"][number]["reason"] = "no_capacity";
    for (let attempt = 0; attempt < 10 && !placed; attempt++) {
      const holidays = lead.observesHolidays === false ? undefined : schedule.holidays;
      const window = nextWindow(after, { start: schedule.start, end: schedule.end, days: schedule.days, holidays, timezone });
      if (!window) {
        reason = "no_window";
        break;
      }
      if (window.startMs > now + horizonMs) {
        reason = "outside_horizon";
        break;
      }
      if (isNew && (input.newLeadsByDay.get(window.dateKey) ?? 0) >= input.dailyNewLeads) {
        after = window.endMs;
        continue;
      }
      const day = utcDay(window.startMs);
      const candidates = assigned
        ? [assigned]
        : [...mailboxes].sort((a, b) => {
            const match = Number(b.kind === want) - Number(a.kind === want);
            if (match !== 0) return match;
            return sentOnDay(a.id, day) - sentOnDay(b.id, day) || (a.id < b.id ? -1 : 1);
          });
      for (const mailbox of candidates) {
        const at = slotFor(mailbox, window);
        if (at === null) continue;
        book(mailbox.id, at);
        if (isNew) input.newLeadsByDay.set(window.dateKey, (input.newLeadsByDay.get(window.dateKey) ?? 0) + 1);
        result.jobs.push({
          campaignLeadId: lead.campaignLeadId,
          leadId: lead.leadId,
          stepId: step.id,
          stepIndex: lead.stepsSent,
          mailboxId: mailbox.id,
          scheduledAt: at,
          dateKey: window.dateKey,
        });
        placed = true;
        break;
      }
      after = window.endMs;
    }
    if (!placed) result.unplaced.push({ campaignLeadId: lead.campaignLeadId, reason });
  }
  return result;
}
