/**
 * SmartReportAlertService — tells AnPro staff on WhatsApp when someone starts
 * or finishes a Smart Reports purchase (smartreport.online checkout).
 *
 * Same shape as LeadAlertService: a short tick reads recent Smart Reports
 * orders from the product's own database (Supabase, read-only REST calls) and
 * sends each new order state to the staff numbers through AnPro's Cloud API
 * number. The checkout and payment code are not touched at all.
 *
 * What staff receive, once per order and state:
 *   pending    -> "Checkout form submitted - payment not received yet"
 *   completed  -> "PAYMENT RECEIVED"
 *   failed     -> "Payment failed"
 *   cancelled  -> "Payment cancelled by the customer"
 *   processing -> "Payment needs manual verification"
 * A "form submitted" alert with no "PAYMENT RECEIVED" after it is the abandoned
 * checkout to call back.
 *
 * The alert is an approved template (staff are outside the 24-hour window).
 *
 * Privacy: `sr_order_alerts` stores the order id, its state and send status
 * only — no name, no phone. Buyer details exist in the WhatsApp message and in
 * the product database, nowhere else.
 *
 * Env:
 *   SR_ALERT_MODE=off|log|send      off (default) = inert; log = record without messaging
 *   SR_ALERT_TO=9198...,9199...     staff WhatsApp numbers, digits with country code
 *   SR_ALERT_SUPABASE_URL           https://<ref>.supabase.co
 *   SR_ALERT_SUPABASE_KEY           key that can read payment_orders and users
 *   SR_ALERT_USER=<user_id>         owner of the Cloud API session that sends
 *   SR_ALERT_SESSION=cloud
 *   SR_ALERT_TEMPLATE=sr_checkout_alert   6 body variables: update, business,
 *                                   contact person, phone, plan, time
 *   SR_ALERT_TEMPLATE_LANG=en
 *   SR_ALERT_PLAN_ID=smart_reports
 *   SR_ALERT_TICK_MS=120000
 *   SR_ALERT_MAX_AGE_HOURS=6        a "form submitted" older than this is never
 *                                   announced, so switching on does not replay history
 */

import { and, eq, gte, lt } from 'drizzle-orm';
import { db } from '../db';
import { srOrderAlerts } from '@shared/schema';
import { log } from '../utils';
import { sessionManager } from './WhatsAppSessionManager';

const DEFAULT_TICK_MS = 2 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const FINAL_STATE_WINDOW_MS = 48 * 60 * 60 * 1000; // matches the gateway reconcile window

type Mode = 'off' | 'log' | 'send';

interface Order {
  id: string;
  user_id: string;
  status: string;
  amount: number | string | null;
  billing_cycle: string | null;
  created_at: string;
  updated_at?: string | null;
}

const EVENT_TEXT: Record<string, string> = {
  pending: 'Checkout form submitted - payment not received yet',
  completed: 'PAYMENT RECEIVED',
  failed: 'Payment failed',
  cancelled: 'Payment cancelled by the customer',
  processing: 'Payment needs manual verification',
};

function mode(): Mode {
  const raw = (process.env.SR_ALERT_MODE || 'off').trim().toLowerCase();
  return raw === 'log' || raw === 'send' ? raw : 'off';
}

function list(name: string): string[] {
  return (process.env[name] || '').split(',').map((v) => v.trim()).filter(Boolean);
}

function maxAgeMs(): number {
  const hours = parseFloat(process.env.SR_ALERT_MAX_AGE_HOURS || '6');
  return (Number.isFinite(hours) && hours > 0 ? hours : 6) * 60 * 60 * 1000;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A template variable may not hold a newline, a tab or a run of spaces, and must not be empty. */
function clean(value: unknown, max: number): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  return text || '-';
}

function istTime(iso: string | null | undefined): string {
  const at = new Date(iso || Date.now());
  if (isNaN(at.getTime())) return '-';
  return at.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true,
  });
}

