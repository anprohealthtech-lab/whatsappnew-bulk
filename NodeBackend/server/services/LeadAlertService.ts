/**
 * LeadAlertService — tells the clinic's staff on WhatsApp when someone fills a
 * Meta lead form (Facebook / Instagram instant form).
 *
 * A lead that is called back within minutes books; one that waits until someone
 * remembers to open Ads Manager does not. So a short tick reads the form's new
 * leads from the Graph API and sends each one to the staff numbers through the
 * clinic's own Cloud API number.
 *
 * Polling, not the `leadgen` webhook: the webhook needs a Page subscription and
 * app-dashboard setup that can silently lapse, while a 2-minute poll needs only
 * the Page token the social scheduler already uses.
 *
 * The alert is an approved template, never free text. Staff will rarely have
 * written to the clinic number in the last 24 hours, and outside that window
 * Meta accepts a free-text send and then drops it, which would look like
 * success here.
 *
 * Privacy: `lead_alerts` stores the lead id and status only — no name, no phone.
 * The person's details exist in the WhatsApp message and at Meta, nowhere else.
 *
 * Env:
 *   LEAD_ALERT_MODE=off|log|send     off (default) = inert; log = record new
 *                                    leads without messaging anyone
 *   LEAD_ALERT_FORM_IDS=<id>,<id>    the lead forms to watch
 *   LEAD_ALERT_TO=9198...,9199...    staff WhatsApp numbers, digits with country code
 *   LEAD_ALERT_USER=<user_id>        owner of the Cloud API session that sends
 *   LEAD_ALERT_SESSION=cloud         that session's name (default "cloud")
 *   LEAD_ALERT_TEMPLATE=new_lead_alert   approved template with 5 body variables:
 *                                    form name, name, phone, other answers, time
 *   LEAD_ALERT_TEMPLATE_LANG=en
 *   LEAD_ALERT_TICK_MS=120000
 *   LEAD_ALERT_MAX_AGE_HOURS=6       older leads are never alerted, so switching
 *                                    this on does not replay a form's history
 *   SOCIAL_FB_PAGE_ID, SOCIAL_FB_TOKEN   shared with SocialPostService
 *
 * A second, independent route (another Page, sender and staff list) — used for
 * the AnPro Smart Reports "free demo" form, whose leads go to the demo team
 * from the AnPro number. Active when LEAD_ALERT_2_FORM_IDS is set; it follows
 * LEAD_ALERT_MODE.
 *   LEAD_ALERT_2_FORM_IDS, LEAD_ALERT_2_TO, LEAD_ALERT_2_USER, LEAD_ALERT_2_SESSION
 *   LEAD_ALERT_2_PAGE_ID             the Page that owns those forms
 *   LEAD_ALERT_2_TOKEN               optional; a token that can read that Page
 *                                    (defaults to SOCIAL_FB_TOKEN)
 *   LEAD_ALERT_2_TEMPLATE, LEAD_ALERT_2_TEMPLATE_LANG
 *   LEAD_ALERT_2_LAYOUT=lead5|order6 lead5 = the 5 variables above; order6 = the
 *                                    6 variables of `sr_checkout_alert` (update,
 *                                    business, contact person, phone, plan, time),
 *                                    reused because it is already approved on
 *                                    the AnPro WhatsApp account
 */

import { and, eq, gte, lt } from 'drizzle-orm';
import { db } from '../db';
import { leadAlerts } from '@shared/schema';
import { log } from '../utils';
import { sessionManager } from './WhatsAppSessionManager';

const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v25.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const DEFAULT_TICK_MS = 2 * 60 * 1000;
const MAX_ATTEMPTS = 3;

type Mode = 'off' | 'log' | 'send';

interface Lead {
  id: string;
  created_time: string;
  ad_name?: string;
  platform?: string;
  field_data?: Array<{ name: string; values?: string[] }>;
}

function mode(): Mode {
  const raw = (process.env.LEAD_ALERT_MODE || 'off').trim().toLowerCase();
  return raw === 'log' || raw === 'send' ? raw : 'off';
}

