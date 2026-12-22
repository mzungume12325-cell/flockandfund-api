import crypto from "crypto";
import { Repos } from "../repositories/index.js";
import { ReminderDefinition, ReminderOccurrence } from "../models/index.js";
import { ReminderAdapter, ReminderAdapterRegistry, ReminderEntity } from "./ReminderAdapter.js";
import { TimezoneHelper } from "./TimezoneHelper.js";
import { NotificationHelper, CreateNotificationOptions } from "./NotificationHelper.js";
import { PreferenceGateHelper } from "./PreferenceGateHelper.js";
import { ChurchClock } from "../../../shared/helpers/ChurchClock.js";
import { getMembershipModuleGateway } from "../../../shared/modules/MembershipModuleGateway.js";
import { getMessagingModuleGateway } from "../../../shared/modules/MessagingModuleGateway.js";

const HORIZON_DAYS = 14;
const MAX_OFFSET_MIN = HORIZON_DAYS * 24 * 60;
const DAY_MS = 24 * 60 * 60000;
const MAX_SCAN_ATTEMPTS = 3;
const SMS_MAX = 160;
const SMS_OPT_OUT = " Reply STOP to opt out.";

// A row to queue, with the key it would have had before events moved to the church's clock.
interface PlannedReminder { row: ReminderOccurrence; formerISO?: string; formerKey?: string }

export interface DispatchResult { recipients: number; textsSent: number; textsSkipped: number }

// Reminder engine (architecture §5): expander materializes per-occurrence fire rows; dispatcher claims due rows and produces Notifications. Both ride existing timers — no new infra. Preference gate inside NotificationHelper is the single send-time chokepoint.
export class ReminderEngine {
  private static repos: Repos;

  static init(repos: Repos) {
    ReminderEngine.repos = repos;
  }

  private static ensureInit() {
    if (!ReminderEngine.repos) throw new Error("ReminderEngine not initialized. Call ReminderEngine.init(repos) first.");
  }

