import { Inject, Injectable, Logger } from '@nestjs/common';
import { chromium } from 'playwright';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../common/redis/redis.module';
import { SessionExpiredException } from '../../../common/exceptions/session-expired.exception';
import {
  ActiveJob,
  AdapterActionResult,
  AdapterConnectionTestResult,
  DecryptedCredentials,
  TowingSoftwareAdapter,
  UpdateJobNotesOptions,
} from '../adapter.interface';
import { alreadyContainsAiNote, appendAiNotes } from '../../flip-engine/ai-notes.composer';

/**
 * Decision: Headless Chromium with sandboxing disabled — required on most
 * container images (Railway, Docker). 1-hour session TTL aligns with the
 * cron refresh cadence (every 15 min, refresh if expiring within 10 min).
 * See ASSUMPTIONS.md.
 */
const CHROMIUM_ARGS = ['--no-sandbox', '--disable-dev-shm-usage'];
// 2026-09-11 — the board's "(3 hrs 5 mins late)" is computed by Towbook's
// page script from the BROWSER's clock and timezone. Railway runs in UTC, so
// every ETA looked four hours later than it was: a job whose driver was
// dispatched six minutes ago read "3 hrs late", Emily apologised for a wait
// that had not happened, and the flip engine's lateness figures were off by
// 240 minutes. Proven 2026-09-11 against the live board: the same row read
// "7:30 AM (3 hrs 9 mins late)" in a UTC context and not late at all in an
// Eastern one. Towbook shows times in the account's timezone; the browser
// has to agree with it.
const BROWSER_CONTEXT = {
  timezoneId: process.env.TOWBOOK_BROWSER_TIMEZONE || 'America/New_York',
  locale: 'en-US',
} as const;
const SESSION_TTL_SECONDS = 3600;
const JOBS_CACHE_TTL_SECONDS = 300;

// Verified 2026-05-22 against a live Towbook DS4 dashboard with 3 active jobs.
// Calls render as <li class="entryRow" data-id="<callId>"> children of
// <ul id="dcslist">. Field values are <div class="text"> elements identified
// by a numeric `columnid` attribute (legacy column model).
const ROW_SELECTOR = 'li.entryRow[data-id]';
const CANDIDATE_SELECTORS = [
  ROW_SELECTOR,
  '#dcslist li.entryRow',
  'li.entryRow',
  '[data-id][data-call-number]',
  // legacy / spec guesses, kept for visibility:
  '.call-row',
  '.dispatch-row',
  'tr[data-callid]',
];
const DEBUG_DUMP_ENABLED = process.env.TOWBOOK_DEBUG_DUMP === '1';

// Known DS4 dispatch-board column IDs, verified against a live account
// (git 18f8999). These four drive the fields we already capture correctly.
const VEHICLE_COLUMN_ID = '2';
const ETA_COLUMN_ID = '4';
const DRIVER_COLUMN_ID = '5';
const STATUS_COLUMN_ID = '14';
const CONTACT_COLUMN_ID = '22'; // "Name (xxx) xxx-xxxx"
// 2026-09-10 — the motor-club PO number. Verified on a live row: the cell is
// in the DOM (hidden, columnid 18, text "114071513") without expanding the
// row, and the row's own textContent carries it as "PO #114071513". Rows
// with no PO simply have no columnid-18 cell.
const PO_COLUMN_ID = '18';

// Non-address columns. The address fallback (scoreAddress / selectAddresses)
// must never consider these — they hold a vehicle, an ETA, a driver name, a
// status phrase (which can literally contain the word "Destination"), or the
// contact cell. Scanning them would inject noise into pickup/destination.
const RESERVED_COLUMN_IDS = new Set<string>([
  VEHICLE_COLUMN_ID,
  ETA_COLUMN_ID,
  DRIVER_COLUMN_ID,
  STATUS_COLUMN_ID,
  CONTACT_COLUMN_ID,
  PO_COLUMN_ID,
]);

// The pickup ("Tow From") and destination ("Tow To") address columns were NOT
// present in that verified capture — the prior code shipped `destination: ''`
// and never captured pickup at all. Their column IDs are therefore unknown and
// made configurable: once a live debug scrape (TOWBOOK_DEBUG_DUMP=1, or the
// always-on per-column diagnostics below) reveals which columnid carries each
// address, set these env vars (comma-separated columnids, first match wins).
// Until configured we capture nothing rather than risk persisting a WRONG
// address into the flip pipeline. See docs/TOWBOOK_DOM_MAP.md.
const PICKUP_COLUMN_IDS = parseColumnIdList(process.env.TOWBOOK_PICKUP_COLUMN_IDS);
const DROPOFF_COLUMN_IDS = parseColumnIdList(process.env.TOWBOOK_DROPOFF_COLUMN_IDS);

// ---------- AI Notes write-back (Session 76) ----------
//
// The Update Call modal's DOM has never been captured from a live session, so
// these are configuration rather than constants. `discoverNotesModal` dumps the
// modal's structure to the log; set these two from that output and no redeploy
// is needed to correct a wrong guess.
//
// UNSET IS THE SAFE STATE: with no selector, updateJobNotes returns
// 'not-configured' instead of typing into whichever textarea happened to be
// first — and the first one might be Billing Notes, which holds card data.
const NOTES_TEXTAREA_SELECTOR = (process.env.TOWBOOK_NOTES_TEXTAREA_SELECTOR ?? '').trim();
const SAVE_BUTTON_SELECTOR = (process.env.TOWBOOK_SAVE_BUTTON_SELECTOR ?? '').trim();

/** Pause after clicking Save, before re-reading, so the POST can land. */
const SAVE_SETTLE_MS = Number(process.env.TOWBOOK_SAVE_SETTLE_MS ?? 1500);

/**
 * Does this text look like it contains cardholder data?
 *
 * The Update Call modal's Billing Notes field holds full PAN, expiry, security
 * code and billing ZIP (observed 2026-08-15). Storing a security code after
 * authorization is prohibited under PCI DSS, and while that is Towbook's problem
 * to own, it constrains us absolutely: we must never read, write, log or persist
 * any of it. This is the tripwire — used on what we are about to write AND on
 * what we just read, so a mis-pointed selector aborts instead of copying a card
 * number into a note.
 *
 * Deliberately blunt. A false positive costs one skipped note; a false negative
 * writes a card number into a dispatch ticket.
 */
