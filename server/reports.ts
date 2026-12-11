// Hospital report: bills the hospital confirmed and payments it received, by day or by month, for a date
// range in Kinshasa time, with an optional patient filter. Read-only; served from the read copy when set.
import { readAll } from './db.js';
import { bad } from './http.js';
import type { Currency } from './types.js';

export const REPORT_TZ = 'Africa/Kinshasa';
export type ReportGroup = 'day' | 'month';

export interface ReportBill {
  id: string; ref: string; patient: string; billNumber: string; currency: Currency; total: number;
  status: string; confirmedAt: string | null; paidAt: string | null; paymentRef: string;
}
type Sums = Partial<Record<Currency, number>>;
export interface ReportLine { count: number; amount: Sums }
export interface ReportPeriod { period: string; confirmed: ReportLine; paid: ReportLine }
export interface ClinicReport {
  from: string; to: string; group: ReportGroup; patient: string;
  totals: { confirmed: ReportLine; paid: ReportLine };
  periods: ReportPeriod[]; bills: ReportBill[]; truncated: boolean;
  /** Patients with a confirmed bill or a payment in the period, for the patient list (whatever patient is picked). */
  patients: string[];
}

const MAX_BILLS = 2000;
const MAX_DAYS = 366;
const isoDay = /^\d{4}-\d{2}-\d{2}$/;
const localDay = (d: Date): string => new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

/** This month so far, in Kinshasa time, when no range is given. */
export function defaultRange(now = new Date()): { from: string; to: string } {
  const today = localDay(now);
  return { from: today.slice(0, 8) + '01', to: today };
}

export function parseRange(fromIn: unknown, toIn: unknown): { from: string; to: string } {
  const def = defaultRange();
  const from = fromIn ? String(fromIn) : def.from;
  const to = toIn ? String(toIn) : def.to;
  if (!isoDay.test(from) || !isoDay.test(to) || isNaN(Date.parse(from)) || isNaN(Date.parse(to))) throw bad('invalid_dates');
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
  if (days < 0) throw bad('invalid_dates');
  if (days >= MAX_DAYS) throw bad('range_too_long');
  return { from, to };
}