  static parseOffsets(csv: string | null | undefined): number[] {
    const raw = csv === undefined || csv === null || csv === "" ? "1440" : csv;
    const offsets = raw.split(",")
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= MAX_OFFSET_MIN);
    return [...new Set(offsets)].sort((a, b) => a - b);
  }

  private static async churchTimeZone(churchId: string, cache?: Map<string, string>): Promise<string> {
    if (cache?.has(churchId)) return cache.get(churchId)!;
    const tz = await ChurchClock.zone(churchId);
    cache?.set(churchId, tz);
    return tz;
  }

  // Idempotent (occurrenceKey unique). Called by cron and on definition save so last-minute events still fire (§5.8). Entity-level (entityId set) or scope-level (scopeId set, entityId null): scope fans out over every concrete entity the adapter reports.
  static async expandDefinition(def: ReminderDefinition, now: Date = new Date(), tzCache?: Map<string, string>): Promise<number> {
    this.ensureInit();
    if (!def.enabled) return 0;
    if (!def.entityId && !def.scopeId) return 0;
    const adapter = ReminderAdapterRegistry.get(def.entityType || "");
    if (!adapter) return 0;

    const tz = TimezoneHelper.usable(def.timeZone) || (await this.churchTimeZone(def.churchId!, tzCache));
    const horizon = new Date(now.getTime() + HORIZON_DAYS * 24 * 60 * 60000);

    if (def.entityId) {
      const entity = await adapter.loadEntity(def.churchId!, def.entityId);
      if (!entity) return 0;
      return this.materialize(def, adapter, entity, def.entityId, now, horizon, tz, false);
    }

    if (!adapter.loadScopeEntities) return 0;
    const entities = await adapter.loadScopeEntities(def.churchId!, def.scopeId!, now, horizon);
    let written = 0;
    for (const entity of entities) {
      if (!entity?.id) continue;
      written += await this.materialize(def, adapter, entity, entity.id, now, horizon, tz, true);
    }
    return written;
  }

  // Entity-level keys stay stable (`${defId}:${occISO}:${offset}`); scope rows namespace by entity id so occurrences never collide.
  private static async materialize(def: ReminderDefinition, adapter: ReminderAdapter, entity: ReminderEntity, entityId: string, now: Date, horizon: Date, tz: string, scoped: boolean): Promise<number> {
    // From a day back: a plan is dated midnight UTC and an all-day event midnight local, so on the day itself both look
    // over while their "day of" reminder is still to come. Send times already past are skipped below.
    const occurrences = await adapter.getOccurrences(entity, new Date(now.getTime() - DAY_MS), horizon, tz);
    const offsets = this.parseOffsets(def.offsets);
    const sendLocalTime = def.sendLocalTime || "09:00:00";
    const keyFor = (iso: string, offsetMin: number) => (scoped ? `${def.id}:${entityId}:${iso}:${offsetMin}` : `${def.id}:${iso}:${offsetMin}`);
    const planned: PlannedReminder[] = occurrences.flatMap((occ) => offsets.map((offsetMin) => ({
      row: {
        churchId: def.churchId,
        definitionId: def.id,
        entityType: def.entityType,
        entityId,
        category: def.category,
        message: def.message,
        occurrenceKey: keyFor(occ.startLocalISO, offsetMin),
        occLocalISO: occ.startLocalISO,
        fireAt: TimezoneHelper.computeFireAt(occ.startLocalDate, sendLocalTime, offsetMin, tz)
      },
      formerISO: occ.formerISO,
      formerKey: occ.formerISO ? keyFor(occ.formerISO, offsetMin) : undefined
    })));
    if (def.entityType === "event" && !scoped) return this.materializeEvent(def.id!, planned, now, tz);

    let written = 0;
    for (const { row } of planned) {
      if (row.fireAt.getTime() < now.getTime()) continue; // never fire a past occurrence
      await this.repos.reminderOccurrence.upsert(row);
      written++;
    }
    return written;
  }

  // Events used to be read on the server's UTC clock, so rows queued before that change carry other keys (and for one-time
  // evening events, a send time a day late). Every expansion squares the queue with what the event says now:
  // - a reminder that already went out under its former key is not queued again under the new one;
  // - one whose right time has already gone by keeps its former, later row while the event is still ahead: late beats never;
  // - any other future row the event no longer calls for (former keys, a deleted week) is cancelled.
  private static async materializeEvent(definitionId: string, planned: PlannedReminder[], now: Date, tz: string): Promise<number> {
    const repo = this.repos.reminderOccurrence;
    const rows = await repo.loadScheduledForDefinition(definitionId, new Date(now.getTime() - 2 * DAY_MS));
    const byKey = new Map(rows.map((r) => [r.occurrenceKey, r]));
    const isFuture = (d: Date) => new Date(d).getTime() > now.getTime();
    const wanted = new Set<string>();
    const sendTimes = new Set<number>();
    let written = 0;

    for (const { row, formerKey } of planned) {
      if (row.fireAt.getTime() < now.getTime()) continue;
      const former = formerKey !== row.occurrenceKey ? byKey.get(formerKey) : undefined;
      if (former && former.status !== "cancelled" && !(former.status === "pending" && isFuture(former.fireAt))) continue; // sent, or going out now
      await repo.upsert(row);
      wanted.add(row.occurrenceKey);
      sendTimes.add(row.fireAt.getTime());
      written++;
    }

    for (const { row, formerISO, formerKey } of planned) {
      if (row.fireAt.getTime() >= now.getTime() || !formerKey || formerKey === row.occurrenceKey) continue;
      const former = byKey.get(formerKey);
      if (!former || byKey.has(row.occurrenceKey) || !["pending", "cancelled"].includes(former.status) || !isFuture(former.fireAt)) continue;
      const fireAt = new Date(former.fireAt);
      const [day, time] = row.occLocalISO.split("T");
      const [hour, minute] = time.split(":").map(Number);
      if (fireAt >= ChurchClock.instant(tz, day, hour, minute) || sendTimes.has(fireAt.getTime())) continue;
      await repo.upsert({ ...row, occurrenceKey: formerKey, occLocalISO: formerISO, fireAt });
      wanted.add(formerKey);
      written++;
    }

    await repo.cancelFuturePending(rows.filter((r) => r.status === "pending" && !wanted.has(r.occurrenceKey) && isFuture(r.fireAt)).map((r) => r.id));
    return written;
  }

  static async expandAll(now: Date = new Date()): Promise<number> {
    this.ensureInit();
    const defs = (await this.repos.reminderDefinition.loadAllEnabled()) as ReminderDefinition[];
    const tzCache = new Map<string, string>();
    let total = 0;
    for (const def of defs) {
      try {
        total += await this.expandDefinition(def, now, tzCache);
      } catch (e) {
        console.error(`[ReminderEngine] expand failed for definition ${def.id}:`, e);
      }
    }
    return total;
  }

  // Rides existing 30-min timer; claims due rows and produces Notifications (ledger-fenced for idempotency).
  static async scan(): Promise<{ processed: number; sent: number }> {
    this.ensureInit();
    const due = (await this.repos.reminderOccurrence.loadDue(100)) as ReminderOccurrence[];
    let processed = 0;
    let sent = 0;
    for (const occ of due) {
      if (!(await this.repos.reminderOccurrence.claim(occ.id!))) continue; // another worker won it
      processed++;
      sent += (await this.dispatch(occ)).recipients;
    }
    return { processed, sent };
  }

  // Sends one claimed occurrence row; returns the fresh recipients and text outcomes (zeros when cancelled or failed).
  private static async dispatch(occ: ReminderOccurrence): Promise<DispatchResult> {
    const none: DispatchResult = { recipients: 0, textsSent: 0, textsSkipped: 0 };
    try {
      const def = await this.repos.reminderDefinition.load(occ.churchId!, occ.definitionId!);
      if (!def || !def.enabled) { await this.repos.reminderOccurrence.markCancelled(occ.id!); return none; }
      const adapter = ReminderAdapterRegistry.get(occ.entityType || "");
      if (!adapter) { await this.repos.reminderOccurrence.markCancelled(occ.id!); return none; }
      const entity = await adapter.loadEntity(occ.churchId!, occ.entityId!);
      if (!entity) { await this.repos.reminderOccurrence.markCancelled(occ.id!); return none; }

      const recipientMode = def.recipientMode || "auto";
      const recipients = await adapter.loadRecipients(occ.churchId!, entity, occ.occLocalISO!, recipientMode);
      const alreadySent = new Set(await this.repos.reminderSentLog.loadPersonIdsForOccurrence(occ.id!));
      const fresh = recipients.filter((r) => r.personId && !alreadySent.has(r.personId));
      let texts = { textsSent: 0, textsSkipped: 0 };

      if (fresh.length > 0) {
        const message = adapter.renderMessage ? await adapter.renderMessage(entity, occ.occLocalISO!, occ.message || undefined, recipientMode) : (occ.message || "You have a reminder");
        const link = adapter.link(entity, occ.occLocalISO!) || undefined;
        const options: CreateNotificationOptions = { category: occ.category, deliveryStartLevel: 1 };
        const channels: string[] = (def.channels || "").split(",").map((c: string) => c.trim());
        if (channels.includes("email")) {
          options.emailImmediate = true;
          // Send now rows can be made at will, so their emails draw on ChurchEmailLimiter like workflow email (also on a timer retry).
          if (this.isSendNowKey(occ.occurrenceKey)) options.churchAuthored = true;
          const emailByPerson = adapter.buildEmails ? await adapter.buildEmails(entity, occ.occLocalISO!, fresh, occ.message || undefined, recipientMode) : null;
          if (emailByPerson) options.emailByPerson = emailByPerson;
        }
        await NotificationHelper.createNotifications(
          fresh.map((r) => r.personId),
          occ.churchId!,
          adapter.contentType,
          occ.entityId!,
          message,
          link,
          undefined,
          options
        );
        await Promise.all(fresh.map((r) => this.repos.reminderSentLog.insertIgnore({
          churchId: occ.churchId,
          occurrenceId: occ.id,
          entityType: occ.entityType,
          entityId: occ.entityId,
          personId: r.personId,
          channel: "all",
          category: occ.category,
          status: "sent",
          // Key is source-namespaced by entityType (matches the serving writer's "plan:..." keys)
          // so the shared ledger's dedup fence can't collide across sources.
          idempotencyKey: crypto.createHash("sha256").update(`${occ.entityType}:${occ.id}:${r.personId}`).digest("hex")
        })));
        if (channels.includes("sms")) texts = await this.sendSms(occ, fresh.map((r) => r.personId), message);
      }
      await this.repos.reminderOccurrence.markSent(occ.id!, recipients.length);
      return { recipients: fresh.length, ...texts };
    } catch (e) {
      const error = String((e as Error)?.message || e);
      if ((Number(occ.attemptCount) || 0) + 1 < MAX_SCAN_ATTEMPTS) await this.repos.reminderOccurrence.markRetry(occ.id!, error);
      else await this.repos.reminderOccurrence.markFailed(occ.id!, error);
      return none;
    }
  }

  // Send now (issue #1584): one due-now row for the entity's next occurrence, dispatched synchronously. Scheduled rows are untouched and still send.
  static async sendNow(def: ReminderDefinition, now: Date = new Date()): Promise<DispatchResult> {
    this.ensureInit();
    if (!def.id || !def.entityId || !def.enabled) throw new Error("Send now needs a saved, enabled reminder on one task or event");
    const adapter = ReminderAdapterRegistry.get(def.entityType || "");
    if (!adapter) throw new Error(`No reminder adapter for ${def.entityType}`);
    const entity = await adapter.loadEntity(def.churchId!, def.entityId);
    if (!entity) throw new Error("Reminder target not found");

    const horizon = new Date(now.getTime() + HORIZON_DAYS * 24 * 60 * 60000);
    const tz = TimezoneHelper.usable(def.timeZone) || (await this.churchTimeZone(def.churchId!));
    const next = (await adapter.getOccurrences(entity, now, horizon, tz))[0];
    let occLocalISO = next?.startLocalISO;
    if (!occLocalISO) {
      occLocalISO = `${TimezoneHelper.localDate(now, tz)}T${def.sendLocalTime || "09:00:00"}`;
    }

    const occurrenceKey = `${def.id}:now:${now.getTime()}`;
    await this.repos.reminderOccurrence.upsert({
      churchId: def.churchId,
      definitionId: def.id,
      entityType: def.entityType,
      entityId: def.entityId,
      category: def.category,
      message: def.message,
      occurrenceKey,
      occLocalISO,
      fireAt: now
    });
    const occ = (await this.repos.reminderOccurrence.loadByKey(occurrenceKey)) as ReminderOccurrence | undefined;
    if (!occ || !(await this.repos.reminderOccurrence.claim(occ.id!))) return { recipients: 0, textsSent: 0, textsSkipped: 0 }; // the 30-minute timer won the row and is sending it
    return this.dispatch(occ);
  }

  private static isSendNowKey(occurrenceKey?: string): boolean {
    return (occurrenceKey || "").includes(":now:");
  }

  // "Church: message Reply STOP to opt out." trimmed to one 160-char segment.
  static smsBody(churchName: string, message: string): string {
    const prefix = churchName ? `${churchName}: ` : "";
    const room = SMS_MAX - prefix.length - SMS_OPT_OUT.length;
    const text = message.replace(/\s+/g, " ").trim();
    const body = text.length > room ? text.slice(0, Math.max(room - 1, 0)).trimEnd() + "…" : text;
    return prefix + body + SMS_OPT_OUT;
  }

  // Opt-in texts through the church's own provider: allowSms + category gate, then skip opted-out people and missing numbers. Each recipient gets its own ledger row so a text failure never re-sends the push/email.
  private static async sendSms(occ: ReminderOccurrence, personIds: string[], message: string): Promise<{ textsSent: number; textsSkipped: number }> {
    const churchId = occ.churchId!;
    const membership = getMembershipModuleGateway();
    const church = await membership.loadChurch(churchId);
    const churchTimeZone = await this.churchTimeZone(churchId);
    const prefs = ((await this.repos.notificationPreference.loadByPersonIds(personIds)) || []).filter((p) => p.churchId === churchId);
    const overrides = ((await this.repos.notificationPreferenceOverride.loadByPersonIds(personIds)) || []).filter((o) => o.churchId === churchId);
    const body = this.smsBody(church?.name || "", message);
    let noProvider = false;
    let textsSent = 0;
    for (const personId of personIds) {
      let status = "sent";
      let reason: string | undefined;
      try {
        const pref = prefs.find((p) => p.personId === personId);
        const gate = PreferenceGateHelper.evaluate(churchId, personId, occ.category || "", "sms", { pref, overrides: overrides.filter((o) => o.personId === personId), churchTimeZone });
        const person = gate.allow && !noProvider ? await membership.loadPerson(churchId, personId) : null;
        const phoneNumber = (person?.mobilePhone || "").trim();
        const optedOut = person?.smsOptedOut === true || person?.smsOptedOut === 1;
        reason = !gate.allow ? gate.reason : noProvider ? "no_provider" : !phoneNumber ? "no_phone" : optedOut ? "opted_out" : !person?.smsConsentDate ? "no_consent" : undefined;
        if (reason) status = "suppressed";
        else {
          const recipient = { phoneNumber, firstName: person?.firstName, lastName: person?.lastName, displayName: person?.displayName };
          const result = await getMessagingModuleGateway().sendPersonText(churchId, personId, recipient, body, church?.name || "");
          if (!result.ok) {
            noProvider = result.reason === "no_provider";
            status = noProvider ? "suppressed" : "failed";
            reason = result.reason;
          }
        }
      } catch {
        status = "failed";
        reason = "send_error";
      }
      await this.repos.reminderSentLog.insertIgnore({
        churchId,
        occurrenceId: occ.id,
        entityType: occ.entityType,
        entityId: occ.entityId,
        personId,
        channel: "sms",
        category: occ.category,
        status,
        reason: reason?.slice(0, 40),
        idempotencyKey: crypto.createHash("sha256").update(`${occ.entityType}:${occ.id}:${personId}:sms`).digest("hex")
      });
      if (status === "sent") textsSent++;
    }
    return { textsSent, textsSkipped: personIds.length - textsSent };
  }

  static async cancelEntity(churchId: string, entityType: string, entityId: string): Promise<void> {
    this.ensureInit();
    await this.repos.reminderOccurrence.cancelPendingForEntity(churchId, entityType, entityId);
  }

  static async reExpandForEntity(churchId: string, entityType: string, entityId: string): Promise<void> {
    this.ensureInit();
    const defs = (await this.repos.reminderDefinition.loadForEntity(churchId, entityType, entityId)) as ReminderDefinition[];
    for (const def of defs) {
      await this.repos.reminderOccurrence.cancelFuturePendingForDefinition(def.id!); // drop stale future rows; due ones still dispatch
      await this.expandDefinition(def);
    }
  }

  static async reExpandForScope(churchId: string, entityType: string, scopeId: string): Promise<void> {
    this.ensureInit();
    const defs = (await this.repos.reminderDefinition.loadForScope(churchId, entityType, scopeId)) as ReminderDefinition[];
    for (const def of defs) {
      await this.repos.reminderOccurrence.cancelFuturePendingForDefinition(def.id!);
      await this.expandDefinition(def);
    }
  }

  // InternalEventBus subscriber — content/doing publish entity mutations; we keep
  // occurrences in sync without waiting for midnight. event.* and plan.*/task.*
  // arrive via WebhookDispatcher.emit / InternalEventBus.publish respectively.
  // Bound at the subscription site (index.ts) so `this` resolves to the class.
  static async handleBusEvent(churchId: string, event: string, payload: { id?: string; planTypeId?: string } | null | undefined): Promise<void> {
    if (!this.repos) return;
    const id = payload?.id;
    if (!id) return;
    if (event === "event.destroyed") await this.cancelEntity(churchId, "event", id);
    else if (event === "event.created" || event === "event.updated") await this.reExpandForEntity(churchId, "event", id);
    else if (event === "event.exceptionsChanged") await this.reExpandForEntity(churchId, "event", id); // a week was cancelled or put back
    else if (event === "plan.destroyed") await this.cancelEntity(churchId, "plan", id);
    else if (event === "plan.updated") {
      await this.reExpandForEntity(churchId, "plan", id); // per-plan definitions
      if (payload?.planTypeId) await this.reExpandForScope(churchId, "plan", payload.planTypeId); // planType-scoped serving reminders
    } else if (event === "task.destroyed") await this.cancelEntity(churchId, "task", id);
    else if (event === "task.updated") await this.reExpandForEntity(churchId, "task", id);
  }
}
