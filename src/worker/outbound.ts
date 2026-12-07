/**
 * Turns an approved job into the exact message handed to the inbox connector.
 * Own-site link tagging, redirect tracking, the open pixel and the unsubscribe
 * headers are all added here, at the last moment before sending.
 */
import type { OutboundMessage } from "../core/connectors/types";
import { cleanDisplayName } from "../core/content/html";
import { buildBodies, unsubscribeHeaders } from "../core/tracking/links";
import { signToken } from "../core/tracking/tokens";
import type { Env } from "./env";
import { getAppOrigin, getDomain, getSettings, type CampaignLeadRow, type CampaignRow, type Database, type LeadRow, type MailboxRow, type SendJobRow } from "./store";

export type OutboundContext = {
  job: SendJobRow;
  mailbox: MailboxRow;
  campaign: CampaignRow;
  lead: LeadRow;
  campaignLead: CampaignLeadRow;
};

export function trackingSecret(env: Env): string {
  return `tracking:${env.BETTER_AUTH_SECRET}`;
}

/** A public https address the recipient can reach: the sender domain's tracking host, else the app itself. */
export function publicBase(env: Env, trackingHost: string | null, rememberedOrigin: string | null = null): { tracking: string | null; unsubscribe: string | null } {
  const tracking = trackingHost ? `https://${trackingHost}` : null;
  const configured = env.APP_URL?.trim() || null;
  const candidate = configured ?? rememberedOrigin;
  const app = candidate && /^https:\/\//.test(candidate) && !/localhost|127\.0\.0\.1/.test(candidate) ? candidate.replace(/\/+$/, "") : null;
  return { tracking, unsubscribe: tracking ?? app };
}

export async function decorateOutbound(env: Env, db: Database, ctx: OutboundContext): Promise<OutboundMessage> {
  const { job, mailbox, campaign, lead, campaignLead } = ctx;
  const [settings, domain, remembered] = await Promise.all([getSettings(db), getDomain(db, mailbox.domainId), env.APP_URL?.trim() ? null : getAppOrigin(db)]);
  const base = publicBase(env, domain?.trackingHost ?? null, remembered);
  const secret = trackingSecret(env);

  const ownDomains = settings.ownSiteDomains.split("\n").map((d) => d.trim()).filter(Boolean);
  const redirectTokens = new Map<string, string>();
  if (campaign.trackClicks && base.tracking) {
    // Tokens are async to sign, so they are made up front for every link in the email.
    for (const url of job.bodyText.match(/https?:\/\/[^\s<>"')]+/gi) ?? []) {
      const clean = url.replace(/[.,;:!?]+$/, "");
      if (!redirectTokens.has(clean)) redirectTokens.set(clean, await signToken(secret, { t: "c", j: job.id, u: clean }));
    }
  }
  const bodies = buildBodies(job.bodyText, {
    ownDomains,
    trackCode: campaign.trackClicks ? job.trackCode : null,
    redirect: campaign.trackClicks && base.tracking ? (url) => (redirectTokens.has(url) ? `${base.tracking}/t/c/${redirectTokens.get(url)}` : url) : null,
    pixelUrl: campaign.trackOpens && base.tracking ? `${base.tracking}/t/o/${await signToken(secret, { t: "o", j: job.id })}.gif` : null,
  });

  const unsubscribeUrl = base.unsubscribe ? `${base.unsubscribe}/t/u/${await signToken(secret, { t: "u", l: lead.id, c: campaign.id })}` : null;
  // A name pasted from a sheet can hold a line break or tab; it must not fail the send.
  const name = cleanDisplayName([lead.firstName, lead.lastName].filter(Boolean).join(" "));
  return {
    messageId: job.messageIdHeader,
    from: { address: mailbox.address, name: cleanDisplayName(mailbox.fromName) || undefined },
    to: { address: job.toAddress, name: name || undefined },
    replyTo: mailbox.replyTo ?? undefined,
    subject: job.subject,
    text: bodies.text,
    html: bodies.html,
    inReplyTo: job.inReplyTo ?? undefined,
    references: job.references ?? undefined,
    providerThreadId: job.inReplyTo ? (campaignLead.providerThreadId ?? undefined) : undefined,
    headers: unsubscribeHeaders({ httpsUrl: unsubscribeUrl, mailto: mailbox.address }),
  };
}
