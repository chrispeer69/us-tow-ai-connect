import { Inject, Injectable, Logger } from '@nestjs/common';
import twilio, { type Twilio } from 'twilio';
import { and, desc, eq, gte, isNotNull } from 'drizzle-orm';
import { DB_CLIENT, type DbClient } from '../../db/db.module';
import {
  smsMessages,
  tenantCredentials,
  unifiedJobs,
  type SmsMessageRow,
} from '../../db/schema';
import {
  automaticSmsAllowedForSource,
  defaultAutomaticSmsForSource,
  integrationSoftwareTypeForSource,
} from '../flip-engine/outbound-source-policy';

export interface SendSmsParams {
  to: string;
  body: string;
  tenantId: string;
  /** Optional dispatch source (e.g. 'us_tow_dispatch', 'towbook') for per-adopter SMS gating. */
  source?: string | null;
  /** Optional unified_jobs.id used to resolve the dispatch source when `source` is not supplied. */
  relatedJobId?: string | null;
  ghlData?: Record<string, unknown>; // Optional structured data for GHL webhook templates
  related?: {
    trackingLinkId?: string | null;
    flipRequestId?: string | null;
  };
}

export interface SendSmsResult {
  id: string;
  twilioSid: string | null;
  status: string;
  deduped: boolean;
}

const DEDUPE_WINDOW_MS = 60_000;

/**
 * Shared SMS sender for tracking links, flip-accept manager pings, and any
 * other outbound SMS we add later. Three responsibilities:
 *   1. Insert an sms_messages audit row before/after Twilio call.
 *   2. Idempotency: dedupe identical (to, body) sends within 60 s.
 *   3. Log gracefully when Twilio isn't configured (local dev / tests).
 *
 * The Twilio status-callback webhook updates the row's `status` /
 * `delivered_at` once the carrier confirms delivery.
 */
@Injectable()
export class TwilioSmsService {
  private readonly logger = new Logger(TwilioSmsService.name);
  private readonly client: Twilio | null;
  private readonly fromNumber: string;
  private readonly baseUrl: string;
  private readonly ghlWebhookUrl: string | undefined;
  private readonly ghlWebhookSecret: string | undefined;

  constructor(@Inject(DB_CLIENT) private readonly db: DbClient) {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    this.fromNumber = process.env.TWILIO_PHONE_NUMBER ?? '';
    this.baseUrl = process.env.PUBLIC_BASE_URL ?? 'http://localhost:3001';
    
    this.ghlWebhookUrl = process.env.GHL_SMS_WEBHOOK_URL;
    this.ghlWebhookSecret = process.env.GHL_SMS_SECRET;

    if (!sid || sid.startsWith('REPLACE_ME') || !token || token.startsWith('REPLACE_ME')) {
      if (this.ghlWebhookUrl) {
        this.logger.log('Twilio unconfigured, but GHL_SMS_WEBHOOK_URL is set. Using GHL for outbound SMS.');
      } else {
        this.logger.warn(
          'TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN not configured and GHL webhook not set — outbound SMS will be logged only',
        );
      }
      this.client = null;
      return;
    }
    this.client = twilio(sid, token);
  }

  isConfigured(): boolean {
    if (this.ghlWebhookUrl) return true;
    return this.client !== null && !!this.fromNumber;
  }

  private async isAllowedForAdopter(
    tenantId: string,
    source: string | null | undefined,
    relatedJobId: string | null | undefined,
  ): Promise<{ allowed: boolean; resolvedSource: string | null }> {
    let resolvedSource = source?.trim() || null;
    if (!resolvedSource && relatedJobId && this.db.query?.unifiedJobs) {
      const job = await this.db.query.unifiedJobs
        .findFirst({
          where: and(eq(unifiedJobs.id, relatedJobId), eq(unifiedJobs.tenantId, tenantId)),
          columns: { source: true },
        })
        .catch(() => null);
      resolvedSource = job?.source ?? null;
    }
    if (!resolvedSource) return { allowed: true, resolvedSource: null };

    const softwareType = integrationSoftwareTypeForSource(resolvedSource);
    if (!softwareType) return { allowed: true, resolvedSource };

    const integration = this.db.query?.tenantCredentials
      ? await this.db.query.tenantCredentials
          .findFirst({
            where: and(
              eq(tenantCredentials.tenantId, tenantId),
              eq(tenantCredentials.softwareType, softwareType),
            ),
            columns: { automaticSmsEnabled: true },
          })
          .catch(() => null)
      : null;
    const integrationEnabled =
      integration?.automaticSmsEnabled ?? defaultAutomaticSmsForSource(resolvedSource);
    return {
      allowed: automaticSmsAllowedForSource(resolvedSource, integrationEnabled),
      resolvedSource,
    };
  }