/** Read-only PostgREST call to the Smart Reports database. */
async function supabaseGet(table: string, query: Record<string, string>): Promise<any[]> {
  const url = new URL(`${String(process.env.SR_ALERT_SUPABASE_URL).replace(/\/+$/, '')}/rest/v1/${table}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const key = String(process.env.SR_ALERT_SUPABASE_KEY);
  const response = await fetch(url.toString(), { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  const payload: any = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(payload)) {
    throw new Error(`Smart Reports database read failed (${table}): ${payload?.message || `HTTP ${response.status}`}`);
  }
  return payload;
}

const ORDER_FIELDS = 'id,user_id,status,amount,billing_cycle,created_at,updated_at';

export class SmartReportAlertService {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  configured(): boolean {
    return mode() !== 'off'
      && Boolean(process.env.SR_ALERT_SUPABASE_URL && process.env.SR_ALERT_SUPABASE_KEY)
      && (mode() === 'log' || (list('SR_ALERT_TO').length > 0 && Boolean(process.env.SR_ALERT_USER)));
  }

  startScheduler(): void {
    if (this.timer) return;
    if (!this.configured()) {
      log(`ℹ️ Smart Report alerts not started (SR_ALERT_MODE=${mode()}; needs the database url/key, recipients and a sender)`);
      return;
    }
    const tick = Number(process.env.SR_ALERT_TICK_MS) || DEFAULT_TICK_MS;
    this.timer = setInterval(() => {
      this.runOnce().catch((error) => log(`❌ Smart Report alert tick failed: ${errorMessage(error)}`));
    }, tick);
    log(`🔔 Smart Report alerts started (${mode()}, ${list('SR_ALERT_TO').length} recipient(s), ${Math.round(tick / 1000)}s tick)`);
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Whether this order state is still worth announcing. */
  private fresh(order: Order): boolean {
    const age = Date.now() - new Date(order.created_at).getTime();
    if (!Number.isFinite(age)) return false;
    return order.status === 'pending' ? age <= maxAgeMs() : age <= FINAL_STATE_WINDOW_MS;
  }

  async runOnce(): Promise<{ found: number; sent: number; failed: number }> {
    const summary = { found: 0, sent: 0, failed: 0 };
    if (this.running || !this.configured()) return summary;
    this.running = true;
    try {
      const plan = process.env.SR_ALERT_PLAN_ID || 'smart_reports';
      const since = new Date(Date.now() - FINAL_STATE_WINDOW_MS);
      const orders = await supabaseGet('payment_orders', {
        select: ORDER_FIELDS, plan_id: `eq.${plan}`, created_at: `gte.${since.toISOString()}`,
        order: 'created_at.desc', limit: '200',
      }) as Order[];

      for (const order of orders) {
        if (!EVENT_TEXT[order.status] || !this.fresh(order)) continue;
        // The insert is the claim: two instances run side by side during a
        // deploy, and only the one whose row lands sends the alert.
        const claimed = await db.insert(srOrderAlerts)
          .values({ alertKey: `${order.id}:${order.status}`, orderId: String(order.id), orderStatus: order.status, status: 'sending', attempts: 1 })
          .onConflictDoNothing()
          .returning({ alertKey: srOrderAlerts.alertKey });
        if (!claimed.length) continue;
        summary.found += 1;
        await this.deliver(order, summary);
      }

      // Second chances for alerts that failed (session still loading after a
      // restart, template not approved yet, a Meta hiccup). Details are read
      // again from the product database because none are kept here.
      const retry = await db.select().from(srOrderAlerts).where(and(
        eq(srOrderAlerts.status, 'failed'),
        lt(srOrderAlerts.attempts, MAX_ATTEMPTS),
        gte(srOrderAlerts.createdAt, since),
      ));
      for (const row of retry) {
        const taken = await db.update(srOrderAlerts)
          .set({ status: 'sending', attempts: row.attempts + 1 })
          .where(and(eq(srOrderAlerts.alertKey, row.alertKey), eq(srOrderAlerts.status, 'failed')))
          .returning({ alertKey: srOrderAlerts.alertKey });
        if (!taken.length) continue;
        try {
          const [order] = await supabaseGet('payment_orders', { select: ORDER_FIELDS, id: `eq.${row.orderId}`, limit: '1' }) as Order[];
          if (!order) throw new Error('order no longer found');
          // Announce the state that was claimed, even if the order has moved on since.
          await this.deliver({ ...order, status: row.orderStatus }, summary);
        } catch (error) {
          await this.mark(row.alertKey, 'failed', errorMessage(error));
          summary.failed += 1;
        }
      }
    } finally {
      this.running = false;
    }
    return summary;
  }

  private async mark(alertKey: string, status: string, errorReason?: string): Promise<void> {
    await db.update(srOrderAlerts)
      .set({ status, errorReason: errorReason ? errorReason.slice(0, 500) : null, sentAt: status === 'sent' ? new Date() : null })
      .where(eq(srOrderAlerts.alertKey, alertKey));
  }

  private async templateParams(order: Order): Promise<string[]> {
    let buyer: any = {};
    try {
      [buyer = {}] = await supabaseGet('users', { select: 'clinic_name,name,contact_phone', id: `eq.${order.user_id}`, limit: '1' });
    } catch (error) {
      log(`[SRAlert] Could not read the buyer of order ${order.id}: ${errorMessage(error)}`);
    }
    const amount = Number(order.amount);
    const plan = [order.billing_cycle ? `Smart Reports ${order.billing_cycle}` : 'Smart Reports',
      Number.isFinite(amount) && amount > 0 ? `Rs ${amount.toFixed(0)}` : ''].filter(Boolean).join(', ');
    const when = order.status === 'pending' ? order.created_at : (order.updated_at || order.created_at);
    return [
      clean(EVENT_TEXT[order.status], 80),
      clean(buyer.clinic_name, 60),
      clean(buyer.name, 60),
      clean(buyer.contact_phone, 20),
      clean(plan, 60),
      clean(istTime(when), 40),
    ];
  }

  private async deliver(order: Order, summary: { sent: number; failed: number }): Promise<void> {
    const alertKey = `${order.id}:${order.status}`;
    if (mode() !== 'send') {
      await this.mark(alertKey, 'logged');
      log(`[SRAlert] Order ${order.id} is ${order.status} (log mode, nobody messaged)`);
      return;
    }
    try {
      const session: any = await sessionManager.getSession(
        String(process.env.SR_ALERT_USER), process.env.SR_ALERT_SESSION || 'cloud');
      if (typeof session.sendTemplateMessage !== 'function') {
        throw new Error('The sending session is not a Cloud API session');
      }
      const params = await this.templateParams(order);
      const template = process.env.SR_ALERT_TEMPLATE || 'sr_checkout_alert';
      const language = process.env.SR_ALERT_TEMPLATE_LANG || 'en';

      const errors: string[] = [];
      let delivered = 0;
      for (const to of list('SR_ALERT_TO')) {
        try {
          await session.sendTemplateMessage(to, template, language, params);
          delivered += 1;
        } catch (error) {
          errors.push(errorMessage(error));
        }
      }
      // One staff phone reached is enough, so a partial send counts as sent —
      // retrying would message the others twice.
      if (!delivered) throw new Error(errors.join(' | ') || 'no recipients');
      await this.mark(alertKey, 'sent', errors.length ? `partial: ${errors.join(' | ')}` : undefined);
      summary.sent += 1;
      log(`[SRAlert] Order ${order.id} (${order.status}) sent to ${delivered} staff number(s)${errors.length ? `, ${errors.length} failed` : ''}`);
    } catch (error) {
      await this.mark(alertKey, 'failed', errorMessage(error));
      summary.failed += 1;
      log(`[SRAlert] Could not send order ${order.id} (${order.status}): ${errorMessage(error)}`);
    }
  }
}

export const smartReportAlertService = new SmartReportAlertService();
