import { Hono } from "hono";
import { z } from "zod";
import { templateTags } from "../../core/content/merge";
import { isTimezone } from "../../core/leads/timezone";
import { pokeMailboxes } from "../cron";
import { csvResponse, toCsv } from "../csv";
import type { AppContext } from "../env";
import { planCampaign, renderStep, rerenderJob, resolveUnknownJob } from "../sequencer";
import { sendTestEmail } from "../test-send";
import {
  addLeadsToCampaign,
  approveJobs,
  archiveCampaign,
  audit,
  campaignLeadsExport,
  campaignStats,
  createCampaign,
  getCampaign,
  getCampaignLead,
  getCampaignMailboxes,
  getLead,
  getSendJob,
  getSequence,
  getSettings,
  getTriggers,
  isSuppressed,
  listCampaignLeads,
  listCampaigns,
  listJobs,
  resumeCampaignLead,
  type ResumeRefusal,
  saveSequence,
  stopCampaignLead,
  saveTriggers,
  setCampaignMailboxes,
  updateCampaign,
  updateSendJobIf,
  waitingApprovalCounts,
} from "../store";

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour HH:MM");
const scheduleSchema = z
  .object({
    start: clock,
    end: clock,
    days: z.array(z.number().int().min(0).max(6)).min(1, "Pick at least one day").max(7),
    timezoneMode: z.enum(["recipient", "fixed"]),
    timezone: z.string().refine(isTimezone, "Use a zone like America/New_York"),
    skipUsHolidays: z.boolean(),
  })
  .refine((s) => s.end > s.start, { path: ["end"], message: "The window must end after it starts" });

const patchSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  schedule: scheduleSchema.optional(),
  approvalMode: z.enum(["every_wave", "once"]).optional(),
  dailyNewLeads: z.number().int().min(1).max(2000).optional(),
  stopOnReply: z.enum(["lead", "domain"]).optional(),
  trackOpens: z.boolean().optional(),
  trackClicks: z.boolean().optional(),
  startAt: z.number().int().nullable().optional(),
});

const sequenceSchema = z.object({
  steps: z
    .array(
      z.object({
        delayDays: z.number().int().min(0).max(90),
        threadMode: z.enum(["reply", "new"]),
        noLink: z.boolean(),
        variants: z
          .array(
            z.object({
              label: z.string().trim().min(1).max(8),
              subject: z.string().max(300),
              body: z.string().max(20_000),
              weight: z.number().int().min(1).max(100).default(1),
              active: z.boolean().default(true),
            }),
          )
          .min(1)
          .max(5),
      }),
    )
    .min(1)
    .max(12),
});

const fields = (error: z.ZodError) => error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
const actor = (c: { get: (k: "user") => { id: string } | null }) => `user:${c.get("user")!.id}`;
/** Signed in with an API key (a script), not the owner in the dashboard. */
const isApiKey = (c: { get: (k: "user") => { id: string } | null }) => c.get("user")?.id.startsWith("api:") ?? false;
/**
 * A campaign set to "approve once" sends whatever it is given after the owner
 * started it. A key may prepare one as a draft, but may not change one that has
 * been started, or the owner's yes would cover emails they never saw.
 */
const keyBlocked = (c: { get: (k: "user") => { id: string } | null }, campaign: { approvalMode: string; status: string }) =>
  isApiKey(c) && campaign.approvalMode === "once" && campaign.status !== "draft";
const KEY_BLOCKED = "This campaign sends without a per-day approval, so an API key cannot change it. Switch it to per-day approval in the dashboard first.";

