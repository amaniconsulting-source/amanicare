// Bill lifecycle: draft (photo + AI read) → screened bill → clinic confirmation → payer payment.
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { config } from './config.js';
import { one, all, run, tx, getSetting, audit } from './db.js';
import { screenBill, wasEdited, mustReview, bestClinicMatch, DEFAULT_SETTINGS, feeFor, round2, type ScreeningSettings, type Reason, type ScreenInput, type ScreenResult } from './screening.js';
import { extractBill } from './ai.js';
import { notify, notifyLater, send } from './messaging/index.js';
import { bad, forbidden, notFound, HttpError, str, num, oneOf, type Body } from './http.js';
import type { AiBill, BillItem, BillRow, BillStatus, ClinicRow, DraftRow, Price, PriceRow, UserRow } from './types.js';

export const STATUSES: BillStatus[] = ['review', 'awaiting_clinic', 'awaiting_payer', 'payment_pending', 'paying_out',
  'paid', 'payment_failed', 'payout_failed', 'rejected', 'declined'];

export const settings = async (): Promise<ScreeningSettings> =>
  ({ ...DEFAULT_SETTINGS, ...(await getSetting<Partial<ScreeningSettings>>('screening', {})) });
export type PriceView = Omit<PriceRow, 'keywords'> & Price;
const parsePrice = (p: PriceRow): PriceView => ({
  ...p, keywords: JSON.parse(p.keywords) as string[], scope: p.clinic_id ? 'clinic' : p.category ? 'category' : 'general',
});
/** All reference prices (every scope). */
export const prices = async (): Promise<PriceView[]> =>
  (await all<PriceRow>('SELECT * FROM reference_prices ORDER BY name')).map(parsePrice);
/** The prices that apply to one facility, most specific first: its own, its type's, then general. */
export const pricesFor = async (clinic: Pick<ClinicRow, 'id' | 'category'>): Promise<PriceView[]> =>
  (await all<PriceRow>(`SELECT * FROM reference_prices
     WHERE clinic_id = $1 OR (clinic_id IS NULL AND category = $2) OR (clinic_id IS NULL AND category IS NULL)
     ORDER BY CASE WHEN clinic_id IS NOT NULL THEN 0 WHEN category IS NOT NULL THEN 1 ELSE 2 END, name`,
  clinic.id, clinic.category)).map(parsePrice);

export async function event(billId: string, actorId: string | null | undefined, type: string, note = ''): Promise<void> {
  await run('INSERT INTO bill_events(bill_id, actor_id, type, note) VALUES($1,$2,$3,$4)', billId, actorId ?? null, type, note);
}
export async function setStatus(billId: string, status: BillStatus): Promise<void> {
  await run('UPDATE bills SET status = $1, updated_at = now() WHERE id = $2', status, billId);
}
const fmtUsd = (n: number) => `$${round2(n).toFixed(2)}`;

// ---------- Drafts ----------
export async function createDraft(family: UserRow, imageBase64: string, mediaType: string) {
  if (!/^image\/(jpeg|png|webp)$/.test(mediaType)) throw bad('unsupported_image');
  const buf = Buffer.from(imageBase64, 'base64');
  if (buf.length < 1000) throw bad('image_too_small');
  // The file must really be the image it claims to be (first bytes), not a page or a script.
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isWebp = buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP';
  if (!({ 'image/jpeg': isJpeg, 'image/png': isPng, 'image/webp': isWebp } as Record<string, boolean>)[mediaType]) throw bad('unsupported_image');
  if (buf.length > 6 * 1024 * 1024) throw new HttpError(413, 'image_too_large');
  const id = randomUUID();
  // Stored in the database: hosting disks don't survive redeploys, and backups then include photos.
  await run('INSERT INTO photos(id, media_type, data) VALUES($1,$2,$3)', id, mediaType, buf);
  const path = `db:${id}`;
  const ai = await extractBill(imageBase64, mediaType);
  // Fingerprint of the exact photo, to catch the same image submitted again.
  // (The app re-compresses photos, so a new photo of the same paper won't match: other rules cover that.)
  const sha = createHash('sha256').update(buf).digest('hex');
  await run('INSERT INTO bill_drafts(id, family_id, photo_path, ai, photo_sha256) VALUES($1,$2,$3,$4,$5)',
    id, family.id, path, ai ? JSON.stringify(ai) : null, sha);
  // The hospital named on the photo, if it clearly is one of the network: the form preselects it.
  // No clear match: nothing is preselected and the family picks (never a default hospital).
  const suggested = bestClinicMatch(ai?.clinic_name, await networkClinics());
  return { draftId: id, ai, aiAvailable: Boolean(config.anthropicKey), suggestedClinicId: suggested?.id ?? null };
}