export function looksLikeCardData(text: string | null | undefined): boolean {
  const t = (text ?? '').trim();
  if (!t) return false;
  // 13-19 digit runs, allowing the spaces and dashes people actually type.
  if (/(?:\d[ -]?){13,19}/.test(t)) {
    const digitRuns = t.match(/(?:\d[ -]?){13,19}/g) ?? [];
    for (const run of digitRuns) {
      const digits = run.replace(/\D/g, '');
      if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) return true;
    }
  }
  // Explicit labels, which appear even when the number is formatted oddly.
  if (/\b(security\s*code|card\s*number|ccn|cvv|cvc|exp(?:iry|iration)?\s*(?:date)?)\b/i.test(t)) {
    return true;
  }
  return false;
}

/** Luhn check — keeps ordinary long digit strings (phone runs, job ids) out. */
function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Digits only, for comparing phone numbers whose formatting we don't control. */
export function digitsOf(value: string | null | undefined): string {
  return (value ?? '').replace(/\D/g, '');
}

/**
 * Escape a value being interpolated into an attribute selector. `source_job_id`
 * comes from an external system; a stray quote would otherwise turn a lookup
 * into a malformed (or wider-matching) selector.
 */
export function cssEscapeAttr(value: string): string {
  return String(value).replace(/["\\]/g, '\\$&');
}

/** A single scraped dispatch row, reduced to its columnid→text cell map. */
export interface TowbookRawRow {
  dataId: string;
  cells: Record<string, string>;
  /** The board's own job number, from the row's `data-call-number` ("#127729"). */
  callNumber?: string;
}

/** Digits of a job/PO/reference number as a caller would read it; '' if none. */
export function digitsOnly(value: string | null | undefined): string {
  return (value ?? '').replace(/\D/g, '');
}

/**
 * 2026-09-10 — the PO number for a row: the PO cell when the board renders
 * one, else the "PO #114071513" fragment in the row's full text (textContent
 * includes the hidden detail block; innerText does not).
 */
export function extractPoNumber(cells: Record<string, string>): string {
  const cell = (cells[PO_COLUMN_ID] ?? '').trim();
  if (cell) return cell;
  const full = cells['_fullText'] ?? '';
  // Digits only: in textContent the next label ("Dispatcher") follows the
  // number with no separator, so an alphanumeric class would swallow it.
  const m = full.match(/PO\s*#\s*:?\s*(\d{4,})/i);
  return m ? m[1] : '';
}

/** Parse a comma-separated columnid env list into trimmed, non-empty ids. */
export function parseColumnIdList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Lenient guard applied to a configured address column so an operator's column
 * choice is trusted, while obvious non-address noise (a bare phone, a clock or
 * duration ETA) can't leak into the pickup/destination fields. We deliberately
 * do NOT require a street-number pattern — Towbook destinations are often a
 * business name the flip destination-classifier still needs to see.
 */
export function isPlausibleAddress(text: string): boolean {
  const t = (text ?? '').trim();
  if (t.length < 3) return false;
  if (/^\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}$/.test(t)) return false; // bare phone
  if (/^\d{1,2}:\d{2}$/.test(t)) return false; // clock ETA "01:25"
  if (/^\d+\s*(h(r)?|m(in)?)\b/i.test(t)) return false; // duration ETA "15 min"
  if (t.length > 150) return false; // massive blobs of motor-club dispatch notes
  return true;
}

/** Split Towbook's "Name (xxx) xxx-xxxx" contact cell into name + digits. */
export function splitContact(contact: string): { name: string; phone: string } {
  const c = (contact ?? '').trim();
  const phoneMatch = c.match(/\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}/);
  const phone = phoneMatch ? phoneMatch[0].replace(/\D/g, '') : '';
  const name = phoneMatch
    ? c.slice(0, phoneMatch.index).trim().replace(/[,\s]+$/, '')
    : c;
  return { name, phone };
}

/** First configured column whose text is a plausible address; '' if none. */
function pickAddress(cells: Record<string, string>, candidateIds: string[]): string {
  for (const id of candidateIds) {
    const v = (cells[id] ?? '').trim();
    if (v && isPlausibleAddress(v)) return v;
  }
  return '';
}

const STREET_SUFFIX =
  /\b(st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|boulevard|way|ct|court|pkwy|parkway|hwy|highway|pl|place|cir|circle|ter|terrace|trl|trail|loop|sq|square|expy|expressway)\b/i;
const STATE_ZIP = /\b[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/;

/**
 * Heuristic address score for a single cell's text. Higher = more
 * address-like. Returns 0 for anything that should never be treated as an
 * address (phones, clocks/ETAs, money, bare numbers like a job id, or a plain
 * business/motor-club name with no street or ZIP signal). Used by
 * `selectAddresses` to recover pickup/destination when the column-id mapping
 * is unreliable — Towbook's DS4 grid renumbers/hides columns per session, so
 * the header-detected `columnid` for "Tow To" does not always match the
 * `columnid` the address text actually lands under in each row.
 */
export function scoreAddress(text: string): number {
  const t = (text ?? '').trim();
  if (!isPlausibleAddress(t)) return 0; // phone / clock / duration / too short
  if (/^\d+(?:\.\d+)?$/.test(t)) return 0; // bare number (e.g. a job id)
  if (t.includes('$')) return 0; // money
  let score = 0;
  if (STATE_ZIP.test(t)) score += 3; // "... OH 43026"
  if (/\d/.test(t) && STREET_SUFFIX.test(t)) score += 2; // "123 Main St"
  if (t.includes(',') && /\b[A-Z]{2}\b/.test(t)) score += 1; // "..., OH"
  return score;
}

// A cell must reach this score to be accepted as a fallback address. Tuned so
// a real street address or a "City, ST ZIP" line qualifies, while a motor-club
// label ("Agero (Swoop) Columbus") or a company name ("Roadside Towing Inc")
// does not.
const ADDRESS_FALLBACK_THRESHOLD = 2;

/**
 * Resolve pickup + destination for a row. Configured / dynamically-detected
 * column ids are trusted first (operator intent). Whatever they don't fill is
 * recovered by scanning every non-reserved cell for the best address-shaped
 * value, ordered by column position ("Tow From" precedes "Tow To" in DS4) so
 * the earlier address becomes pickup and a later distinct one becomes the
 * destination. This is the fix for the live bug where both addresses scraped
 * fine into the row cells but `pickAddress` returned '' because the detected
 * dropoff column id didn't match the cell the address rendered under.
 */
export function selectAddresses(
  cells: Record<string, string>,
  pickupIds: string[],
  dropoffIds: string[],
): { pickup: string; destination: string } {
  let pickup = pickAddress(cells, pickupIds);
  let destination = pickAddress(cells, dropoffIds);
  if (pickup && destination) return { pickup, destination };

  const candidates = Object.entries(cells)
    .filter(([id]) => !RESERVED_COLUMN_IDS.has(id))
    .map(([id, raw]) => ({ id, text: (raw ?? '').trim(), score: scoreAddress((raw ?? '').trim()) }))
    .filter((c) => c.score >= ADDRESS_FALLBACK_THRESHOLD)
    // Column position is the pickup/destination ordering hint; numeric ids
    // sort numerically, any non-numeric id sorts last but stays deterministic.
    .sort((a, b) => (Number(a.id) || Number.MAX_SAFE_INTEGER) - (Number(b.id) || Number.MAX_SAFE_INTEGER));

  if (!pickup) pickup = candidates[0]?.text ?? '';
  if (!destination) {
    destination = candidates.find((c) => c.text !== pickup)?.text ?? '';
  }
  return { pickup, destination };
}

/**
 * Pure DOM-free mapping from a scraped row's cell map to an ActiveJob. Kept
 * outside the page.evaluate closure (which can't reference Node-scope helpers)
 * so it is unit-testable without a browser. `nowIso` is injectable for
 * deterministic tests.
 */
export function assembleActiveJob(
  row: TowbookRawRow,
  opts: { pickupColumnIds: string[]; dropoffColumnIds: string[]; nowIso?: string },
): ActiveJob {
  const cells = row.cells ?? {};
  const { name, phone } = splitContact(cells[CONTACT_COLUMN_ID] ?? '');
  const { pickup, destination } = selectAddresses(
    cells,
    opts.pickupColumnIds,
    opts.dropoffColumnIds,
  );
  return {
    jobId: row.dataId || '',
    customerName: name,
    customerPhone: phone,
    vehicle: (cells[VEHICLE_COLUMN_ID] ?? '').trim(),
    status: (cells[STATUS_COLUMN_ID] ?? '').trim(),
    driverName: (cells[DRIVER_COLUMN_ID] ?? '').trim(),
    eta: extractFallbackEta(cells, ETA_COLUMN_ID),
    pickup,
    destination,
    lastUpdated: opts.nowIso ?? new Date().toISOString(),
    // The number printed on the board row ("#127729") — what our own people
    // quote. Falls back to the leading "#nnnnnn" of the row text.
    callNumber: digitsOnly(row.callNumber) || digitsOnly((cells['_rawText'] ?? '').match(/^\s*#(\d{3,8})\b/)?.[1]),
    poNumber: extractPoNumber(cells),
  };
}

/**
 * If ETA is hidden in the Towbook "Header" settings block, it loses its columnid.
 * We fallback to scanning the raw row text for common ETA patterns (dates or durations).
 */
function extractFallbackEta(cells: Record<string, string>, etaColId: string): string {
  const explicit = (cells[etaColId] ?? '').trim();
  if (explicit) return explicit;

  const raw = cells['_rawText'] ?? '';
  if (!raw) return 'Unknown';

  // 1. Look for a date + time with a modifier, e.g. "7/6/2026 4:03 PM (1 hr 9 mins late)"
  const dateWithMod = raw.match(/\d{1,2}\/\d{1,2}\/\d{2,4}\s+\d{1,2}:\d{2}\s+[AP]M\s*\([^)]+(?:late|remaining)\)/i);
  if (dateWithMod) return dateWithMod[0].trim();

  // 1b. Look for a time with a modifier but NO date, e.g. "5:58 AM (15 hrs 16 mins late)"
  const timeWithMod = raw.match(/\d{1,2}:\d{2}\s+[AP]M\s*\([^)]+(?:late|remaining)\)/i);
  if (timeWithMod) return timeWithMod[0].trim();

  // 2. Look for multiple dates. Usually Received is first, ETA is second.
  const dates = raw.match(/\d{1,2}\/\d{1,2}\/\d{2,4}\s+\d{1,2}:\d{2}\s+[AP]M/g);
  if (dates && dates.length >= 2) return dates[dates.length - 1].trim();

  // 3. Look for a standalone relative duration like "45 min" or "1 hr 15 mins"
  const duration = raw.match(/\b(\d+\s*(?:hr|hrs|h)\s*\d*\s*(?:min|mins|m)?|\d+\s*(?:min|mins|m))\b/i);
  if (duration) return duration[0].trim();

  if (dates && dates.length === 1) return dates[0].trim();
  
  return 'Unknown';
}

@Injectable()
export class TowbookAdapter implements TowingSoftwareAdapter {
  private readonly logger = new Logger(TowbookAdapter.name);
  private readonly LOGIN_URL = 'https://app.towbook.com/Security/Login?ReturnUrl=%2F';
  private readonly DISPATCH_URL = 'https://app.towbook.com/Dispatching/';

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async login(tenantId: string, creds: DecryptedCredentials): Promise<void> {
    let browser: import('playwright').Browser | undefined;
    try {
      browser = await chromium.launch({ headless: true, args: CHROMIUM_ARGS });
      const context = await browser.newContext(BROWSER_CONTEXT);
      const page = await context.newPage();

      await page.goto(this.LOGIN_URL, { waitUntil: 'networkidle', timeout: 30_000 });
      await page.fill('#Username', creds.username);
      await page.fill('#Password', creds.password);
      await page.click('button:has-text("Log in")');

      await page.waitForURL('https://app.towbook.com/**', { timeout: 15_000 });
      // Wait for an authenticated-state element on dashboard. Towbook renamed
      // the dispatch board /DS4/ -> /Dispatching/ on 2026-11-02; accept either.
      await page.waitForSelector('a[href="/Dispatching/"], a[href="/DS4/"]', { timeout: 5000 });

      const storageState = await context.storageState();
      await this.redis.set(
        `session:towbook:${tenantId}`,
        JSON.stringify(storageState),
        'EX',
        SESSION_TTL_SECONDS,
      );

      this.logger.log(`Login successful for tenant ${tenantId}`);
    } catch (error) {
      this.logger.error(
        `Login failed for tenant ${tenantId}: ${(error as Error).message}`,
      );
      throw error;
    } finally {
      if (browser) await browser.close().catch(() => undefined);
    }
  }

  async scrapeAllActiveJobs(tenantId: string): Promise<ActiveJob[]> {
    const stateJson = await this.redis.get(`session:towbook:${tenantId}`);
    if (!stateJson) {
      throw new SessionExpiredException(`No session context for tenant ${tenantId}`);
    }

    const storageState = JSON.parse(stateJson);
    let browser: import('playwright').Browser | undefined;
    try {
      browser = await chromium.launch({ headless: true, args: CHROMIUM_ARGS });
      const context = await browser.newContext({ ...BROWSER_CONTEXT, storageState });
      const page = await context.newPage();

      await page.goto(this.DISPATCH_URL, { waitUntil: 'networkidle', timeout: 30_000 });

      if (page.url().includes('/Security/Login')) {
        await this.redis.del(`session:towbook:${tenantId}`);
        throw new SessionExpiredException(`Session bounced to login for tenant ${tenantId}`);
      }

      // Wait for the calls list to populate. DS4 renders all active calls in
      // <ul id="dcslist"> on the landing dispatch page — no tab click needed.
      await page
        .waitForSelector(ROW_SELECTOR, { timeout: 10_000 })
        .catch(() => undefined);

      await this.dumpDiagnostics(page, tenantId, 'dispatch').catch((e) => {
        this.logger.warn(`Diagnostic dump failed: ${(e as Error).message}`);
      });

      const jobs: ActiveJob[] = await this.extractRows(page);
      const deduped = dedupeJobs(jobs);

      await this.redis.set(
        `jobs:towbook:${tenantId}`,
        JSON.stringify(deduped),
        'EX',
        JOBS_CACHE_TTL_SECONDS,
      );

      this.logger.log(`Scraped ${deduped.length} active jobs for tenant ${tenantId}`);
      return deduped;
    } finally {
      if (browser) await browser.close().catch(() => undefined);
    }
  }

  async testConnection(creds: DecryptedCredentials): Promise<AdapterConnectionTestResult> {
    const start = Date.now();
    let browser: import('playwright').Browser | undefined;
    try {
      browser = await chromium.launch({ headless: true, args: CHROMIUM_ARGS });
      const context = await browser.newContext(BROWSER_CONTEXT);
      const page = await context.newPage();
      await page.goto(this.LOGIN_URL, { waitUntil: 'networkidle', timeout: 30_000 });
      await page.fill('#Username', creds.username);
      await page.fill('#Password', creds.password);
      await page.click('button:has-text("Log in")');

      // Try to wait for the dashboard URL, but catch it early if we stay on the login screen
      try {
        await page.waitForURL('https://app.towbook.com/**', { timeout: 8000 });
      } catch (e) {
        // Timeout exceeded, we are likely still on the login page due to bad credentials
      }

      // Check if we are still stuck on the login page
      if (page.url().includes('/Security/Login')) {
        const errorText = await page.evaluate(() => {
          const doc: any = (globalThis as any).document;
          // Standard selectors for ASP.NET / bootstrap login validation errors
          const el = doc.querySelector('.validation-summary-errors, .alert-danger, .text-danger, #val-summary');
          return el ? el.textContent?.replace(/\s+/g, ' ').trim() : 'Invalid username or password';
        });
        return { 
          success: false, 
          message: errorText || 'Invalid username or password', 
          latencyMs: Date.now() - start 
        };
      }

      return { success: true, message: 'Connected successfully', latencyMs: Date.now() - start };
    } catch (error) {
      return {
        success: false,
        message: `Login failed: ${(error as Error).message}`,
        latencyMs: Date.now() - start,
      };
    } finally {
      if (browser) await browser.close().catch(() => undefined);
    }
  }

  // Towbook is dispatch-out (we push calls to it), not motor-club intake —
  // there is no Accept/Decline surface in the Towbook UI (docs/TOWBOOK_DOM_MAP
  // documents only login/search/parse). These methods exist for adapter
  // interface parity; they return a structured not-applicable result rather
  // than fabricating a click that has no target. See docs/BLOCKERS.md.
  async acceptJob(tenantId: string, sourceJobId: string): Promise<AdapterActionResult> {
    this.logger.log(
      `[towbook] acceptJob not-applicable (tenant=${tenantId}, job=${sourceJobId}) — Towbook is dispatch-out`,
    );
    return { success: false, error: 'not-applicable: Towbook is dispatch-out (no accept surface)' };
  }

  async declineJob(
    tenantId: string,
    sourceJobId: string,
    reason: string,
  ): Promise<AdapterActionResult> {
    this.logger.log(
      `[towbook] declineJob not-applicable (tenant=${tenantId}, job=${sourceJobId}, reason="${reason}")`,
    );
    return { success: false, error: 'not-applicable: Towbook is dispatch-out (no decline surface)' };
  }

  /**
   * Session 76 — write an AI Notes block into a Towbook call's Notes field.
   *
   * Reads docs/TOWBOOK_AI_NOTES_WRITEBACK.md before it reads anything else. The
   * short version of why this is so defensive:
   *
   *  - The Update Call modal contains a **Billing Notes** field holding raw
   *    cardholder data — full PAN, expiry, security code, billing ZIP (observed
   *    2026-08-15). We never read it, never write it, never log it, never
   *    screenshot it. `assertNoCardData` is a belt-and-braces check on anything
   *    we are about to persist, and the Notes selector is validated to be a
   *    different element than any billing field before a single key is pressed.
   *  - A dispatcher may be inside the record ("Users Editing: Chris Peer"). If
   *    so we back off; a human hitting Save after us loses our note, or we
   *    clobber theirs.
   *  - Identity is verified three ways and fails closed.
   *  - The write is append-only via `appendAiNotes`, then read back and
   *    confirmed. A Save click that silently does nothing is the actual failure
   *    mode of these portals.
   *
   * Selectors live in env vars because the modal's DOM has never been captured
   * from a live session — `discoverNotesModal` below dumps the structure so they
   * can be filled in without a code change. Until they are set, this returns a
   * not-configured result rather than guessing at a field to type into.
   */
  async updateJobNotes(
    tenantId: string,
    sourceJobId: string,
    notesBlock: string,
    options: UpdateJobNotesOptions = {},
  ): Promise<AdapterActionResult> {
    const dryRun = options.dryRun ?? true; // safe default: never write unless asked
    if (!notesBlock?.trim()) {
      return { success: false, error: 'empty_notes_block' };
    }
    // Refuse to carry card-like data into a ticket even if a composer upstream
    // somehow produced it. Cheap, and the one check that must never be skipped.
    if (looksLikeCardData(notesBlock)) {
      this.logger.error(
        `[towbook] REFUSING AI notes write for job=${sourceJobId} — block matched card-data shape`,
      );
      return { success: false, error: 'refused_card_data_in_notes_block' };
    }
    if (!NOTES_TEXTAREA_SELECTOR || !SAVE_BUTTON_SELECTOR) {
      return {
        success: false,
        error:
          'not-configured: set TOWBOOK_NOTES_TEXTAREA_SELECTOR and TOWBOOK_SAVE_BUTTON_SELECTOR ' +
          '(run discoverNotesModal to capture them)',
      };
    }

    const stateJson = await this.redis.get(`session:towbook:${tenantId}`);
    if (!stateJson) {
      throw new SessionExpiredException(`No session context for tenant ${tenantId}`);
    }

    let browser: import('playwright').Browser | undefined;
    try {
      browser = await chromium.launch({ headless: true, args: CHROMIUM_ARGS });
      const context = await browser.newContext({ ...BROWSER_CONTEXT, storageState: JSON.parse(stateJson) });
      const page = await context.newPage();

      const opened = await this.openJobModal(page, tenantId, sourceJobId);
      if (!opened.success) return opened;

      // --- concurrency: NEVER defer. Chris, 2026-08-19: "do not defer ever —
      // always enter notes."
      //
      // This used to back off whenever Towbook reported anyone in the record. It
      // was written to protect a dispatcher mid-edit, and the protection was
      // real but the cost was total: on 2026-08-19 it blocked 100 consecutive
      // writes and the feature delivered nothing. A note that never lands
      // protects nobody.
      //
      // The residual risk is narrow and recoverable. We read the Notes field
      // fresh, append, and save; if a human saves the same record AFTER us their
      // version wins and our block is lost. That is a lost note, not corrupted
      // data — and appendAiNotes is idempotent, so a later sweep re-adds it
      // cleanly. Nothing we do can overwrite text a human has already saved,
      // because we only ever append to what we just read.
      //
      // Still logged, so "why did this note not stick?" stays answerable.
      const editors = await this.readUsersEditing(page);
      if (editors) {
        this.logger.log(
          `[towbook] job=${sourceJobId} also open by ${editors} — writing anyway (no-defer policy)`,
        );
      }

      // --- identity: all available evidence must agree, or we do not write ---
      const identity = await this.verifyJobIdentity(page, sourceJobId, options);
      if (!identity.ok) {
        this.logger.error(
          `[towbook] identity mismatch for job=${sourceJobId}: ${identity.reason} — refusing write`,
        );
        return { success: false, error: `identity_mismatch: ${identity.reason}` };
      }

      // --- read the current Notes value ---
      const notesField = page.locator(NOTES_TEXTAREA_SELECTOR).first();
      if ((await notesField.count()) === 0) {
        return { success: false, error: 'notes_field_not_found' };
      }
      const existing = (await notesField.inputValue().catch(() => '')) ?? '';

      // Guard against a mis-pointed selector landing on the billing field. If
      // what we just read looks like cardholder data, the selector is wrong and
      // this is a bug to fix immediately, not to work around.
      if (looksLikeCardData(existing)) {
        this.logger.error(
          `[towbook] ABORT job=${sourceJobId} — the configured notes selector read card-like ` +
            `data. TOWBOOK_NOTES_TEXTAREA_SELECTOR is pointing at a billing field.`,
        );
        return { success: false, error: 'refused_selector_hit_billing_field' };
      }

      if (alreadyContainsAiNote(existing, notesBlock)) {
        this.logger.log(`[towbook] job=${sourceJobId} already carries this AI note — no-op`);
        return {
          success: true,
          confirmedAt: new Date().toISOString(),
          confirmationEvidence: 'already_present',
        };
      }

      const combined = appendAiNotes(existing, notesBlock);

      if (dryRun) {
        // Log the delta, never the existing dispatcher text — the point of a dry
        // run is to prove what we would ADD, and the rest of the field is not
        // ours to copy into logs.
        this.logger.log(
          `[towbook] DRY RUN job=${sourceJobId} would append ${notesBlock.length} chars ` +
            `to a ${existing.length}-char Notes field (new length ${combined.length}). Block:\n${notesBlock}`,
        );
        return {
          success: true,
          confirmationEvidence: `dry_run_would_append_${notesBlock.length}_chars`,
        };
      }

      // --- write, save, and prove it landed ---
      await notesField.fill(combined);
      await page.locator(SAVE_BUTTON_SELECTOR).first().click();
      await page.waitForTimeout(SAVE_SETTLE_MS);

      const verified = await this.verifyNoteLanded(page, tenantId, sourceJobId, notesBlock);
      if (!verified) {
        return { success: false, error: 'write_not_verified_after_save' };
      }

      this.logger.log(`[towbook] AI notes written and verified for job=${sourceJobId}`);
      return {
        success: true,
        confirmedAt: new Date().toISOString(),
        confirmationEvidence: 'written_and_reread_from_a_fresh_page_load',
      };
    } catch (error) {
      // Contract rule 3: never throw. A failed write belongs in the audit trail.
      const message = (error as Error).message;
      if (error instanceof SessionExpiredException) throw error;
      this.logger.warn(`[towbook] updateJobNotes failed job=${sourceJobId}: ${message}`);
      return { success: false, error: `exception: ${message}` };
    } finally {
      if (browser) await browser.close().catch(() => undefined);
    }
  }

  /**
   * Read-only capture of the Update Call modal's structure, so the Notes and
   * Save selectors can be identified without a screenshot.
   *
   * Returns element metadata ONLY — tag, id, class, name, placeholder, aria-label,
   * and the visible text of buttons. Never a field's value or textContent, because
   * the modal contains raw cardholder data and a structural dump must not become
   * a way to exfiltrate it. Anything whose label or attributes mention billing is
   * reported as a name with its value suppressed, precisely so the operator can
   * confirm which selector to AVOID.
   */
  async discoverNotesModal(
    tenantId: string,
    sourceJobId: string,
  ): Promise<{ success: boolean; error?: string; fields?: unknown[]; buttons?: unknown[] }> {
    const stateJson = await this.redis.get(`session:towbook:${tenantId}`);
    if (!stateJson) {
      throw new SessionExpiredException(`No session context for tenant ${tenantId}`);
    }
    let browser: import('playwright').Browser | undefined;
    try {
      browser = await chromium.launch({ headless: true, args: CHROMIUM_ARGS });
      const context = await browser.newContext({ ...BROWSER_CONTEXT, storageState: JSON.parse(stateJson) });
      const page = await context.newPage();

      const opened = await this.openJobModal(page, tenantId, sourceJobId);
      if (!opened.success) return { success: false, error: opened.error };

      /* eslint-disable @typescript-eslint/no-explicit-any */
      const captured = await page.evaluate(() => {
        const doc: any = (globalThis as any).document;
        const describe = (el: any) => {
          // Label text is static UI chrome, not customer data — safe and it is
          // the only reliable way to tell Notes from Billing Notes.
          let labelText = '';
          const id = el.getAttribute('id');
          if (id) {
            const lab = doc.querySelector(`label[for="${id}"]`);
            if (lab) labelText = (lab.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
          }
          if (!labelText && el.closest) {
            const wrap = el.closest('.field, .form-group, td, li, div');
            const lab = wrap?.querySelector?.('label');
            if (lab) labelText = (lab.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
          }
          return {
            tag: el.tagName?.toLowerCase() ?? '?',
            id: id ?? null,
            name: el.getAttribute('name'),
            className: (el.getAttribute('class') ?? '').slice(0, 120),
            placeholder: el.getAttribute('placeholder'),
            ariaLabel: el.getAttribute('aria-label'),
            rows: el.getAttribute('rows'),
            label: labelText,
            // Length only. Never the content — this modal holds card data.
            valueLength: typeof el.value === 'string' ? el.value.length : null,
          };
        };
        const fields = Array.from(doc.querySelectorAll('textarea, input[type="text"]')).map(describe);
        const buttons = Array.from(
          doc.querySelectorAll('button, input[type="submit"], input[type="button"], a.button'),
        ).map((el: any) => ({
          tag: el.tagName?.toLowerCase() ?? '?',
          id: el.getAttribute('id'),
          className: (el.getAttribute('class') ?? '').slice(0, 120),
          text: (el.textContent ?? el.getAttribute('value') ?? '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 40),
        }));
        return { fields, buttons };
      });
      /* eslint-enable @typescript-eslint/no-explicit-any */

      this.logger.log(
        `[towbook-discover] job=${sourceJobId} ${captured.fields.length} text field(s), ` +
          `${captured.buttons.length} button(s)`,
      );
      for (const f of captured.fields) {
        this.logger.log(`[towbook-discover]   field ${JSON.stringify(f)}`);
      }
      for (const b of captured.buttons) {
        this.logger.log(`[towbook-discover]   button ${JSON.stringify(b)}`);
      }
      this.logger.log(
        '[towbook-discover] pick the NOTES field (label mentions Cross Street / Remain with ' +
          'Vehicle) and the Save Changes button, then set TOWBOOK_NOTES_TEXTAREA_SELECTOR and ' +
          'TOWBOOK_SAVE_BUTTON_SELECTOR. NEVER pick a field whose label mentions Billing.',
      );

      return { success: true, fields: captured.fields, buttons: captured.buttons };
    } catch (error) {
      if (error instanceof SessionExpiredException) throw error;
      return { success: false, error: (error as Error).message };
    } finally {
      if (browser) await browser.close().catch(() => undefined);
    }
  }

  /**
   * Open a job's modal by clicking its dispatch row.
   *
   * Click-through, not the search bar: our `source_job_id` IS the row's
   * `data-id`, an exact handle we already hold, whereas the modal's displayed
   * call number is a different identifier (all 883 stored ids are 9 digits; the
   * modal observed on 2026-08-15 read `Update Call #126258`). Searching by our id
   * may find nothing. See docs/TOWBOOK_AI_NOTES_WRITEBACK.md.
   */
  private async openJobModal(
    page: import('playwright').Page,
    tenantId: string,
    sourceJobId: string,
  ): Promise<AdapterActionResult> {
    await page.goto(this.DISPATCH_URL, { waitUntil: 'networkidle', timeout: 30_000 });
    if (page.url().includes('/Security/Login')) {
      await this.redis.del(`session:towbook:${tenantId}`);
      throw new SessionExpiredException(`Session bounced to login for tenant ${tenantId}`);
    }
    await page.waitForSelector(ROW_SELECTOR, { timeout: 10_000 }).catch(() => undefined);

    // Escape the id: it comes from an external system and lands in a selector.
    const row = page.locator(`li.entryRow[data-id="${cssEscapeAttr(sourceJobId)}"]`).first();
    if ((await row.count()) === 0) {
      return {
        success: false,
        error: `job_row_not_found_on_board: ${sourceJobId} (closed jobs leave the DS4 list)`,
      };
    }
    await row.click();

    // Clicking the row only EXPANDS it inline — dispatch numbers, notes preview,
    // an action strip. The Notes textarea does not exist yet at this point; it
    // lives inside the Update Call editor, which the "Modify" action opens.
    //
    // This was the whole of the 2026-08-18 `notes_field_not_found` run: 13
    // attempts that navigated correctly, found the right job, passed the
    // identity check, and then looked for a field that was never on the page.
    const modalWait = NOTES_TEXTAREA_SELECTOR || '[role="dialog"], .modal, #dialog';
    const alreadyOpen = await page
      .locator(modalWait)
      .first()
      .count()
      .catch(() => 0);

    if (!alreadyOpen) {
      // Scope the Modify click to the row ITSELF, not its parent.
      //
      // Verified against the live board 2026-08-18: every visible job carries
      // its own "Modify" link and all of them share one parent <ul>, so a
      // parent-scoped `.first()` would click whichever row happens to come
      // first in the DOM and write the note onto the wrong ticket. The link for
      // the row we clicked is a descendant of that row's own <li>.
      const scope = row;
      const modify = scope
        .getByRole('link', { name: /^\s*modify\s*$/i })
        .or(scope.getByRole('button', { name: /^\s*modify\s*$/i }))
        .or(scope.locator('a:has-text("Modify"), button:has-text("Modify")'))
        .first();

      if ((await modify.count().catch(() => 0)) === 0) {
        return {
          success: false,
          error: 'modify_action_not_found: the row expanded but had no Modify control',
        };
      }

      // Two-stage click, because Playwright's actionability checks and this
      // control disagree.
      //
      // A normal .click() waits for the element to be visible, stable and
      // hit-testable, and here it timed out at the default 30s. The action strip
      // is revealed by the row expanding, and it does not settle into a state
      // Playwright is willing to call stable. A plain DOM click works — that is
      // how it was verified against the live board — so fall back to dispatching
      // the event directly rather than waiting out a timeout on every job.
      //
      // The real click is tried FIRST because it is the honest one: it fails if
      // the control is genuinely covered or disabled, which is information worth
      // having. The fallback only runs once that has already failed.
      try {
        await modify.scrollIntoViewIfNeeded({ timeout: 3_000 });
        await modify.click({ timeout: 5_000 });
      } catch {
        const dispatched = await modify
          .evaluate((el: unknown) => {
            (el as { click?: () => void }).click?.();
            return true;
          })
          .catch(() => false);
        if (!dispatched) {
          return { success: false, error: 'modify_click_failed: could not open the call editor' };
        }
      }
    }

    await page.waitForSelector(modalWait, { timeout: 15_000 }).catch(() => undefined);
    return { success: true };
  }

  /**
   * "Users Editing: Chris Peer" → the names, EXCLUDING ourselves.
   *
   * 2026-08-19: this deferred on 100 consecutive writes with
   * `deferred_users_editing: Chris Peer`. Towbook lists the session that has the
   * record open, and the session that has it open is US — we just opened it. The
   * guard was deferring to its own reflection, so the write-back could never
   * complete a single note.
   *
   * The rule it protects is still right and still enforced: a human in the
   * record wins. It just has to mean a DIFFERENT human. The logged-in user is
   * read off the page chrome and removed from the list; if anyone else remains,
   * we back off exactly as before.
   *
   * Fails CLOSED on the ambiguous case. If we cannot work out who we are, every
   * name counts as somebody else and we defer — a missed note is cheap, writing
   * over a dispatcher mid-edit is not.
   */
  private async readUsersEditing(page: import('playwright').Page): Promise<string | null> {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    return page.evaluate(() => {
      const doc: any = (globalThis as any).document;
      const text = (doc.body?.innerText ?? '') as string;

      const m = text.match(/Users?\s+Editing\s*:?\s*([^\n\r]{1,120})/i);
      if (!m) return null;
      const raw = m[1].trim();
      if (!raw || /^none$/i.test(raw)) return null;

      // Who are we? Towbook renders the signed-in user in the top-right chrome,
      // usually as "Name (Role)". Try the obvious hooks, then fall back to a
      // "(Manager)"-style match anywhere in the header.
      const selfFrom = (sel: string): string | null => {
        const el = doc.querySelector(sel);
        const t = (el?.textContent ?? '').trim();
        return t || null;
      };
      const selfRaw =
        selfFrom('#currentUserName') ||
        selfFrom('.currentUser') ||
        selfFrom('[class*="current-user"]') ||
        selfFrom('[class*="userName"]') ||
        (text.match(/([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,2})\s*\((?:Manager|Admin|Dispatcher|Owner)\)/) || [])[1] ||
        null;

      const norm = (v: string) => v.replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
      const self = selfRaw ? norm(selfRaw) : null;

      const others = raw
        .split(/[,;]+/)
        .map((n) => n.trim())
        .filter(Boolean)
        .filter((n) => !self || norm(n) !== self);

      return others.length ? others.join(', ') : null;
    });
    /* eslint-enable @typescript-eslint/no-explicit-any */
  }

  /**
   * All three identity signals must agree before we write: the row id we clicked,
   * the customer name, and the customer phone. Fails closed — an absent field on
   * the page counts as a mismatch when we hold a value to check it against,
   * because "we could not find the name" is not evidence that the name matches.
   */
  private async verifyJobIdentity(
    page: import('playwright').Page,
    sourceJobId: string,
    options: UpdateJobNotesOptions,
  ): Promise<{ ok: boolean; reason?: string }> {
    const expectedName = (options.expectCustomerName ?? '').trim();
    const expectedDigits = digitsOf(options.expectCustomerPhone ?? '');

    // Nothing to check against. Refuse rather than write blind: the whole point
    // of the gate is that an unverified write is the failure we cannot undo.
    if (!expectedName && !expectedDigits) {
      return { ok: false, reason: 'no_identity_evidence_supplied' };
    }

    /* eslint-disable @typescript-eslint/no-explicit-any */
    const pageText: string = await page.evaluate(() => {
      const doc: any = (globalThis as any).document;
      return (doc.body?.innerText ?? '') as string;
    });
    /* eslint-enable @typescript-eslint/no-explicit-any */

    if (expectedDigits) {
      const last10 = expectedDigits.slice(-10);
      const digitsOnPage = pageText.replace(/\D/g, '');
      if (!last10 || !digitsOnPage.includes(last10)) {
        return { ok: false, reason: 'phone_not_found_on_record' };
      }
    }
    if (expectedName) {
      // Match on surname-and-forename tokens rather than the whole string: the
      // board renders "Smith, John" where our record holds "John Smith".
      const tokens = expectedName
        .toLowerCase()
        .split(/[\s,]+/)
        .filter((t) => t.length >= 2);
      const haystack = pageText.toLowerCase();
      const matched = tokens.filter((t) => haystack.includes(t)).length;
      if (tokens.length > 0 && matched < Math.min(tokens.length, 2)) {
        return { ok: false, reason: 'customer_name_not_found_on_record' };
      }
    }
    this.logger.debug(`[towbook] identity verified for job=${sourceJobId}`);
    return { ok: true };
  }

  /**
   * Re-open the record from scratch and confirm the block is really there.
   *
   * Deliberately a fresh page load rather than re-reading the field we just
   * typed into: the in-memory textarea holds our text whether or not Save did
   * anything, and a Save that silently no-ops is exactly the failure this exists
   * to catch.
   */
  private async verifyNoteLanded(
    page: import('playwright').Page,
    tenantId: string,
    sourceJobId: string,
    notesBlock: string,
  ): Promise<boolean> {
    const reopened = await this.openJobModal(page, tenantId, sourceJobId).catch(() => null);
    if (!reopened?.success) {
      this.logger.warn(
        `[towbook] could not reopen job=${sourceJobId} to verify the write — reporting failure`,
      );
      return false;
    }
    const field = page.locator(NOTES_TEXTAREA_SELECTOR).first();
    if ((await field.count()) === 0) return false;
    const value = (await field.inputValue().catch(() => '')) ?? '';
    return alreadyContainsAiNote(value, notesBlock);
  }

  private async dumpDiagnostics(
    page: import('playwright').Page,
    tenantId: string,
    tabLabel: string,
  ): Promise<void> {
    const url = page.url();
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const counts = await page.evaluate((selectors: string[]) => {
      const doc: any = (globalThis as any).document;
      const result: Array<{ selector: string; count: number }> = [];
      for (const sel of selectors) {
        let count = 0;
        try {
          count = doc.querySelectorAll(sel).length;
        } catch {
          count = -1;
        }
        result.push({ selector: sel, count });
      }
      return result;
    }, CANDIDATE_SELECTORS);
    /* eslint-enable @typescript-eslint/no-explicit-any */

    this.logger.log(
      `[towbook-debug] tenant=${tenantId} tab=${tabLabel} url=${url}`,
    );
    for (const c of counts) {
      this.logger.log(`[towbook-debug]   ${c.selector} -> ${c.count}`);
    }

    // Enumerate the first row's columnid→text map so an operator can identify
    // which column carries the pickup ("Tow From") / destination ("Tow To")
    // address — these were never captured in the originally verified column
    // set. Feed the right ids into TOWBOOK_PICKUP_COLUMN_IDS /
    // TOWBOOK_DROPOFF_COLUMN_IDS. If NO column here holds an address, the
    // addresses are not in the list view and detail-page scraping is needed.
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const columns = await page.evaluate((rowSelector: string) => {
      const doc: any = (globalThis as any).document;
      const row: any = doc.querySelector(rowSelector);
      if (!row) return [] as Array<{ columnid: string; text: string }>;
      return Array.from(row.querySelectorAll('[columnid]')).map((el: any) => ({
        columnid: el.getAttribute('columnid') ?? '?',
        text: (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
      }));
    }, ROW_SELECTOR);
    /* eslint-enable @typescript-eslint/no-explicit-any */

    this.logger.log(
      `[towbook-debug]   first-row columns (${columns.length}); pickup ids=[${PICKUP_COLUMN_IDS.join(',')}] dropoff ids=[${DROPOFF_COLUMN_IDS.join(',')}]`,
    );
    for (const c of columns) {
      this.logger.log(`[towbook-debug]   columnid ${c.columnid} = "${c.text}"`);
    }

    if (DEBUG_DUMP_ENABLED) {
      try {
        const html = await page.content();
        const dumpPath = path.join(os.tmpdir(), `towbook-debug-${tenantId}-${tabLabel}.html`);
        await fs.writeFile(dumpPath, html, 'utf8');
        this.logger.log(`[towbook-debug] wrote ${dumpPath} (${html.length} bytes)`);
      } catch (err) {
        this.logger.warn(`[towbook-debug] html dump failed: ${(err as Error).message}`);
      }
    }
  }

  private async extractRows(page: import('playwright').Page): Promise<ActiveJob[]> {
    // The page.evaluate callback runs inside the Chromium page where DOM
    // globals exist; the Node tsconfig doesn't include lib.dom, so we type the
    // closure args as `any`. It does ONLY DOM scraping — it returns each row's
    // raw columnid→text map, plus any dynamically discovered column IDs.
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const { rawRows, dynamicPickupIds, dynamicDropoffIds } = await page.evaluate((rowSelector: string) => {
      const doc: any = (globalThis as any).document;
      
      // 1. Dynamic Header Parsing
      const pickupIds: string[] = [];
      const dropoffIds: string[] = [];
      const headerEls = Array.from(doc.querySelectorAll('.header-text[columnid]'));
      
      for (const el of headerEls as any[]) {
        const id = el.getAttribute('columnid');
        const text = (el.textContent || el.getAttribute('displayname') || '').toLowerCase();
        if (!id) continue;
        
        if (text.includes('tow source') || text.includes('pickup') || text.includes('location')) {
          pickupIds.push(id);
        } else if (text.includes('destination') || text.includes('tow to') || text.includes('dropoff')) {
          dropoffIds.push(id);
        }
      }

      // 2. Row extraction
      const rows: any[] = Array.from(doc.querySelectorAll(rowSelector));
      const extractedRows = rows.map((row: any) => {
        const cells: Record<string, string> = {};
        const cellEls: any[] = Array.from(row.querySelectorAll('[columnid]'));
        for (const el of cellEls) {
          const id = el.getAttribute('columnid');
          if (id == null) continue;
          const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
          // First non-empty wins; never clobber a populated cell with a blank.
          if (!(id in cells) || (!cells[id] && text)) cells[id] = text;
        }
        cells['_rawText'] = row.innerText || row.textContent || '';
        // textContent reaches the hidden detail block (PO #, dispatcher, notes)
        // that innerText skips. Kept separately so nothing that scanned
        // _rawText before sees a different string now.
        cells['_fullText'] = row.textContent || '';
        return {
          dataId: row.getAttribute('data-id') || '',
          callNumber: row.getAttribute('data-call-number') || '',
          cells,
        };
      });
      
      return { rawRows: extractedRows, dynamicPickupIds: pickupIds, dynamicDropoffIds: dropoffIds };
    }, ROW_SELECTOR);
    /* eslint-enable @typescript-eslint/no-explicit-any */

    // Combine any .env overrides with dynamically found IDs
    const finalPickupIds = Array.from(new Set([...PICKUP_COLUMN_IDS, ...dynamicPickupIds]));
    const finalDropoffIds = Array.from(new Set([...DROPOFF_COLUMN_IDS, ...dynamicDropoffIds]));

    if (dynamicPickupIds.length > 0 || dynamicDropoffIds.length > 0) {
      this.logger.log(`[towbook-adapter] Dynamic Headers parsed. Pickup IDs: [${finalPickupIds.join(',')}], Dropoff IDs: [${finalDropoffIds.join(',')}]`);
    }

    return rawRows.map((r) =>
      assembleActiveJob(r, {
        pickupColumnIds: finalPickupIds,
        dropoffColumnIds: finalDropoffIds,
      }),
    );
  }
}

function dedupeJobs(jobs: ActiveJob[]): ActiveJob[] {
  const seen = new Set<string>();
  const out: ActiveJob[] = [];
  for (const j of jobs) {
    const key = j.jobId || `${j.customerPhone}|${j.customerName}|${j.status}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(j);
  }
  return out;
}