export const campaignsRoute = new Hono<AppContext>()
  .get("/", async (c) => c.json(await listCampaigns(c.get("db"))))

  /** What is waiting on the owner, across all campaigns. */
  .get("/waiting", async (c) => c.json(await waitingApprovalCounts(c.get("db"))))

  .post("/", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string };
    const db = c.get("db");
    const settings = await getSettings(db);
    const campaign = await createCampaign(db, body.name ?? "", {
      start: settings.sendWindowStart,
      end: settings.sendWindowEnd,
      days: settings.weekdaysOnly ? [1, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5, 6],
      timezoneMode: "recipient",
      timezone: "America/New_York",
      skipUsHolidays: true,
    });
    await audit(db, { actor: actor(c), action: "campaign.create", entity: "campaign", entityId: campaign.id });
    return c.json({ id: campaign.id }, 201);
  })

  .get("/:id", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    const [steps, mailboxes, stats] = await Promise.all([getSequence(db, campaign.id), getCampaignMailboxes(db, campaign.id), campaignStats(db, campaign.id)]);
    return c.json({
      campaign,
      steps,
      mailboxIds: mailboxes.map((m) => m.id),
      stats,
      tags: [...new Set(steps.flatMap((s) => s.variants.flatMap((v) => [...templateTags(v.subject), ...templateTags(v.body)])))],
    });
  })

  .patch("/:id", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    const parsed = patchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Check the highlighted fields.", fields: fields(parsed.error) }, 400);
    if (keyBlocked(c, campaign)) return c.json({ error: KEY_BLOCKED }, 403);
    // Turning per-wave approval off is the same as approving everything. Only the owner may.
    if (parsed.data.approvalMode !== undefined && parsed.data.approvalMode !== campaign.approvalMode && isApiKey(c)) {
      return c.json({ error: "An API key cannot change how a campaign is approved." }, 403);
    }
    const { startAt, ...rest } = parsed.data;
    await updateCampaign(db, campaign.id, { ...rest, ...(startAt !== undefined ? { startAt: startAt === null ? null : new Date(startAt) } : {}) });
    return c.json({ ok: true });
  })

  .put("/:id/sequence", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    if (keyBlocked(c, campaign)) return c.json({ error: KEY_BLOCKED }, 403);
    const parsed = sequenceSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Check the sequence.", fields: fields(parsed.error) }, 400);
    const result = await saveSequence(db, campaign.id, parsed.data.steps);
    if (!result.ok) return c.json({ error: result.error }, 409);
    return c.json({ ok: true });
  })

  .put("/:id/mailboxes", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    const parsed = z.object({ mailboxIds: z.array(z.string().max(40)).max(100) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Choose the inboxes to send from." }, 400);
    // A key may not move a started "once" campaign onto inboxes the owner never chose.
    if (keyBlocked(c, campaign)) return c.json({ error: KEY_BLOCKED }, 403);
    const kept = await setCampaignMailboxes(db, campaign.id, parsed.data.mailboxIds);
    return c.json({ ok: true, inboxes: kept });
  })

  /** Follow-up paths: what happens to a lead after a click or a reply of a given kind. */
  .get("/:id/triggers", async (c) => c.json(await getTriggers(c.get("db"), c.req.param("id"))))
  .put("/:id/triggers", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    const parsed = z
      .object({ triggers: z.array(z.object({ event: z.string().regex(/^(click|reply:(interested|not_interested|wrong_person|meeting_booked))$/), targetCampaignId: z.string().max(40) })).max(10) })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "One of the follow-up paths is not valid." }, 400);
    if (keyBlocked(c, campaign)) return c.json({ error: KEY_BLOCKED }, 403);
    for (const trigger of parsed.data.triggers) {
      const target = trigger.targetCampaignId === campaign.id ? null : await getCampaign(db, trigger.targetCampaignId);
      if (!target) return c.json({ error: "Choose a different, existing campaign to move leads into." }, 400);
      if (target.status === "finished" || target.status === "archived") {
        return c.json({ error: `"${target.name}" is ${target.status}, so leads moved there would never be emailed. Choose another campaign.` }, 400);
      }
      if (keyBlocked(c, target)) return c.json({ error: KEY_BLOCKED }, 403);
    }
    await saveTriggers(db, campaign.id, parsed.data.triggers);
    return c.json({ ok: true });
  })

  .get("/:id/leads", async (c) => {
    const q = c.req.query();
    return c.json(
      await listCampaignLeads(c.get("db"), c.req.param("id"), {
        state: q.state || undefined,
        search: q.search || undefined,
        limit: Number(q.limit ?? 50) || 50,
        offset: Number(q.offset ?? 0) || 0,
      }),
    );
  })

  /** Every lead in the campaign with where they got to, as a spreadsheet. */
  .get("/:id/leads.csv", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    const rows = await campaignLeadsExport(db, campaign.id);
    const header = ["email", "first_name", "last_name", "company", "website", "country", "state", "stop_reason", "steps_sent", "last_sent_at", "replied_at", "reply_category", "clicked"];
    const iso = (v: unknown) => (v === null || v === undefined ? "" : new Date(Number(v)).toISOString());
    const body = toCsv(
      header,
      rows.map((r) => header.map((h) => (h === "last_sent_at" || h === "replied_at" ? iso(r[h]) : h === "clicked" ? (r[h] ? "yes" : "") : r[h]))),
    );
    return csvResponse(body, `${campaign.name}-leads-${new Date().toISOString().slice(0, 10)}.csv`);
  })

  /** Takes one lead out of the sequence and cancels what is waiting for them. */
  .post("/:id/leads/:leadId/stop", async (c) => {
    const db = c.get("db");
    const row = await getCampaignLead(db, c.req.param("leadId"));
    if (!row || row.campaignId !== c.req.param("id")) return c.json({ error: "That lead is not in this campaign." }, 404);
    if (!(await stopCampaignLead(db, row.id))) return c.json({ error: "This lead is not in progress, so there is nothing to stop." }, 409);
    await audit(db, { actor: actor(c), action: "campaign_lead.stop", entity: "campaign_lead", entityId: row.id });
    return c.json({ ok: true });
  })

  /** Puts a lead the owner stopped, or one on hold, back in the sequence. Never through an API key. */
  .post("/:id/leads/:leadId/resume", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    const row = await getCampaignLead(db, c.req.param("leadId"));
    if (!campaign || !row || row.campaignId !== campaign.id) return c.json({ error: "That lead is not in this campaign." }, 404);
    if (campaign.status === "finished" || campaign.status === "archived") return c.json({ error: `This campaign is ${campaign.status}.` }, 409);
    const result = await resumeCampaignLead(db, row.id);
    if (!result.ok) {
      const why: Record<ResumeRefusal, string> = {
        not_resumable: "Only a lead you stopped, or one on hold, can be resumed. Replies, bounces and opt-outs stay stopped.",
        suppressed: "This address is on the do-not-contact list.",
        answered: "This person has replied or bounced since they were added, so they stay stopped.",
        elsewhere: "This person is in progress in another campaign.",
        step_failed: "Their next email failed to send or has an unknown result, so it cannot be sent again from this campaign.",
      };
      return c.json({ error: why[result.why] }, 409);
    }
    await audit(db, { actor: actor(c), action: "campaign_lead.resume", entity: "campaign_lead", entityId: row.id });
    return c.json({ ok: true });
  })

  .post("/:id/leads", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    const parsed = z
      .object({
        listId: z.string().max(40).optional(),
        leadIds: z.array(z.string().max(40)).max(5000).optional(),
        includeAlreadyEmailed: z.boolean().default(false),
        includeUnchecked: z.boolean().default(false),
        includeRisky: z.boolean().default(false),
      })
      .refine((v) => v.listId || v.leadIds?.length, { message: "Choose a list or some leads." })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "Choose a list or some leads." }, 400);
    if (campaign.status === "finished" || campaign.status === "archived") {
      return c.json({ error: `This campaign is ${campaign.status}, so it will not email anyone new. Duplicate it, or add the leads to another campaign.` }, 409);
    }
    if (keyBlocked(c, campaign)) return c.json({ error: KEY_BLOCKED }, 403);
    const result = await addLeadsToCampaign(db, campaign.id, parsed.data, parsed.data);
    await audit(db, { actor: actor(c), action: "campaign.add_leads", entity: "campaign", entityId: campaign.id, detail: result });
    return c.json(result);
  })

  /** The exact email a given lead would get for a step, with the guard's verdict. */
  .get("/:id/preview", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    const stepIndex = Number(c.req.query("step") ?? "0") || 0;
    const [steps, mailboxes, settings] = await Promise.all([getSequence(db, campaign.id), getCampaignMailboxes(db, campaign.id), getSettings(db)]);
    const step = steps[stepIndex];
    if (!step) return c.json({ error: "That step does not exist." }, 404);
    let leadId = c.req.query("leadId");
    if (!leadId) leadId = (await listCampaignLeads(db, campaign.id, { limit: 1, offset: Number(c.req.query("offset") ?? "0") || 0 })).leads[0]?.leadId;
    const lead = leadId ? await getLead(db, leadId) : null;
    if (!lead) return c.json({ error: "Add a lead to the campaign to preview with real data." }, 404);
    const mailbox = mailboxes[0] ?? { address: "you@yourdomain.com", fromName: settings.senderName };
    // A follow-up is previewed as it would look once the earlier email exists.
    const first = stepIndex > 0 ? renderStep({ settings, step: steps[0]!, stepIndex: 0, lead, mailbox, thread: null }) : null;
    const thread = first ? { lastMessageId: "<preview@example.invalid>", threadSubject: first.subject, references: [] } : null;
    const rendered = renderStep({ settings, step, stepIndex, lead, mailbox, thread });
    return c.json({ lead: { id: lead.id, email: lead.email }, from: mailbox.address, subject: rendered.subject, body: rendered.body, guard: rendered.guard });
  })

  /** Sends one step, rendered for a real lead, to the owner's own address. Plain text, no tracking. */
  .post("/:id/test-send", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    const parsed = z
      .object({ to: z.string().trim().toLowerCase().email("Enter a valid address"), step: z.number().int().min(0).max(11).default(0), leadId: z.string().max(40).optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Enter the address to send the test to.", fields: fields(parsed.error) }, 400);
    const { to, step: stepIndex } = parsed.data;
    if (await isSuppressed(db, to)) return c.json({ error: "That address is on the do-not-contact list." }, 409);
    const [steps, mailboxes, settings] = await Promise.all([getSequence(db, campaign.id), getCampaignMailboxes(db, campaign.id), getSettings(db)]);
    const step = steps[stepIndex];
    if (!step) return c.json({ error: "That step does not exist." }, 404);
    const mailbox = mailboxes.find((m) => m.status === "active") ?? mailboxes.find((m) => m.status !== "retired");
    if (!mailbox) return c.json({ error: "Choose an inbox for this campaign first. The test goes out from it." }, 409);
    const leadId = parsed.data.leadId ?? (await listCampaignLeads(db, campaign.id, { limit: 1 })).leads[0]?.leadId;
    const lead = leadId ? await getLead(db, leadId) : null;
    if (!lead) return c.json({ error: "Add a lead to the campaign, so the test shows real merge fields." }, 409);
    const first = stepIndex > 0 ? renderStep({ settings, step: steps[0]!, stepIndex: 0, lead, mailbox, thread: null }) : null;
    const thread = first ? { lastMessageId: "<test@example.invalid>", threadSubject: first.subject, references: [] } : null;
    const rendered = renderStep({ settings, step, stepIndex, lead, mailbox, thread });
    if (!rendered.variantId) return c.json({ error: rendered.guard.blocks[0]?.message ?? "This step has no email yet." }, 409);
    const result = await sendTestEmail(c.env, db, mailbox, { to, subject: `[Test] ${rendered.subject}`, text: rendered.body });
    await audit(db, { actor: actor(c), action: "campaign.test_send", entity: "campaign", entityId: campaign.id, detail: { step: stepIndex, ok: result.ok } });
    return c.json({ ...result, from: mailbox.address, lead: lead.email, guard: rendered.guard }, result.ok ? 200 : 502);
  })

  /** A new draft with the same settings, emails, inboxes and follow-up paths. No leads. */
  .post("/:id/duplicate", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    const [steps, mailboxes, triggers] = await Promise.all([getSequence(db, campaign.id), getCampaignMailboxes(db, campaign.id), getTriggers(db, campaign.id)]);
    const copy = await createCampaign(db, `${campaign.name} (copy)`.slice(0, 120), campaign.schedule);
    await updateCampaign(db, copy.id, {
      approvalMode: campaign.approvalMode,
      dailyNewLeads: campaign.dailyNewLeads,
      stopOnReply: campaign.stopOnReply,
      trackOpens: campaign.trackOpens,
      trackClicks: campaign.trackClicks,
    });
    const saved = await saveSequence(
      db,
      copy.id,
      steps.map((st) => ({ delayDays: st.delayDays, threadMode: st.threadMode as "reply" | "new", noLink: st.noLink, variants: st.variants.map((v) => ({ label: v.label, subject: v.subject, body: v.body, weight: v.weight, active: v.active })) })),
    );
    if (!saved.ok) return c.json({ error: saved.error }, 409);
    await setCampaignMailboxes(db, copy.id, mailboxes.map((m) => m.id));
    await saveTriggers(db, copy.id, triggers.map((t) => ({ event: t.event, targetCampaignId: t.targetCampaignId })));
    await audit(db, { actor: actor(c), action: "campaign.duplicate", entity: "campaign", entityId: copy.id, detail: { from: campaign.id } });
    return c.json({ id: copy.id }, 201);
  })

  /** Ends the campaign for good: queued emails are cancelled and its leads stopped. */
  .post("/:id/archive", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    if (campaign.status === "archived") return c.json({ error: "This campaign is already archived." }, 409);
    if (campaign.status === "active") return c.json({ error: "Pause the campaign before archiving it." }, 409);
    const result = await archiveCampaign(db, campaign.id);
    await audit(db, { actor: actor(c), action: "campaign.archive", entity: "campaign", entityId: campaign.id, detail: result });
    return c.json(result);
  })

  .post("/:id/start", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    if (!["draft", "paused"].includes(campaign.status)) return c.json({ error: `This campaign is ${campaign.status}.` }, 409);
    const [steps, mailboxes, settings, leads] = await Promise.all([getSequence(db, campaign.id), getCampaignMailboxes(db, campaign.id), getSettings(db), listCampaignLeads(db, campaign.id, { limit: 1 })]);
    const problems: string[] = [];
    if (!settings.postalAddress.trim()) problems.push("Add your postal address in Settings. It goes at the bottom of every email.");
    if (!steps[0]?.variants.some((v) => v.active && v.body.trim() && v.subject.trim())) problems.push("Write the first email (subject and body).");
    if (mailboxes.length === 0) problems.push("Choose at least one inbox to send from.");
    else if (!mailboxes.some((m) => m.status === "active")) problems.push("None of the chosen inboxes is switched on.");
    if (leads.total === 0) problems.push("Add leads to the campaign.");
    if (problems.length) return c.json({ error: "The campaign is not ready to start.", problems }, 409);
    await updateCampaign(db, campaign.id, { status: "active", statusReason: null });
    await audit(db, { actor: actor(c), action: "campaign.start", entity: "campaign", entityId: campaign.id, detail: { approvalMode: campaign.approvalMode } });
    const summary = await planCampaign(c.env, db, { ...campaign, status: "active" }, Date.now());
    return c.json({ ok: true, ...summary });
  })

  .post("/:id/pause", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    if (campaign.status !== "active") return c.json({ error: `This campaign is ${campaign.status}.` }, 409);
    await updateCampaign(db, campaign.id, { status: "paused", statusReason: "Paused by you." });
    await audit(db, { actor: actor(c), action: "campaign.pause", entity: "campaign", entityId: campaign.id });
    return c.json({ ok: true });
  })

  /** Fills the review queue now instead of waiting for the next minute. */
  .post("/:id/plan", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    return c.json(await planCampaign(c.env, db, campaign, Date.now()));
  })

  .get("/:id/queue", async (c) => {
    const states = (c.req.query("states") ?? "needs_approval,blocked,unknown").split(",").filter(Boolean);
    return c.json(await listJobs(c.get("db"), { campaignId: c.req.param("id"), states, limit: Number(c.req.query("limit") ?? 200) || 200 }));
  })

  /** The owner's yes. Nothing leaves "needs_approval" any other way. */
  .post("/:id/approve", async (c) => {
    const db = c.get("db");
    const campaign = await getCampaign(db, c.req.param("id"));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    const parsed = z
      .object({
        jobIds: z.array(z.string().max(40)).max(90).optional(),
        waveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        all: z.boolean().optional(),
        /** When the owner loaded the list (ms). Emails prepared or changed after it are left waiting. */
        seenAt: z.number().int().positive().optional(),
      })
      .refine((v) => v.all || v.waveDate || v.jobIds?.length, { message: "Say which emails to approve." })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "Say which emails to approve." }, 400);
    // A browser clock running fast must not widen what counts as seen.
    const seenAt = parsed.data.seenAt === undefined ? undefined : Math.min(parsed.data.seenAt, Date.now());
    const approved = await approveJobs(db, campaign.id, { ...parsed.data, seenAt });
    if (approved > 0) {
      await audit(db, { actor: actor(c), action: "campaign.approve", entity: "campaign", entityId: campaign.id, detail: { approved, waveDate: parsed.data.waveDate ?? null } });
      const mailboxes = await getCampaignMailboxes(db, campaign.id);
      await pokeMailboxes(c.env, mailboxes.map((m) => m.id));
    }
    return c.json({ approved });
  });

