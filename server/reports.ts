// Hospital report: bills the hospital confirmed and payments it received, by day or by month, for a date
// range in Kinshasa time, with an optional patient filter. Read-only; served from the read copy when set.
import { readAll } from './db.js';
import { bad } from './http.js';
import type { Currency } from './types.js';
import { xlsx, type Cell } from './xlsx.js';

export const REPORT_TZ = 'Africa/Kinshasa';
export type ReportGroup = 'day' | 'month';

export interface ReportBill {
  id: string; ref: string; patient: string; billNumber: string; currency: Currency; total: number;
  status: string; confirmedAt: string | null; paidAt: string | null; paymentRef: string;
  /** Admin only. */
  clinic?: string; payer?: string; payerPhone?: string;
}
type Sums = Partial<Record<Currency, number>>;
export interface ReportLine { count: number; amount: Sums }
export interface ReportPeriod { period: string; confirmed: ReportLine; paid: ReportLine; unpaid: ReportLine }
export interface ClinicReport {
  from: string; to: string; group: ReportGroup; patient: string;
  /**
   * confirmed / paid: what happened in the period. Of the bills confirmed in the period: settled (paid to the
   * hospital, whenever) and unpaid (not paid to the hospital yet), with unpaid split by the bill's status.
   */
  totals: { confirmed: ReportLine; paid: ReportLine; settled: ReportLine; unpaid: ReportLine };
  unpaidByStatus: Record<string, ReportLine>;
  /** Bill list filter: '' all, 'paid', 'unpaid'. The totals don't depend on it. */
  paidFilter: '' | 'paid' | 'unpaid';
  periods: ReportPeriod[]; bills: ReportBill[]; truncated: boolean;
  /** Patients with a confirmed bill or a payment in the period, for the patient list (whatever patient is picked). */
  patients: string[];
  /** Admin only. */
  payer?: string; clinic?: string;
  payers?: { id: string; name: string; phone: string }[];
  clinics?: { id: string; name: string }[];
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

export interface ReportScope {
  /** Hospital: always set for hospital staff; empty for an admin looking at every hospital. */
  clinicId: string;
  /** Admin views: also filter by payer, and show hospital and payer on each bill plus the lists to pick them. */
  admin?: boolean;
}

export async function clinicReport(clinicId: string, opts: ReportOpts): Promise<ClinicReport> {
  return billsReport({ clinicId }, opts);
}
type ReportOpts = { from?: unknown; to?: unknown; group?: unknown; patient?: unknown; payer?: unknown; paid?: unknown };

export async function billsReport(scope: ReportScope, opts: ReportOpts): Promise<ClinicReport> {
  const { from, to } = parseRange(opts.from, opts.to);
  const group: ReportGroup = opts.group === 'month' ? 'month' : 'day';
  const patient = String(opts.patient ?? '').trim().slice(0, 80);
  const payer = scope.admin ? String(opts.payer ?? '').trim().slice(0, 80) : '';
  const clinic = scope.clinicId || '';
  if (!clinic && !scope.admin) throw bad('invalid_clinic');
  const inRangeSql = (col: string) => `(${col} >= ($2::date)::timestamp AT TIME ZONE '${REPORT_TZ}' AND ${col} < (($3::date) + 1)::timestamp AT TIME ZONE '${REPORT_TZ}')`;

  // Latest confirmation and latest payment to the hospital of each bill; kept when either falls in the range.
  const rows = await readAll<{
    id: string; ref: string; patient_name: string; bill_number: string | null; currency: Currency; total: string | number;
    status: string; confirmed_at: string | null; paid_at: string | null; payment_ref: string | null;
    clinic_id: string; clinic_name: string | null; payer_id: string | null; payer_name: string | null; payer_phone: string | null;
  }>(`WITH ev AS (
       SELECT e.bill_id,
              MAX(e.at) FILTER (WHERE e.type = 'clinic_confirmed') AS confirmed_at,
              MAX(e.at) FILTER (WHERE e.type = 'paid_to_clinic') AS paid_at,
              (ARRAY_AGG(e.note ORDER BY e.id DESC) FILTER (WHERE e.type = 'paid_to_clinic'))[1] AS payment_ref
         FROM bill_events e JOIN bills b ON b.id = e.bill_id
        WHERE ($1 = '' OR b.clinic_id = $1) AND e.type IN ('clinic_confirmed', 'paid_to_clinic')
        GROUP BY e.bill_id)
     SELECT b.id, b.ref, b.patient_name, b.bill_number, b.currency, b.total, b.status, ev.confirmed_at, ev.paid_at, ev.payment_ref,
            b.clinic_id, c.name AS clinic_name, b.payer_id, p.name AS payer_name, p.phone AS payer_phone
       FROM ev JOIN bills b ON b.id = ev.bill_id
       LEFT JOIN clinics c ON c.id = b.clinic_id
       LEFT JOIN users p ON p.id = b.payer_id
      WHERE (${inRangeSql('ev.confirmed_at')} OR ${inRangeSql('ev.paid_at')})
        AND ($4 = '' OR lower(btrim(b.patient_name)) = lower($4))
        AND ($5 = '' OR b.payer_id = $5)
      ORDER BY COALESCE(ev.paid_at, ev.confirmed_at) DESC
      LIMIT ${MAX_BILLS + 1}`, clinic, from, to, patient, payer);

  const bills: ReportBill[] = rows.slice(0, MAX_BILLS).map((r) => ({
    id: r.id, ref: r.ref, patient: r.patient_name, billNumber: r.bill_number || '', currency: r.currency, total: Number(r.total),
    status: r.status, confirmedAt: utcIso(r.confirmed_at),
    paidAt: utcIso(r.paid_at), paymentRef: r.payment_ref || '',
    ...(scope.admin ? { clinic: r.clinic_name || '', payer: r.payer_name || '', payerPhone: r.payer_phone || '' } : {}),
  }));

  const key = (iso: string): string => { const d = localDay(new Date(iso)); return group === 'month' ? d.slice(0, 7) : d; };
  const inRange = (iso: string | null): iso is string => !!iso && localDay(new Date(iso)) >= from && localDay(new Date(iso)) <= to;
  const byPeriod = new Map<string, ReportPeriod>();
  const period = (k: string) => byPeriod.get(k) || (byPeriod.set(k, { period: k, confirmed: empty(), paid: empty(), unpaid: empty() }), byPeriod.get(k)!);
  const totals = { confirmed: empty(), paid: empty(), settled: empty(), unpaid: empty() };
  const unpaidByStatus: Record<string, ReportLine> = {};
  for (const b of bills) {
    if (inRange(b.confirmedAt)) {
      const p = period(key(b.confirmedAt));
      add(p.confirmed, b); add(totals.confirmed, b);
      if (b.paidAt) add(totals.settled, b);
      else { add(p.unpaid, b); add(totals.unpaid, b); add(unpaidByStatus[b.status] ||= empty(), b); }
    }
    if (inRange(b.paidAt)) { add(period(key(b.paidAt)).paid, b); add(totals.paid, b); }
  }
  // The bill list can be narrowed to paid ones (paid to the hospital in the period) or unpaid ones (confirmed in it).
  const paidFilter = opts.paid === 'paid' || opts.paid === 'unpaid' ? opts.paid : '';
  const listed = paidFilter === 'paid' ? bills.filter((b) => inRange(b.paidAt))
    : paidFilter === 'unpaid' ? bills.filter((b) => !b.paidAt && inRange(b.confirmedAt)) : bills;
  const periods = [...byPeriod.values()].sort((a, b) => (a.period < b.period ? 1 : -1));

  // The lists to pick from: everything active in the period, under the other filters (not under its own).
  const active = `FROM bill_events e JOIN bills b ON b.id = e.bill_id
     WHERE e.type IN ('clinic_confirmed', 'paid_to_clinic') AND ${inRangeSql('e.at')}`;
  const names = await readAll<{ name: string }>(`
    SELECT DISTINCT ON (lower(btrim(b.patient_name))) btrim(b.patient_name) AS name ${active}
       AND ($1 = '' OR b.clinic_id = $1) AND ($4 = '' OR b.payer_id = $4)
     GROUP BY lower(btrim(b.patient_name)), btrim(b.patient_name)
     ORDER BY lower(btrim(b.patient_name)), COUNT(*) DESC
     LIMIT 1000`, clinic, from, to, payer);
  const byName = (a: string, b: string) => a.localeCompare(b, 'fr', { sensitivity: 'base' });
  const patients = names.map((n) => n.name).sort(byName);
  const out: ClinicReport = { from, to, group, patient, totals, unpaidByStatus, paidFilter, periods, bills: listed, truncated: rows.length > MAX_BILLS, patients };
  if (scope.admin) {
    const [payers, clinics] = await Promise.all([
      readAll<{ id: string; name: string; phone: string }>(`
        SELECT DISTINCT p.id, p.name, p.phone ${active.replace('JOIN bills b ON b.id = e.bill_id', 'JOIN bills b ON b.id = e.bill_id JOIN users p ON p.id = b.payer_id')}
           AND ($1 = '' OR b.clinic_id = $1) AND ($4 = '' OR lower(btrim(b.patient_name)) = lower($4))
         LIMIT 1000`, clinic, from, to, patient),
      readAll<{ id: string; name: string }>('SELECT id, name FROM clinics ORDER BY name'),
    ]);
    out.payer = payer;
    out.clinic = clinic;
    out.payers = payers.sort((a, b) => byName(a.name || a.phone, b.name || b.phone));
    out.clinics = clinics;
  }
  return out;
}

const STATUS_LABEL: Record<'fr' | 'en', Record<string, string>> = {
  fr: { review: 'Vérification supplémentaire', awaiting_clinic: "En attente de l'hôpital", awaiting_payer: 'En attente du payeur', paying: 'Paiement en cours',
    paying_out: "Versement à l'hôpital en cours", paid: "Payée à l'hôpital", payment_failed: 'Paiement échoué', payout_failed: "Versement à l'hôpital échoué",
    rejected: 'Rejetée', declined: 'Refusée par le payeur' },
  en: { review: 'Extra check', awaiting_clinic: 'Waiting for the hospital', awaiting_payer: 'Waiting for the payer', paying: 'Payment in progress',
    paying_out: 'Paying the hospital', paid: 'Paid to the hospital', payment_failed: 'Payment failed', payout_failed: 'Hospital payout failed',
    rejected: 'Rejected', declined: 'Declined by the payer' },
};

/** The report as an Excel workbook: the bills, then the totals by day or month. Times are Kinshasa times. */
export function reportXlsx(r: ClinicReport, lang: 'fr' | 'en' = 'fr'): Buffer {
  const fr = lang === 'fr';
  const admin = !!r.clinics;
  // Kinshasa wall-clock time, written as a date Excel shows as is.
  const when = (iso: string | null): Cell => {
    if (!iso) return '';
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(iso)).reduce<Record<string, string>>((o, x) => ((o[x.type] = x.value), o), {});
    return { date: new Date(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`) };
  };
  const status = (s: string): string => STATUS_LABEL[lang][s] || s;

  const head = fr
    ? ['Référence', 'Patient', ...(admin ? ['Hôpital', 'Payeur', 'Tél. payeur'] : []), 'N° facture', 'Montant', 'Devise', 'Confirmée le', "Payée à l'hôpital le", 'Payée', 'Réf. paiement', 'Statut']
    : ['Reference', 'Patient', ...(admin ? ['Hospital', 'Payer', 'Payer phone'] : []), 'Bill number', 'Amount', 'Currency', 'Confirmed on', 'Paid to hospital on', 'Paid', 'Payment reference', 'Status'];
  const bills: Cell[][] = [head, ...r.bills.map((b): Cell[] => [b.ref, b.patient, ...(admin ? [b.clinic, b.payer, b.payerPhone] : []),
    b.billNumber, { money: b.total }, b.currency, when(b.confirmedAt), when(b.paidAt), b.paidAt ? (fr ? 'Oui' : 'Yes') : (fr ? 'Non' : 'No'), b.paymentRef, status(b.status)])];
  const billRows = bills.length;
  // One total line per currency used.
  for (const cur of ['USD', 'CDF'] as const) {
    const list = r.bills.filter((b) => b.currency === cur);
    if (!list.length) continue;
    const row: Cell[] = new Array(head.length).fill('');
    row[0] = `Total ${cur}`; row[1] = `${list.length} ${fr ? 'factures' : 'bills'}`;
    row[head.indexOf(fr ? 'Montant' : 'Amount')] = { money: list.reduce((n, b) => n + b.total, 0) };
    row[head.indexOf(fr ? 'Devise' : 'Currency')] = cur;
    bills.push(row);
  }

  // Totals by period, one column pair per currency that appears.
  const curs = (['USD', 'CDF'] as const).filter((c) => r.periods.some((p) => p.confirmed.amount[c] || p.paid.amount[c] || p.unpaid.amount[c]));
  if (!curs.length) curs.push('USD');
  const L = fr ? { conf: 'Confirmées', paid: admin ? 'Versées aux hôpitaux' : 'Paiements reçus', unpaid: 'Non payées', n: 'nb', period: r.group === 'month' ? 'Mois' : 'Jour' }
    : { conf: 'Confirmed', paid: admin ? 'Paid to hospitals' : 'Payments received', unpaid: 'Unpaid', n: 'count', period: r.group === 'month' ? 'Month' : 'Day' };
  const block = (name: string) => [`${name} (${L.n})`, ...curs.map((c) => `${name} ${c}`)];
  const vals = (l: ReportLine): Cell[] => [l.count, ...curs.map((c) => ({ money: l.amount[c] || 0 }))];
  const per: Cell[][] = [[L.period, ...block(L.conf), ...block(L.paid), ...block(L.unpaid)],
    ...[...r.periods].reverse().map((p): Cell[] => [p.period, ...vals(p.confirmed), ...vals(p.paid), ...vals(p.unpaid)]),
    ['Total', ...vals(r.totals.confirmed), ...vals(r.totals.paid), ...vals(r.totals.unpaid)]];

  const filters: string[] = [`${fr ? 'Période' : 'Period'} : ${r.from} → ${r.to}`];
  if (r.patient) filters.push(`${fr ? 'Patient' : 'Patient'} : ${r.patient}`);
  if (admin && r.clinic) filters.push(`${fr ? 'Hôpital' : 'Hospital'} : ${r.clinics?.find((c) => c.id === r.clinic)?.name || ''}`);
  if (admin && r.payer) filters.push(`${fr ? 'Payeur' : 'Payer'} : ${r.payers?.find((p) => p.id === r.payer)?.name || ''}`);
  if (r.paidFilter) filters.push(fr ? (r.paidFilter === 'paid' ? 'Factures payées' : 'Factures non payées') : (r.paidFilter === 'paid' ? 'Paid bills' : 'Unpaid bills'));
  per.push([], [filters.join(' · ')]);

  return xlsx([
    { name: fr ? 'Factures' : 'Bills', rows: bills, filterRows: billRows, widths: [14, 24, ...(admin ? [26, 20, 16] : []), 16, 12, 8, 17, 19, 8, 20, 26] },
    { name: r.group === 'month' ? (fr ? 'Par mois' : 'By month') : (fr ? 'Par jour' : 'By day'), rows: per, filterRows: 0, widths: [14, ...new Array(3 * (1 + curs.length)).fill(23)] },
  ]);
}