// The database layer returns timestamps as 'YYYY-MM-DD HH:MM:SS' in UTC (see db.ts).
const utcIso = (v: string | Date | null): string | null => {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString();
  const d = new Date(v.replace(' ', 'T') + (/[zZ]|[+-]\d{2}:?\d{2}$/.test(v) ? '' : 'Z'));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const empty = (): ReportLine => ({ count: 0, amount: {} });
const add = (l: ReportLine, b: ReportBill): void => {
  l.count++;
  l.amount[b.currency] = Math.round(((l.amount[b.currency] || 0) + Number(b.total)) * 100) / 100;
};

export async function clinicReport(clinicId: string, opts: { from?: unknown; to?: unknown; group?: unknown; patient?: unknown }): Promise<ClinicReport> {
  const { from, to } = parseRange(opts.from, opts.to);
  const group: ReportGroup = opts.group === 'month' ? 'month' : 'day';
  const patient = String(opts.patient ?? '').trim().slice(0, 80);

  // Latest confirmation and latest payment to the hospital of each bill; kept when either falls in the range.
  const rows = await readAll<{
    id: string; ref: string; patient_name: string; bill_number: string | null; currency: Currency; total: string | number;
    status: string; confirmed_at: string | null; paid_at: string | null; payment_ref: string | null;
  }>(`WITH ev AS (
       SELECT e.bill_id,
              MAX(e.at) FILTER (WHERE e.type = 'clinic_confirmed') AS confirmed_at,
              MAX(e.at) FILTER (WHERE e.type = 'paid_to_clinic') AS paid_at,
              (ARRAY_AGG(e.note ORDER BY e.id DESC) FILTER (WHERE e.type = 'paid_to_clinic'))[1] AS payment_ref
         FROM bill_events e JOIN bills b ON b.id = e.bill_id
        WHERE b.clinic_id = $1 AND e.type IN ('clinic_confirmed', 'paid_to_clinic')
        GROUP BY e.bill_id)
     SELECT b.id, b.ref, b.patient_name, b.bill_number, b.currency, b.total, b.status, ev.confirmed_at, ev.paid_at, ev.payment_ref
       FROM ev JOIN bills b ON b.id = ev.bill_id
      WHERE ((ev.confirmed_at >= ($2::date)::timestamp AT TIME ZONE '${REPORT_TZ}' AND ev.confirmed_at < (($3::date) + 1)::timestamp AT TIME ZONE '${REPORT_TZ}')
          OR (ev.paid_at >= ($2::date)::timestamp AT TIME ZONE '${REPORT_TZ}' AND ev.paid_at < (($3::date) + 1)::timestamp AT TIME ZONE '${REPORT_TZ}'))
        AND ($4 = '' OR lower(btrim(b.patient_name)) = lower($4))
      ORDER BY COALESCE(ev.paid_at, ev.confirmed_at) DESC
      LIMIT ${MAX_BILLS + 1}`, clinicId, from, to, patient);

  const bills: ReportBill[] = rows.slice(0, MAX_BILLS).map((r) => ({
    id: r.id, ref: r.ref, patient: r.patient_name, billNumber: r.bill_number || '', currency: r.currency, total: Number(r.total),
    status: r.status, confirmedAt: utcIso(r.confirmed_at),
    paidAt: utcIso(r.paid_at), paymentRef: r.payment_ref || '',
  }));

  const key = (iso: string): string => { const d = localDay(new Date(iso)); return group === 'month' ? d.slice(0, 7) : d; };
  const inRange = (iso: string | null): iso is string => !!iso && localDay(new Date(iso)) >= from && localDay(new Date(iso)) <= to;
  const byPeriod = new Map<string, ReportPeriod>();
  const period = (k: string) => byPeriod.get(k) || (byPeriod.set(k, { period: k, confirmed: empty(), paid: empty() }), byPeriod.get(k)!);
  const totals = { confirmed: empty(), paid: empty() };
  for (const b of bills) {
    if (inRange(b.confirmedAt)) { add(period(key(b.confirmedAt)).confirmed, b); add(totals.confirmed, b); }
    if (inRange(b.paidAt)) { add(period(key(b.paidAt)).paid, b); add(totals.paid, b); }
  }
  const periods = [...byPeriod.values()].sort((a, b) => (a.period < b.period ? 1 : -1));
  // The patient list: one entry per name (case and spaces ignored), the most common spelling kept.
  const names = await readAll<{ name: string }>(`
    SELECT DISTINCT ON (lower(btrim(b.patient_name))) btrim(b.patient_name) AS name
      FROM bill_events e JOIN bills b ON b.id = e.bill_id
     WHERE b.clinic_id = $1 AND e.type IN ('clinic_confirmed', 'paid_to_clinic')
       AND e.at >= ($2::date)::timestamp AT TIME ZONE '${REPORT_TZ}' AND e.at < (($3::date) + 1)::timestamp AT TIME ZONE '${REPORT_TZ}'
     GROUP BY lower(btrim(b.patient_name)), btrim(b.patient_name)
     ORDER BY lower(btrim(b.patient_name)), COUNT(*) DESC
     LIMIT 1000`, clinicId, from, to);
  const patients = names.map((n) => n.name).sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' }));
  return { from, to, group, patient, totals, periods, bills, truncated: rows.length > MAX_BILLS, patients };
}

/** The bills of a report as a CSV file that opens in Excel (semicolons, UTF-8 with BOM, Kinshasa times). */
export function reportCsv(r: ClinicReport, lang: 'fr' | 'en' = 'fr'): string {
  const head = lang === 'en'
    ? ['Reference', 'Patient', 'Bill number', 'Amount', 'Currency', 'Confirmed on', 'Paid to hospital on', 'Payment reference', 'Status']
    : ['Référence', 'Patient', 'N° facture', 'Montant', 'Devise', 'Confirmée le', "Payée à l'hôpital le", 'Réf. paiement', 'Statut'];
  const when = (iso: string | null): string => iso
    ? new Intl.DateTimeFormat('sv-SE', { timeZone: REPORT_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(iso))
    : '';
  // Quote every cell; a leading = + - @ is neutralised so a cell can never run as a spreadsheet formula.
  const cell = (v: unknown): string => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const amount = (n: number): string => (lang === 'en' ? n.toFixed(2) : n.toFixed(2).replace('.', ','));
  const lines = [head, ...r.bills.map((b) => [b.ref, b.patient, b.billNumber, amount(b.total), b.currency, when(b.confirmedAt), when(b.paidAt), b.paymentRef, b.status])];
  return '﻿' + lines.map((l) => l.map(cell).join(';')).join('\r\n') + '\r\n';
}