  async sendSms(params: SendSmsParams): Promise<SendSmsResult> {
    const { to, body, tenantId, related, source, relatedJobId } = params;

    const gate = await this.isAllowedForAdopter(tenantId, source, relatedJobId);
    if (!gate.allowed) {
      this.logger.log(
        `[sms-gate] Outbound SMS skipped: automatic SMS disabled for source=${gate.resolvedSource} tenant=${tenantId} to=${to}`,
      );
      return {
        id: 'skipped-adapter-disabled',
        twilioSid: null,
        status: 'skipped_adapter_disabled',
        deduped: false,
      };
    }

    const dedupe = await this.findDedupeRow(tenantId, to, body);
    if (dedupe) {
      this.logger.log(
        `Dedupe hit for SMS to=${to} tenant=${tenantId} (existing sms id=${dedupe.id})`,
      );
      return {
        id: dedupe.id,
        twilioSid: dedupe.twilioSid,
        status: dedupe.status,
        deduped: true,
      };
    }

    if (!this.isConfigured()) {
      this.logger.warn(
        `[sms-fallback] SMS not sent (Unconfigured) to=${to} body="${body.slice(0, 80)}"`,
      );
      const inserted = await this.db
        .insert(smsMessages)
        .values({
          tenantId,
          direction: 'outbound',
          toPhone: to,
          fromPhone: this.fromNumber || 'unconfigured',
          body,
          status: 'log_only',
          relatedTrackingLinkId: related?.trackingLinkId ?? null,
          relatedFlipRequestId: related?.flipRequestId ?? null,
        })
        .returning();
      const row = inserted[0];
      return { id: row.id, twilioSid: null, status: row.status, deduped: false };
    }

    const inserted = await this.db
      .insert(smsMessages)
      .values({
        tenantId,
        direction: 'outbound',
        toPhone: to,
        fromPhone: this.ghlWebhookUrl ? 'GHL_WEBHOOK' : this.fromNumber,
        body,
        status: 'queued',
        relatedTrackingLinkId: related?.trackingLinkId ?? null,
        relatedFlipRequestId: related?.flipRequestId ?? null,
      })
      .returning();
    const row = inserted[0];

    try {
      if (this.ghlWebhookUrl) {
        // Send via GHL Webhook
        const payload: Record<string, unknown> = {
          phone: to,
          message_body: body,
          secret_token: this.ghlWebhookSecret,
        };
        if (params.ghlData) {
          payload.raw_data = params.ghlData;
        }

        const res = await fetch(this.ghlWebhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        
        if (!res.ok) {
          throw new Error(`GHL Webhook returned status ${res.status}`);
        }
        
        const pseudoSid = `ghl_${row.id}`;
        await this.db
          .update(smsMessages)
          .set({ twilioSid: pseudoSid, status: 'sent' })
          .where(eq(smsMessages.id, row.id));
          
        return {
          id: row.id,
          twilioSid: pseudoSid,
          status: 'sent',
          deduped: false,
        };
      } else if (this.client) {
        // Send via Twilio
        const message = await this.client.messages.create({
          to,
          from: this.fromNumber,
          body,
          statusCallback: `${this.baseUrl}/webhooks/twilio/sms-status-callback`,
        });
        await this.db
          .update(smsMessages)
          .set({ twilioSid: message.sid, status: message.status ?? 'sent' })
          .where(eq(smsMessages.id, row.id));
        return {
          id: row.id,
          twilioSid: message.sid,
          status: message.status ?? 'sent',
          deduped: false,
        };
      } else {
        throw new Error("No configured SMS provider");
      }
    } catch (err) {
      const msg = (err as Error).message;
      this.logger.warn(`SMS send failed to=${to}: ${msg}`);
      await this.db
        .update(smsMessages)
        .set({ status: 'failed', error: msg })
        .where(eq(smsMessages.id, row.id));
      return { id: row.id, twilioSid: null, status: 'failed', deduped: false };
    }
  }

  async sendBulk(
    recipients: Array<{ to: string; related?: SendSmsParams['related'] }>,
    body: string,
    tenantId: string,
  ): Promise<SendSmsResult[]> {
    const results: SendSmsResult[] = [];
    for (const r of recipients) {
      results.push(await this.sendSms({ to: r.to, body, tenantId, related: r.related }));
    }
    return results;
  }

  async recordInbound(args: {
    tenantId: string;
    fromPhone: string;
    toPhone: string;
    body: string;
    twilioSid?: string | null;
    relatedFlipRequestId?: string | null;
    relatedTrackingLinkId?: string | null;
  }): Promise<SmsMessageRow> {
    const inserted = await this.db
      .insert(smsMessages)
      .values({
        tenantId: args.tenantId,
        direction: 'inbound',
        toPhone: args.toPhone,
        fromPhone: args.fromPhone,
        body: args.body,
        twilioSid: args.twilioSid ?? null,
        status: 'received',
        relatedFlipRequestId: args.relatedFlipRequestId ?? null,
        relatedTrackingLinkId: args.relatedTrackingLinkId ?? null,
      })
      .returning();
    return inserted[0];
  }

  async updateStatusBySid(args: {
    twilioSid: string;
    status: string;
    error?: string | null;
    deliveredAt?: Date | null;
  }): Promise<void> {
    if (!args.twilioSid) return;
    await this.db
      .update(smsMessages)
      .set({
        status: args.status,
        error: args.error ?? null,
        deliveredAt: args.deliveredAt ?? (args.status === 'delivered' ? new Date() : null),
      })
      .where(eq(smsMessages.twilioSid, args.twilioSid));
  }

  /** Public so tests can poke the dedupe window directly. */
  async findDedupeRow(
    tenantId: string,
    toPhone: string,
    body: string,
  ): Promise<SmsMessageRow | null> {
    const cutoff = new Date(Date.now() - DEDUPE_WINDOW_MS);
    const rows = await this.db
      .select()
      .from(smsMessages)
      .where(
        and(
          eq(smsMessages.tenantId, tenantId),
          eq(smsMessages.direction, 'outbound'),
          eq(smsMessages.toPhone, toPhone),
          eq(smsMessages.body, body),
          gte(smsMessages.createdAt, cutoff),
          isNotNull(smsMessages.body),
        ),
      )
      .orderBy(desc(smsMessages.createdAt))
      .limit(1);
    return rows[0] ?? null;
  }
}