const networkClinics = () => all<{ id: string; name: string }>('SELECT id, name FROM clinics WHERE active = 1');

/**
 * Screen a bill for a hospital. Bills have no common format, so numbers and names are compared through
 * tolerant keys (see migrations/003): "N° 0457" = "FAC-0457" = "457"; "Débora BUDIAYI" = "Budiayi Debora".
 * The bill number is optional: many bills have none. `exceptBillId`: re-screening an existing bill
 * (moved to another hospital), which must not count as its own duplicate.
 */
async function screenFor(bill: ScreenInput & { billNumber: string; patientName: string }, clinic: ClinicRow, s: ScreeningSettings,
  photoSha: string | null, exceptBillId = ''): Promise<ScreenResult> {
  const others = "status NOT IN ('rejected','declined') AND id <> $9";
  const duplicates = (await one<{ n: number }>(`SELECT COUNT(*) n FROM bills WHERE clinic_id = $1 AND amc_bill_key($2) <> ''
      AND bill_number_key = amc_bill_key($2) AND ${others.replace('$9', '$3')}`, clinic.id, bill.billNumber, exceptBillId))!.n;
  const recentForPatient = (await one<{ n: number }>("SELECT COUNT(*) n FROM bills WHERE patient_key = amc_name_key($1) AND created_at >= now() - interval '30 days' AND id <> $2",
    bill.patientName, exceptBillId))!.n;
  const duplicatePhotos = photoSha
    ? (await one<{ n: number }>(`SELECT COUNT(*) n FROM bills WHERE photo_sha256 = $1 AND ${others.replace('$9', '$2')}`, photoSha, exceptBillId))!.n
    : 0;
  // Same clinic, same patient, amount within 1 % (handwritten totals vary): probably the same bill.
  const similarRecent = (await one<{ n: number }>(`SELECT COUNT(*) n FROM bills WHERE clinic_id = $1 AND patient_key = amc_name_key($2)
      AND abs(total - $3) <= greatest(0.01, $3 * 0.01) AND currency = $4 AND ${others.replace('$9', '$5')}
      AND created_at >= now() - interval '30 days'`,
  clinic.id, bill.patientName, bill.total, bill.currency, exceptBillId))!.n;
  return screenBill(bill, { clinic, network: await networkClinics(), prices: await pricesFor(clinic), settings: s, duplicates, recentForPatient, duplicatePhotos, similarRecent });
}