export const jobsRoute = new Hono<AppContext>()
  /** Edit one email before approving it. The guard runs again on the new text. */
  .patch("/:id", async (c) => {
    const db = c.get("db");
    const job = await getSendJob(db, c.req.param("id"));
    if (!job) return c.json({ error: "Email not found." }, 404);
    if (!["needs_approval", "blocked"].includes(job.state)) return c.json({ error: "Only an email that is waiting for approval can be edited." }, 409);
    const parsed = z.object({ subject: z.string().max(300), bodyText: z.string().max(20_000) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Give a subject and a body." }, 400);
    const [settings, steps, campaign] = await Promise.all([getSettings(db), getSequence(db, job.campaignId), getCampaign(db, job.campaignId)]);
    const step = steps.find((s) => s.id === job.stepId);
    const { checkEmail } = await import("../../core/content/guard");
    const { guardOptions } = await import("../sequencer");
    const guard = checkEmail(parsed.data.subject, parsed.data.bodyText, guardOptions(settings, { isFirstStep: !job.inReplyTo, noLink: step?.noLink ?? false }));
    const blocked = guard.blocks.length > 0;
    const state = blocked ? "blocked" : campaign?.approvalMode === "once" && !isApiKey(c) ? "scheduled" : "needs_approval";
    const changed = await updateSendJobIf(db, job.id, ["needs_approval", "blocked"], { subject: parsed.data.subject, bodyText: parsed.data.bodyText, guard, state });
    if (!changed) return c.json({ error: "This email was approved or sent while you were editing it." }, 409);
    await audit(db, { actor: actor(c), action: "job.edit", entity: "send_job", entityId: job.id });
    return c.json({ guard, state });
  })
  .post("/:id/rerender", async (c) => {
    const db = c.get("db");
    const job = await getSendJob(db, c.req.param("id"));
    if (!job) return c.json({ error: "Email not found." }, 404);
    const guard = await rerenderJob(db, job, isApiKey(c) ? "api" : "owner");
    if (!guard) return c.json({ error: "This email can no longer be re-rendered." }, 409);
    return c.json({ guard });
  })
  .post("/:id/cancel", async (c) => {
    const db = c.get("db");
    const job = await getSendJob(db, c.req.param("id"));
    if (!job) return c.json({ error: "Email not found." }, 404);
    // Conditional: a job claimed for sending in the meantime must keep its state, or a stuck send could never be found.
    const cancelled = await updateSendJobIf(db, job.id, ["needs_approval", "blocked", "scheduled"], { state: "cancelled", error: "Cancelled by you." });
    if (!cancelled) return c.json({ error: "This email can no longer be cancelled." }, 409);
    await audit(db, { actor: actor(c), action: "job.cancel", entity: "send_job", entityId: job.id });
    return c.json({ ok: true });
  })
  .post("/:id/resolve", async (c) => {
    const parsed = z.object({ outcome: z.enum(["sent", "not_sent"]) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Say whether the email arrived." }, 400);
    const db = c.get("db");
    const ok = await resolveUnknownJob(db, c.req.param("id"), parsed.data.outcome, Date.now());
    if (!ok) return c.json({ error: "This email is not waiting on that answer." }, 409);
    await audit(db, { actor: actor(c), action: "job.resolve", entity: "send_job", entityId: c.req.param("id"), detail: parsed.data });
    return c.json({ ok: true });
  });