function list(name: string): string[] {
  return (process.env[name] || '').split(',').map((v) => v.trim()).filter(Boolean);
}

function maxAgeMs(): number {
  const hours = parseFloat(process.env.LEAD_ALERT_MAX_AGE_HOURS || '6');
  return (Number.isFinite(hours) && hours > 0 ? hours : 6) * 60 * 60 * 1000;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function graphGet(pathname: string, params: Record<string, string>): Promise<any> {
  const url = new URL(`${GRAPH_BASE}/${pathname}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await fetch(url.toString());
  const payload: any = await response.json().catch(() => ({}));
  if (!response.ok || payload?.error) {
    const err = payload?.error || {};
    throw new Error(`${err.message || `HTTP ${response.status}`}${err.code ? ` · code ${err.code}` : ''}`);
  }
  return payload;
}

/** A template variable may not hold a newline, a tab or a run of spaces, and must not be empty. */
function clean(value: string, max: number): string {
  const text = (value || '').replace(/\s+/g, ' ').trim().slice(0, max);
  return text || '-';
}

function istTime(iso: string): string {
  const at = new Date(iso);
  if (isNaN(at.getTime())) return '-';
  return at.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true,
  });
}

const NAME_FIELDS = ['full_name', 'name', 'first_name'];
const PHONE_FIELDS = ['phone_number', 'phone'];

/** The five template variables for one lead. */
function templateParams(lead: Lead, formName: string): string[] {
  const fields: Record<string, string> = {};
  for (const item of lead.field_data || []) fields[item.name] = (item.values || []).join(', ');

  const pick = (keys: string[]) => keys.map((k) => fields[k]).find(Boolean) || '';
  const others = Object.keys(fields)
    .filter((k) => NAME_FIELDS.indexOf(k) === -1 && PHONE_FIELDS.indexOf(k) === -1)
    .map((k) => `${k.replace(/_/g, ' ')}: ${fields[k]}`);
  if (lead.ad_name) others.push(`ad: ${lead.ad_name}`);

  return [
    clean(formName, 80),
    clean(pick(NAME_FIELDS), 80),
    clean(pick(PHONE_FIELDS), 30),
    clean(others.join('; '), 400),
    clean(istTime(lead.created_time), 40),
  ];
}

/**
 * The six variables of `sr_checkout_alert` (update, business, contact person,
 * phone, plan, time) filled from a lead: the lab and city stand in for the
 * business, the remaining answers for the plan.
 */
function orderParams(lead: Lead, formName: string): string[] {
  const fields: Record<string, string> = {};
  for (const item of lead.field_data || []) fields[item.name] = (item.values || []).join(', ');

  const pick = (keys: string[]) => keys.map((k) => fields[k]).find(Boolean) || '';
  const business = [fields.lab_name || fields.company_name, fields.city].filter(Boolean).join(', ');
  const used = NAME_FIELDS.concat(PHONE_FIELDS, ['lab_name', 'company_name', 'city']);
  const others = Object.keys(fields)
    .filter((k) => used.indexOf(k) === -1)
    .map((k) => `${k.replace(/_/g, ' ')}: ${fields[k].replace(/_/g, ' ')}`);

  return [
    clean(`NEW LEAD from the ${formName} form - please call back`, 120),
    clean(business, 120),
    clean(pick(NAME_FIELDS), 80),
    clean(pick(PHONE_FIELDS), 30),
    clean(others.join('; '), 300),
    clean(istTime(lead.created_time), 40),
  ];
}

/** One set of forms with its own Page, sender and staff list. */
interface Route {
  label: string;
  formIds: string[];
  to: string[];
  user: string;
  session: string;
  template: string;
  language: string;
  layout: 'lead5' | 'order6';
  pageId: string;
  token: string;
}

function routes(): Route[] {
  const out: Route[] = [{
    label: 'clinic',
    formIds: list('LEAD_ALERT_FORM_IDS'),
    to: list('LEAD_ALERT_TO'),
    user: process.env.LEAD_ALERT_USER || '',
    session: process.env.LEAD_ALERT_SESSION || 'cloud',
    template: process.env.LEAD_ALERT_TEMPLATE || 'new_lead_alert',
    language: process.env.LEAD_ALERT_TEMPLATE_LANG || 'en',
    layout: 'lead5',
    pageId: process.env.SOCIAL_FB_PAGE_ID || '',
    token: process.env.SOCIAL_FB_TOKEN || '',
  }, {
    label: 'route2',
    formIds: list('LEAD_ALERT_2_FORM_IDS'),
    to: list('LEAD_ALERT_2_TO'),
    user: process.env.LEAD_ALERT_2_USER || '',
    session: process.env.LEAD_ALERT_2_SESSION || 'cloud',
    template: process.env.LEAD_ALERT_2_TEMPLATE || 'new_lead_alert',
    language: process.env.LEAD_ALERT_2_TEMPLATE_LANG || 'en',
    layout: (process.env.LEAD_ALERT_2_LAYOUT || '').trim() === 'order6' ? 'order6' : 'lead5',
    pageId: process.env.LEAD_ALERT_2_PAGE_ID || '',
    token: process.env.LEAD_ALERT_2_TOKEN || process.env.SOCIAL_FB_TOKEN || '',
  }];
  return out.filter((r) => r.formIds.length > 0 && Boolean(r.pageId && r.token)
    && (mode() === 'log' || (r.to.length > 0 && Boolean(r.user))));
}

export class LeadAlertService {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private pageTokens = new Map<string, string>();
  private formNames = new Map<string, string>();

  configured(): boolean {
    return mode() !== 'off' && routes().length > 0;
  }

  startScheduler(): void {
    if (this.timer) return;
    if (!this.configured()) {
      log(`ℹ️ Lead alerts not started (LEAD_ALERT_MODE=${mode()}; needs form ids, recipients and a sender)`);
      return;
    }
    const tick = Number(process.env.LEAD_ALERT_TICK_MS) || DEFAULT_TICK_MS;
    this.timer = setInterval(() => {
      this.runOnce().catch((error) => log(`❌ Lead alert tick failed: ${errorMessage(error)}`));
    }, tick);
    const active = routes();
    log(`🔔 Lead alerts started (${mode()}, ${active.reduce((n, r) => n + r.formIds.length, 0)} form(s) on ${active.length} route(s): ${active.map((r) => `${r.label} -> ${r.to.length} recipient(s)`).join(', ')}, ${Math.round(tick / 1000)}s tick)`);
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async pageToken(route: Route): Promise<string> {
    const known = this.pageTokens.get(route.pageId);
    if (known) return known;
    const result = await graphGet(route.pageId, { fields: 'access_token', access_token: route.token });
    if (!result?.access_token) throw new Error('No Page token returned — check the token scopes (leads_retrieval)');
    this.pageTokens.set(route.pageId, String(result.access_token));
    return String(result.access_token);
  }

  private async formName(formId: string, token: string): Promise<string> {
    const known = this.formNames.get(formId);
    if (known) return known;
    let name = 'lead';
    try {
      name = String((await graphGet(formId, { fields: 'name', access_token: token })).name || name);
    } catch (error) {
      log(`[LeadAlert] Could not read the name of form ${formId}: ${errorMessage(error)}`);
    }
    this.formNames.set(formId, name);
    return name;
  }

  async runOnce(): Promise<{ found: number; sent: number; failed: number }> {
    const summary = { found: 0, sent: 0, failed: 0 };
    if (this.running || !this.configured()) return summary;
    this.running = true;
    try {
      const since = new Date(Date.now() - maxAgeMs());
      const active = routes();

      // One route failing (a rejected token, a deleted form) must not stop the other.
      for (const route of active) {
        try {
          const token = await this.pageToken(route);
          for (const formId of route.formIds) {
            const page = await graphGet(`${formId}/leads`, {
              fields: 'created_time,field_data,ad_name,platform',
              limit: '100',
              filtering: JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: Math.floor(since.getTime() / 1000) }]),
              access_token: token,
            });
            for (const lead of (page.data || []) as Lead[]) {
              // The insert is the claim: two instances run side by side during a
              // deploy, and only the one whose row lands sends the alert.
              const claimed = await db.insert(leadAlerts)
                .values({ leadId: String(lead.id), formId, status: 'sending', attempts: 1 })
                .onConflictDoNothing()
                .returning({ leadId: leadAlerts.leadId });
              if (!claimed.length) continue;
              summary.found += 1;
              await this.deliver(lead, formId, route, token, summary);
            }
          }
        } catch (error) {
          // A rejected Page token is the usual cause; drop it so the next tick asks again.
          this.pageTokens.delete(route.pageId);
          log(`[LeadAlert] Route ${route.label} failed this tick: ${errorMessage(error)}`);
        }
      }

      // Second chances for alerts that failed (the sending session was still
      // loading after a restart, a Meta hiccup). The details are read again
      // from Meta because none are kept here.
      const retry = await db.select().from(leadAlerts).where(and(
        eq(leadAlerts.status, 'failed'),
        lt(leadAlerts.attempts, MAX_ATTEMPTS),
        gte(leadAlerts.createdAt, since),
      ));
      for (const row of retry) {
        const taken = await db.update(leadAlerts)
          .set({ status: 'sending', attempts: row.attempts + 1 })
          .where(and(eq(leadAlerts.leadId, row.leadId), eq(leadAlerts.status, 'failed')))
          .returning({ leadId: leadAlerts.leadId });
        if (!taken.length) continue;
        try {
          const route = active.find((r) => r.formIds.indexOf(row.formId) !== -1);
          if (!route) throw new Error('The form of this lead is no longer watched');
          const token = await this.pageToken(route);
          const lead = await graphGet(row.leadId, {
            fields: 'created_time,field_data,ad_name,platform', access_token: token,
          }) as Lead;
          await this.deliver(lead, row.formId, route, token, summary);
        } catch (error) {
          await this.mark(row.leadId, 'failed', errorMessage(error));
          summary.failed += 1;
        }
      }
    } finally {
      this.running = false;
    }
    return summary;
  }

  private async mark(leadId: string, status: string, errorReason?: string): Promise<void> {
    await db.update(leadAlerts)
      .set({ status, errorReason: errorReason ? errorReason.slice(0, 500) : null, sentAt: status === 'sent' ? new Date() : null })
      .where(eq(leadAlerts.leadId, leadId));
  }

  private async deliver(lead: Lead, formId: string, route: Route, token: string, summary: { sent: number; failed: number }): Promise<void> {
    if (mode() !== 'send') {
      await this.mark(lead.id, 'logged');
      log(`[LeadAlert] New lead ${lead.id} on form ${formId} recorded (log mode, nobody messaged)`);
      return;
    }
    try {
      const session: any = await sessionManager.getSession(route.user, route.session);
      if (typeof session.sendTemplateMessage !== 'function') {
        throw new Error('The sending session is not a Cloud API session');
      }
      const formName = await this.formName(formId, token);
      const params = route.layout === 'order6' ? orderParams(lead, formName) : templateParams(lead, formName);

      const errors: string[] = [];
      let delivered = 0;
      for (const to of route.to) {
        try {
          await session.sendTemplateMessage(to, route.template, route.language, params);
          delivered += 1;
        } catch (error) {
          errors.push(errorMessage(error));
        }
      }
      // One staff phone reached is enough to call the lead back, so a partial
      // send counts as sent — retrying would message the others twice.
      if (!delivered) throw new Error(errors.join(' | ') || 'no recipients');
      await this.mark(lead.id, 'sent', errors.length ? `partial: ${errors.join(' | ')}` : undefined);
      summary.sent += 1;
      log(`[LeadAlert] Lead ${lead.id} sent to ${delivered} staff number(s)${errors.length ? `, ${errors.length} failed` : ''}`);
    } catch (error) {
      await this.mark(lead.id, 'failed', errorMessage(error));
      summary.failed += 1;
      log(`[LeadAlert] Could not send lead ${lead.id}: ${errorMessage(error)}`);
    }
  }
}

export const leadAlertService = new LeadAlertService();