// ---------- Create & screen ----------
export async function createBill(family: UserRow, input: Body): Promise<BillRow> {
  const s = await settings();
  // Either a linked relative abroad pays, or the bill waits for the relative the family invited
  // (it gets its payer when they accept: see attachWaitingBills).
  let payerId: string | null = null;
  let inviteCode: string | null = null;
  if (input.payerId) {
    payerId = str(input.payerId, { min: 1, name: 'payer' });
    if (!(await one('SELECT 1 FROM links WHERE payer_id = $1 AND family_id = $2', payerId, family.id))) throw bad('payer_not_linked');
  } else {
    inviteCode = str(input.inviteCode, { min: 6, max: 6, name: 'invite' }).toUpperCase();
    if (!(await one("SELECT 1 FROM invites WHERE code = $1 AND family_id = $2 AND inviter_role = 'family' AND used_by IS NULL", inviteCode, family.id))) {
      throw bad('payer_not_linked');
    }
  }
  const clinic = await one<ClinicRow>('SELECT * FROM clinics WHERE id = $1', str(input.clinicId, { min: 1, name: 'clinic' }));
  if (!clinic || !clinic.active) throw bad('clinic_not_registered');

  // A photo of the bill is required (decided 22 Nov 2026): it is the proof in a dispute and what the
  // duplicate-photo and tampering checks work on. No paper bill yet? The hospital issues an interim one.
  if (!input.draftId) throw bad('photo_required');
  const draft = input.draftId
    ? await one<DraftRow>('SELECT * FROM bill_drafts WHERE id = $1 AND family_id = $2', String(input.draftId), family.id)
    : undefined;
  if (input.draftId && !draft) throw bad('invalid_draft');
  if (draft && (await one('SELECT 1 FROM bills WHERE photo_path = $1', draft.photo_path))) throw bad('draft_already_used');
  const ai: AiBill | null = draft?.ai ? JSON.parse(draft.ai) : null;

  const items: BillItem[] = (Array.isArray(input.items) ? input.items : []).slice(0, 40).map((i: any) => ({
    d: str(i?.d, { min: 1, max: 120, name: 'item' }),
    q: Math.round(num(i?.q, { min: 1, max: 1000, name: 'qty' })),
    p: num(i?.p, { min: 0, max: 1e8, name: 'price' }),
  }));
  if (!items.length) throw bad('items_required');
  const currency = oneOf(input.currency, ['USD', 'CDF'] as const, 'currency');
  const total = input.total ? num(input.total, { min: 0.01, max: 1e9, name: 'total' }) : items.reduce((a, i) => a + i.q * i.p, 0);
  // A bill of 0 (no total and no priced line) can't be paid: refuse it instead of sending it on.
  if (!(total > 0)) throw bad('invalid_total');
  const billDate = typeof input.billDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.billDate) ? input.billDate : '';
  const bill = {
    clinicId: clinic.id,
    billNumber: str(input.billNumber, { max: 60, name: 'bill_number' }),
    patientName: str(input.patientName, { min: 1, max: 120, name: 'patient' }),
    billDate,
    currency, items, total, ai,
    edited: wasEdited(ai, { items, total }),
  };

  const result = await screenFor(bill, clinic, s, draft?.photo_sha256 || null);

  const id = randomUUID();
  const ref = 'AMC-' + randomBytes(3).toString('hex').toUpperCase();
  const status: BillStatus = mustReview(result) ? 'review' : 'awaiting_clinic';
  await tx(async () => {
    await run(`INSERT INTO bills(id, ref, family_id, payer_id, clinic_id, patient_name, bill_number, bill_date, currency, items, total,
         total_usd, fee_usd, expected_usd, ai, edited, risk_score, risk_level, risk_reasons, status, photo_path, photo_sha256, invite_code)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
    id, ref, family.id, payerId, clinic.id, bill.patientName, bill.billNumber, bill.billDate, currency, JSON.stringify(items), total,
    result.totalUsd, feeFor(result.totalUsd, s), result.expectedUsd, ai ? JSON.stringify(ai) : null, bill.edited ? 1 : 0,
    result.score, result.level, JSON.stringify(result.reasons), status, draft?.photo_path || null, draft?.photo_sha256 || null, inviteCode);
    await event(id, family.id, 'submitted');
    await event(id, null, 'screened', `${result.level}:${result.score}`);
    await event(id, null, status === 'review' ? 'held_for_review' : 'sent_to_clinic');
  });
  if (status === 'awaiting_clinic') await notifyClinic((await getBill(id))!);
  return (await getBill(id))!;
}

export const getBill = (id: string) => one<BillRow>('SELECT * FROM bills WHERE id = $1', id);
const getClinic = (id: string) => one<ClinicRow>('SELECT * FROM clinics WHERE id = $1', id);

// ---------- Notifications ----------
export async function notifyClinic(bill: BillRow): Promise<string> {
  const clinic = await getClinic(bill.clinic_id);
  if (!clinic?.whatsapp_phone) return 'no_whatsapp';
  return notify('clinicRequest', {
    to: clinic.whatsapp_phone, kind: 'clinic_request', lang: 'fr',
    params: {
      patient: bill.patient_name, billNumber: bill.bill_number || bill.ref, amount: fmtUsd(bill.total_usd),
      note: bill.risk_level === 'med' ? '⚠️ Merci de vérifier attentivement cette facture.' : "Payé par un membre de la famille à l'étranger.",
    },
    buttons: [{ id: `confirm:${bill.id}`, title: '✅ Confirmer' }, { id: `reject:${bill.id}`, title: '❌ Rejeter' }],
  });
}
const STATUS_WORDS: Record<string, Record<string, string>> = {
  paid: { fr: "payée à l'hôpital", en: 'paid to the hospital', ln: 'efutami na lopitalo', sw: 'imelipwa kwa hospitali' },
  rejected: { fr: 'rejetée', en: 'rejected', ln: 'eboyami', sw: 'imekataliwa' },
  declined: { fr: 'refusée par le payeur', en: 'declined by the payer', ln: 'mofuti aboyi', sw: 'imekataliwa na mlipaji' },
};
export async function notifyFamily(bill: BillRow, statusKey: string): Promise<void> {
  const fam = await one<UserRow>('SELECT * FROM users WHERE id = $1', bill.family_id);
  const words = STATUS_WORDS[statusKey];
  if (fam && words) await notifyLater('familyUpdate', { to: fam.phone, kind: 'family_update', lang: fam.lang, params: { patient: bill.patient_name, status: words[fam.lang] || words.fr } });
}
async function notifyPayer(bill: BillRow): Promise<void> {
  if (!bill.payer_id) return; // still waiting for the invited relative: told when they accept
  const payer = await one<UserRow>('SELECT * FROM users WHERE id = $1', bill.payer_id);
  const clinic = await getClinic(bill.clinic_id);
  if (payer) await notifyLater('payerApprove', { to: payer.phone, kind: 'payer_approve', lang: payer.lang, params: { clinic: clinic?.name, patient: bill.patient_name, amount: fmtUsd(bill.total_usd) } });
}

// ---------- Rejection reasons ----------
// The family and payer see why a bill was stopped and what to do. Texts are in the app's translations
// (reject.<code>); WhatsApp list titles below are for hospital staff, who use French.
export const HOSPITAL_REJECT_REASONS = ['patient_unknown', 'wrong_amount', 'already_paid', 'not_our_bill', 'other'] as const;
export const REVIEW_REJECT_REASONS = ['unverifiable', 'duplicate', 'unreadable_photo', 'not_in_network', 'other'] as const;
const WHY_TITLES: Record<(typeof HOSPITAL_REJECT_REASONS)[number], [string, string]> = {
  patient_unknown: ['Patient inconnu', "Ce patient n'est pas chez nous"],
  wrong_amount: ['Montant incorrect', 'Le montant ou les lignes ne correspondent pas'],
  already_paid: ['Déjà payée', 'Cette facture est déjà réglée'],
  not_our_bill: ['Pas notre facture', "La facture ne vient pas de notre établissement"],
  other: ['Autre raison', ''],
};
function checkReason(reason: unknown, allowed: readonly string[]): string {
  if (typeof reason !== 'string' || !allowed.includes(reason)) throw bad('reason_required');
  return reason;
}
const cleanNote = (note: unknown) => (typeof note === 'string' ? note.trim().slice(0, 300) : '');

/** After a hospital taps "Rejeter" on WhatsApp, ask why with a list (it's a reply, so no template needed). */
async function askHospitalWhy(bill: BillRow, to: string): Promise<void> {
  await send({
    to, kind: 'clinic_reason',
    text: `Facture ${bill.bill_number || bill.ref} (${bill.patient_name}) rejetée. Pourquoi ? La famille verra votre réponse.`,
    list: { button: 'Choisir la raison', choices: HOSPITAL_REJECT_REASONS.map((r) => ({ id: `why:${bill.id}:${r}`, title: WHY_TITLES[r][0], description: WHY_TITLES[r][1] || undefined })) },
  });
}

/** The hospital's answer to "why?". Only fills in a reason not given yet. */
export async function hospitalReason(billId: string, reason: string): Promise<BillRow | undefined> {
  if (!(HOSPITAL_REJECT_REASONS as readonly string[]).includes(reason)) return undefined;
  const b = await one<BillRow>(`UPDATE bills SET reject_reason = $2, updated_at = now()
    WHERE id = $1 AND status = 'rejected' AND rejected_by = 'hospital' AND reject_reason IS NULL RETURNING *`, billId, reason);
  if (b) await event(b.id, null, 'reject_reason', reason);
  return b;
}

/** Asks the hospital again (WhatsApp) to confirm a bill that's still waiting. At most every 5 minutes. */
export async function resendToClinic(billId: string, user: UserRow): Promise<{ status: string }> {
  const b = await getBill(billId);
  if (!canView(user, b)) throw notFound();
  if (b.status !== 'awaiting_clinic') throw new HttpError(409, 'not_awaiting_clinic');
  const clinic = await getClinic(b.clinic_id);
  if (!clinic?.whatsapp_phone) throw new HttpError(409, 'clinic_no_whatsapp');
  const recent = await one<{ n: number }>(`SELECT COUNT(*) n FROM bill_events WHERE bill_id = $1 AND type = 'clinic_reminded'
    AND at > now() - interval '5 minutes'`, b.id);
  if (user.role !== 'admin' && recent!.n > 0) throw new HttpError(429, 'resend_too_soon');
  const status = await notifyClinic(b);
  await event(b.id, user.id, 'clinic_reminded', status);
  return { status };
}

// ---------- Decisions ----------
// Each decision re-reads the bill with FOR UPDATE inside its transaction, so two concurrent
// requests (e.g. the app and a WhatsApp button) can't both move the same bill.
async function lockBill(billId: string): Promise<BillRow | undefined> {
  return one<BillRow>('SELECT * FROM bills WHERE id = $1 FOR UPDATE', billId);
}

export async function clinicDecision(billId: string, decision: 'confirm' | 'reject', actor: UserRow | null,
  why: { reason?: unknown; note?: unknown } = {}): Promise<BillRow> {
  // In the app a reason is required; a WhatsApp tap has none yet (the hospital is asked right after).
  const reason = decision === 'reject' && actor ? checkReason(why.reason, HOSPITAL_REJECT_REASONS) : null;
  const bill = await tx(async () => {
    const b = await lockBill(billId);
    if (!b) throw notFound();
    if (actor?.role === 'clinic' && actor.clinic_id !== b.clinic_id) throw forbidden();
    if (b.status !== 'awaiting_clinic') throw new HttpError(409, 'not_awaiting_clinic');
    if (decision === 'confirm') {
      await setStatus(b.id, 'awaiting_payer');
      await run('UPDATE clinics SET trust = LEAST(100, trust + 1) WHERE id = $1', b.clinic_id);
      await event(b.id, actor?.id, 'clinic_confirmed', actor ? 'app' : 'whatsapp');
    } else {
      await setStatus(b.id, 'rejected');
      await run("UPDATE bills SET rejected_by = 'hospital', reject_reason = $2, reject_note = $3 WHERE id = $1", b.id, reason, cleanNote(why.note));
      await event(b.id, actor?.id, 'clinic_rejected', actor ? 'app' : 'whatsapp');
    }
    return b;
  });
  if (decision === 'confirm') await notifyPayer(bill);
  else {
    await notifyFamily(bill, 'rejected');
    if (!actor) { const c = await getClinic(bill.clinic_id); if (c?.whatsapp_phone) await askHospitalWhy(bill, c.whatsapp_phone); }
  }
  return (await getBill(bill.id))!;
}

export async function reviewDecision(billId: string, approve: boolean, admin: UserRow,
  why: { reason?: unknown; note?: unknown } = {}): Promise<BillRow> {
  const reason = approve ? null : checkReason(why.reason, REVIEW_REJECT_REASONS);
  const bill = await tx(async () => {
    const b = await lockBill(billId);
    if (!b) throw notFound();
    if (b.status !== 'review') throw new HttpError(409, 'not_in_review');
    if (approve) {
      await setStatus(b.id, 'awaiting_clinic');
      await event(b.id, admin.id, 'review_approved');
    } else {
      await setStatus(b.id, 'rejected');
      await run("UPDATE bills SET rejected_by = 'review', reject_reason = $2, reject_note = $3 WHERE id = $1", b.id, reason, cleanNote(why.note));
      await run('UPDATE clinics SET trust = GREATEST(0, trust - 3) WHERE id = $1', b.clinic_id);
      await event(b.id, admin.id, 'review_rejected');
    }
    return b;
  });
  if (approve) await notifyClinic((await getBill(bill.id))!);
  else await notifyFamily(bill, 'rejected');
  await audit(admin.id, approve ? 'review_approve' : 'review_reject', bill.ref);
  return (await getBill(bill.id))!;
}

/**
 * Move a bill to another hospital (admin, e.g. when the family picked the wrong one, or the hospital
 * answered "not our bill"). Only before any money moves. The bill is screened again for the new hospital
 * and sent to it for confirmation; the first hospital no longer sees it.
 */
export const MOVABLE_STATUSES: BillStatus[] = ['review', 'awaiting_clinic', 'awaiting_payer', 'payment_failed', 'rejected'];
export async function changeClinic(billId: string, clinicId: unknown, admin: UserRow, note: unknown): Promise<BillRow> {
  const target = await one<ClinicRow>('SELECT * FROM clinics WHERE id = $1', str(clinicId, { min: 1, name: 'clinic' }));
  if (!target || !target.active) throw bad('clinic_not_registered');
  const s = await settings();
  const moved = await tx(async () => {
    const b = await lockBill(billId);
    if (!b) throw notFound();
    if (!MOVABLE_STATUSES.includes(b.status)) throw new HttpError(409, 'cannot_change_clinic');
    if (b.clinic_id === target.id) throw bad('same_clinic');
    if (await one("SELECT 1 FROM payments WHERE bill_id = $1 AND status IN ('pending','succeeded')", b.id)) throw new HttpError(409, 'cannot_change_clinic');
    const from = await getClinic(b.clinic_id);
    const result = await screenFor({
      clinicId: target.id, billNumber: b.bill_number, patientName: b.patient_name, billDate: b.bill_date, currency: b.currency,
      items: JSON.parse(b.items), total: b.total, ai: b.ai ? JSON.parse(b.ai) : null, edited: Boolean(b.edited),
    } as Parameters<typeof screenFor>[0], target, s, b.photo_sha256, b.id);
    await run(`UPDATE bills SET clinic_id = $2, risk_score = $3, risk_level = $4, risk_reasons = $5, expected_usd = $6,
        rejected_by = NULL, reject_reason = NULL, reject_note = '', updated_at = now() WHERE id = $1`,
    b.id, target.id, result.score, result.level, JSON.stringify(result.reasons), result.expectedUsd);
    await setStatus(b.id, 'awaiting_clinic');
    const why = cleanNote(note);
    await event(b.id, admin.id, 'clinic_changed', `${from?.name || '?'} → ${target.name}${why ? ` · ${why}` : ''}`);
    await event(b.id, null, 'sent_to_clinic');
    return b;
  });
  await audit(admin.id, 'bill_clinic_change', `${moved.ref} → ${target.name}`);
  await notifyClinic((await getBill(moved.id))!);
  return (await getBill(moved.id))!;
}

export async function payerDecline(billId: string, payer: UserRow): Promise<BillRow> {
  const bill = await tx(async () => {
    const b = await lockBill(billId);
    if (!b || b.payer_id !== payer.id) throw notFound();
    if (!['awaiting_payer', 'payment_failed'].includes(b.status)) throw new HttpError(409, 'cannot_decline');
    await setStatus(b.id, 'declined');
    await event(b.id, payer.id, 'payer_declined');
    return b;
  });
  await notifyFamily(bill, 'declined');
  return (await getBill(bill.id))!;
}

/**
 * The family sends a bill a relative refused to another relative (or the same one, after talking).
 * The hospital already confirmed it, so it goes straight to the new payer — unless that confirmation is
 * older than RESEND_RECONFIRM_DAYS, in which case the hospital checks it again first.
 */
export async function choosePayer(billId: string, family: UserRow, input: Body): Promise<{ bill: BillRow; recheck: boolean }> {
  let payerId: string | null = null;
  let inviteCode: string | null = null;
  if (input.payerId) {
    payerId = str(input.payerId, { min: 1, name: 'payer' });
    if (!(await one('SELECT 1 FROM links WHERE payer_id = $1 AND family_id = $2', payerId, family.id))) throw bad('payer_not_linked');
  } else {
    inviteCode = str(input.inviteCode, { min: 6, max: 6, name: 'invite' }).toUpperCase();
    if (!(await one("SELECT 1 FROM invites WHERE code = $1 AND family_id = $2 AND inviter_role = 'family' AND used_by IS NULL", inviteCode, family.id))) {
      throw bad('payer_not_linked');
    }
  }
  let recheck = false;
  const bill = await tx(async () => {
    const b = await lockBill(billId);
    if (!b || b.family_id !== family.id) throw notFound();
    if (b.status !== 'declined') throw new HttpError(409, 'cannot_resend');
    const confirmed = await one<{ at: Date }>("SELECT at FROM bill_events WHERE bill_id = $1 AND type = 'clinic_confirmed' ORDER BY id DESC LIMIT 1", b.id);
    const days = config.resendReconfirmDays;
    recheck = !confirmed || (days > 0 && Date.now() - new Date(confirmed.at).getTime() > days * 86_400_000);
    await run('UPDATE bills SET payer_id = $2, invite_code = $3, updated_at = now() WHERE id = $1', b.id, payerId, inviteCode);
    const to = payerId ? (await one<{ name: string }>('SELECT name FROM users WHERE id = $1', payerId))?.name || ''
      : (await one<{ relation: string | null; phone: string | null }>('SELECT relation, phone FROM invites WHERE code = $1', inviteCode))?.relation || '';
    await event(b.id, family.id, 'payer_changed', to);
    if (recheck) { await setStatus(b.id, 'awaiting_clinic'); await event(b.id, null, 'sent_to_clinic'); }
    else await setStatus(b.id, 'awaiting_payer');
    return b;
  });
  const fresh = (await getBill(bill.id))!;
  if (recheck) await notifyClinic(fresh); else await notifyPayer(fresh);
  return { bill: fresh, recheck };
}

/** When an invited relative abroad accepts, bills sent while waiting become theirs.
 *  Called inside the accept transaction; returns the bills that already need payment. */
export async function attachWaitingBills(code: string, payerId: string): Promise<BillRow[]> {
  const bills = await all<BillRow>('UPDATE bills SET payer_id = $1 WHERE invite_code = $2 AND payer_id IS NULL RETURNING *', payerId, code);
  for (const b of bills) await event(b.id, payerId, 'payer_linked');
  return bills.filter((b) => b.status === 'awaiting_payer');
}
export const notifyPayerOf = notifyPayer;

// ---------- Access & views ----------
export function canView(user: UserRow | null, bill: BillRow | undefined): bill is BillRow {
  if (!user || !bill) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'payer') return bill.payer_id === user.id;
  if (user.role === 'family') return bill.family_id === user.id;
  if (user.role === 'clinic') return bill.clinic_id === user.clinic_id && bill.status !== 'review';
  return false;
}

export async function listBillsFor(user: UserRow) {
  const q: Record<UserRow['role'], [string, ...unknown[]]> = {
    admin: ['SELECT * FROM bills ORDER BY created_at DESC LIMIT 50'],
    payer: ['SELECT * FROM bills WHERE payer_id = $1 ORDER BY created_at DESC LIMIT $2', user.id, config.billListLimit],
    family: ['SELECT * FROM bills WHERE family_id = $1 ORDER BY created_at DESC LIMIT $2', user.id, config.billListLimit],
    clinic: ["SELECT * FROM bills WHERE clinic_id = $1 AND status != 'review' ORDER BY created_at DESC LIMIT $2", user.clinic_id, config.billListLimit],
  };
  const [sql, ...params] = q[user.role];
  const bills = await all<BillRow>(sql, ...params);
  return Promise.all(bills.map((b) => view(b, user)));
}

/**
 * A short fingerprint of the bills this person sees: it changes as soon as one of them changes (a status,
 * a new history line, a bill added or moved away). Open pages ask for it every few seconds and reload
 * only when it changed, so a confirmation on WhatsApp shows in the hospital's page at once.
 */
export async function billsStamp(user: UserRow): Promise<string> {
  const scope: Record<UserRow['role'], [string, unknown[]]> = {
    admin: ['TRUE', []],
    payer: ['b.payer_id = $1', [user.id]],
    family: ['b.family_id = $1', [user.id]],
    clinic: ["b.clinic_id = $1 AND b.status != 'review'", [user.clinic_id]],
  };
  const [where, params] = scope[user.role];
  const r = await one<{ n: number; at: string | null; ev: number | null }>(`SELECT COUNT(DISTINCT b.id) n, MAX(b.updated_at)::text at, MAX(e.id) ev
    FROM bills b LEFT JOIN bill_events e ON e.bill_id = b.id WHERE ${where}`, ...params);
  return `${r?.n || 0}.${r?.ev || 0}.${r?.at || ''}`;
}

/** Admin list of every bill, one page at a time. */
export async function listAllBills(user: UserRow, { q, status, limit, offset }: { q: string; status: string; limit: number; offset: number }) {
  const like = '%' + q.replace(/[%_\\]/g, '') + '%';
  const where = `($1 = '' OR ref ILIKE $2 OR patient_name ILIKE $2 OR bill_number ILIKE $2) AND ($3 = '' OR status = $3)`;
  const rows = await all<BillRow>(`SELECT * FROM bills WHERE ${where} ORDER BY created_at DESC, id LIMIT $4 OFFSET $5`, q, like, status, limit, offset);
  const total = (await one<{ n: number }>(`SELECT COUNT(*)::int n FROM bills WHERE ${where}`, q, like, status))?.n ?? 0;
  return { bills: await Promise.all(rows.map((b) => view(b, user))), total, hasMore: offset + rows.length < total };
}

export interface BillView {
  id: string; ref: string; status: BillStatus; patientName: string; billNumber: string; billDate: string;
  currency: string; items: BillItem[]; total: number; totalUsd: number; feeUsd: number; expectedUsd?: number;
  createdAt: string; hasPhoto: boolean;
  clinic: { id: string; name: string; commune: string } | null;
  payer?: { id: string; name: string } | null;
  /** Bill sent before the relative abroad accepted the invitation: who it waits for. */
  waitingFor?: { relation: string; phone: string | null };
  family: { id: string; name: string } | null;
  risk: { score?: number; level: string; reasons?: Reason[] };
  aiUsed: boolean; edited: boolean;
  events: { at: string; type: string; note: string }[];
  payout?: { ref: string | null; status: string; account?: string };
  rejection?: { by: 'hospital' | 'review'; reason: string | null; note: string };
  /** Payment in progress (payer and admin): how, and since when (minutes), to offer "try again". */
  pending?: { method: string; minutes: number; approved?: boolean };
}

export async function view(b: BillRow, user: UserRow): Promise<BillView> {
  const [clinic, payer, family, events, payout] = await Promise.all([
    one<Pick<ClinicRow, 'id' | 'name' | 'commune' | 'payout_method' | 'payout_account'>>(
      'SELECT id, name, commune, payout_method, payout_account FROM clinics WHERE id = $1', b.clinic_id),
    one<{ id: string; name: string }>('SELECT id, name FROM users WHERE id = $1', b.payer_id),
    one<{ id: string; name: string }>('SELECT id, name FROM users WHERE id = $1', b.family_id),
    all<{ at: string; type: string; note: string }>('SELECT at, type, note FROM bill_events WHERE bill_id = $1 ORDER BY id', b.id),
    one<{ partner_ref: string | null; status: string }>(
      "SELECT partner_ref, status FROM payments WHERE bill_id = $1 AND kind = 'payout' ORDER BY created_at DESC LIMIT 1", b.id),
  ]);
  const out: BillView = {
    id: b.id, ref: b.ref, status: b.status, patientName: b.patient_name, billNumber: b.bill_number, billDate: b.bill_date,
    currency: b.currency, items: JSON.parse(b.items), total: b.total, totalUsd: b.total_usd, feeUsd: b.fee_usd,
    expectedUsd: b.expected_usd, createdAt: b.created_at, hasPhoto: Boolean(b.photo_path),
    clinic: clinic ? { id: clinic.id, name: clinic.name, commune: clinic.commune } : null,
    payer: payer ? { id: payer.id, name: payer.name } : null,
    family: family ? { id: family.id, name: family.name } : null,
    risk: { score: b.risk_score, level: b.risk_level, reasons: JSON.parse(b.risk_reasons) },
    aiUsed: Boolean(b.ai), edited: Boolean(b.edited),
    events,
  };
  if (!b.payer_id && b.invite_code) {
    const inv = await one<{ relation: string; phone: string | null }>('SELECT relation, phone FROM invites WHERE code = $1', b.invite_code);
    out.waitingFor = { relation: inv?.relation || '', phone: inv?.phone || null };
  }
  if (payout) out.payout = { ref: payout.partner_ref, status: payout.status, account: clinic?.payout_account };
  if (b.status === 'rejected' && b.rejected_by) out.rejection = { by: b.rejected_by, reason: b.reject_reason, note: b.reject_note };
  if (b.status === 'payment_pending' && (user.role === 'payer' || user.role === 'admin')) {
    const p = await one<{ method: string | null; minutes: number; returned_approved: number }>(`SELECT method, returned_approved, EXTRACT(EPOCH FROM now() - created_at) / 60 minutes FROM payments
      WHERE bill_id = $1 AND kind = 'collection' AND status = 'pending' ORDER BY created_at DESC LIMIT 1`, b.id);
    if (p) out.pending = { method: p.method || 'card', minutes: Math.floor(Number(p.minutes)), ...(p.returned_approved ? { approved: true } : {}) };
  }
  // Clinics see what they need to confirm; risk details stay with payer/admin.
  if (user.role === 'clinic') { out.risk = { level: b.risk_level }; delete out.expectedUsd; delete out.payer; delete out.waitingFor; }
  if (user.role === 'family') { out.risk = { level: b.risk_level }; }
  return out;
}
