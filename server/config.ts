// Configuration from environment variables (and an optional .env file).
import { readFileSync, existsSync } from 'node:fs';

if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const env = process.env;
const pkgVersion = (() => {
  try { return String(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || ''); }
  catch { return ''; }
})();
const bool = (v: string | undefined, d = false): boolean =>
  v === undefined ? d : ['1', 'true', 'yes'].includes(String(v).toLowerCase());

// The browser SDK loads Sentry's official CDN bundle (no bundler in this project). Keep the version
// in step with the @sentry/browser dev dependency (used for types) and update the SRI hash with it:
// https://docs.sentry.io/platforms/javascript/install/loader/#cdn
const SENTRY_BROWSER_VERSION = '11.12.0';
const SENTRY_BROWSER_SRI = 'sha384-fpjRzLWxkdRneAxDGo5pt5gKsjCWYV5ksPD+S1lx80QHBhs6Oe58hf8sKUKubCES';

export const config = {
  port: Number(env.PORT || 3000),
  // Render sets RENDER_EXTERNAL_URL automatically (e.g. https://amanicare.onrender.com).
  baseUrl: env.BASE_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${env.PORT || 3000}`,
  // Send visitors on any other address (old onrender.com, www.) to BASE_URL. On when BASE_URL is set.
  canonicalRedirect: bool(env.CANONICAL_REDIRECT, Boolean(env.BASE_URL)),
  production: env.NODE_ENV === 'production',
  databaseUrl: env.DATABASE_URL || 'postgres://localhost:5432/amanicare',
  // Optional: run in a separate Postgres schema (used by the tests to stay isolated).
  databaseSchema: env.DATABASE_SCHEMA || '',
  databaseSsl: bool(env.DATABASE_SSL, false),
  databasePoolMax: Number(env.DATABASE_POOL_MAX || 10),
  // ---- Growth settings (see docs/SCALING.md). The defaults suit one server. ----
  // Optional read-only copy of the database (Neon read replica) for admin lists and reports.
  databaseReadUrl: env.DATABASE_READ_URL || '',
  // memory: abuse limits counted per server. database: shared by every server (needed with 2+ servers).
  rateLimitStore: (env.RATE_LIMIT_STORE === 'database' ? 'database' : 'memory') as 'memory' | 'database',
  // inline: bill reading, messages and payouts run straight away, as today. queue: they go through the
  // background job queue, with automatic retries (recommended once volume grows).
  jobsMode: (env.JOBS_MODE === 'queue' ? 'queue' : 'inline') as 'inline' | 'queue',
  // Whether this server also processes queued jobs. Turn it off on web servers once a separate worker runs.
  worker: bool(env.WORKER, true),
  // How many queued jobs one server processes at the same time.
  workerConcurrency: Math.max(1, Number(env.WORKER_CONCURRENCY || 4)),
  // A bill refused by one relative can be sent to another without the hospital confirming again, if the
  // hospital confirmed it within this many days (older: the hospital checks it again). 0 = never re-check.
  resendReconfirmDays: Math.max(0, Number(env.RESEND_RECONFIRM_DAYS ?? 7)),
  // Most recent bills shown in a hospital's, payer's or family's list (older ones stay in the database).
  billListLimit: Math.max(50, Number(env.BILL_LIST_LIMIT || 500)),
  // Rows per page in admin lists.
  adminPageSize: Math.min(500, Math.max(10, Number(env.ADMIN_PAGE_SIZE || 100))),
  // Only for bill photos saved on disk by earlier versions; new photos are stored in the database.
  uploadDir: env.UPLOAD_DIR || 'data/uploads',
  // Password-protects the whole site (browser login box) while testing online, e.g. with OTP_DEV=1.
  // The privacy page, health check and webhooks stay public (Meta must reach them).
  sitePassword: env.SITE_PASSWORD || '',
  // Shown in the app's Help and FAQ. SUPPORT_WHATSAPP is optional (international format).
  supportEmail: env.SUPPORT_EMAIL || 'info@amaniconsultinggroup.com',
  supportWhatsApp: env.SUPPORT_WHATSAPP || '',
  sessionDays: Number(env.SESSION_DAYS || 30),
  // Logged out after this many minutes without using the app (health and payment data). 0 = never.
  // Families and payers (their own phones) / hospital staff and admins (shared desk computers, many patients).
  idleMinutes: minutes(env.IDLE_MINUTES, 20),
  idleMinutesStaff: minutes(env.IDLE_MINUTES_STAFF, 15),
  // Version of public/terms.html (its effective date). Change it when the terms change: payers must accept the new one.
  termsVersion: '2026-12-03',

  // Shows the OTP code in the API response. NEVER enable in production.
  otpDev: bool(env.OTP_DEV, env.NODE_ENV !== 'production'),
  adminPhone: env.ADMIN_PHONE || '',

  // AI bill reading (Anthropic Claude). Leave empty to disable; families then type details by hand.
  anthropicKey: env.ANTHROPIC_API_KEY || '',
  anthropicModel: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',

  // Payment partner: 'sandbox' until a licensed partner (e.g. Equity BCDC) provides API credentials.
  paymentPartner: env.PAYMENT_PARTNER || 'sandbox',
  paymentWebhookSecret: env.PAYMENT_WEBHOOK_SECRET || 'dev-webhook-secret',
  sandboxAutoComplete: bool(env.SANDBOX_AUTO_COMPLETE, false),
  // FlexPay (DRC aggregator: M-Pesa, Orange Money, Airtel Money, Afrimoney, Visa/Mastercard): pilot / POC.
  // FlexPay issues a merchant code and a token per merchant account (sandbox and live).
  flexpay: {
    // Just the token; "Bearer …" as copied from FlexPaie's email is accepted too (the app adds "Bearer" itself).
    token: (env.FLEXPAY_TOKEN || '').trim().replace(/^bearer\s+/i, ''),
    merchant: env.FLEXPAY_MERCHANT || '', // AmaniCare's own merchant code (used when a hospital has none)
    // FlexPaie gives one base address per environment (test and live), e.g. https://<host>.
    // Payments go to <base>/api/rest/v1/paymentService, status checks to <checkBase>/api/rest/v1/check/{orderNumber}.
    // Production addresses given by FlexPaie (email of 27 Nov 2026); the variables only override them.
    baseUrl: (env.FLEXPAY_BASE_URL || 'https://corporateapi.flexpay.cd').replace(/\/+$/, ''),
    checkBaseUrl: (env.FLEXPAY_CHECK_BASE_URL || 'https://apicheck.flexpaie.com').replace(/\/+$/, ''),
    // Payouts to a hospital's mobile-money number are not in FlexPaie's corporate PAYIN documentation (v2.0):
    // full URL to set once FlexPaie sends that API. Empty = payouts through AmaniCare are refused with a clear reason.
    payoutUrl: env.FLEXPAY_PAYOUT_URL || '',
  },
  equity: {
    apiBase: env.EQUITY_API_BASE || '',
    clientId: env.EQUITY_CLIENT_ID || '',
    clientSecret: env.EQUITY_CLIENT_SECRET || '',
  },

  // Messaging: 'sandbox' stores messages in the outbox (visible to admins); 'whatsapp' uses the WhatsApp Cloud API.
  messaging: env.MESSAGING || 'sandbox',
  whatsapp: {
    token: env.WHATSAPP_TOKEN || '',
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
    verifyToken: env.WHATSAPP_VERIFY_TOKEN || '',
    appSecret: env.WHATSAPP_APP_SECRET || '',
    apiVersion: env.WHATSAPP_API_VERSION || 'v21.0',
    // Business-initiated messages must be approved templates (docs/whatsapp-setup.md).
    // Set to 0 only to test free-form messages inside a 24 h conversation window.
    useTemplates: bool(env.WHATSAPP_USE_TEMPLATES, true),
    // Optional prefix if your template names differ, e.g. "test_" → "test_amanicare_login_code".
    templatePrefix: env.WHATSAPP_TEMPLATE_PREFIX || '',
    // Login codes need an *authentication* template, which Meta only allows after business
    // verification. Until then set WHATSAPP_LOGIN_CODES=0: codes stay in the outbox (and on
    // screen with OTP_DEV=1) while every other message goes out on WhatsApp.
    loginCodes: bool(env.WHATSAPP_LOGIN_CODES, true),
  },

  // Error monitoring. Leave SENTRY_DSN empty to turn Sentry off (server and browser).
  sentry: {
    dsn: env.SENTRY_DSN || '',
    environment: env.SENTRY_ENVIRONMENT || env.NODE_ENV || 'development',
    release: env.SENTRY_RELEASE || (pkgVersion ? `amanicare@${pkgVersion}` : ''),
    tracesSampleRate: Number(env.SENTRY_TRACES_SAMPLE_RATE || 0),
    browser: bool(env.SENTRY_BROWSER, true),
    browserBundleUrl: env.SENTRY_BROWSER_BUNDLE_URL || `https://browser.sentry-cdn.com/${SENTRY_BROWSER_VERSION}/bundle.min.js`,
    browserBundleSri: env.SENTRY_BROWSER_BUNDLE_SRI ?? SENTRY_BROWSER_SRI,
  },
};

export type Config = typeof config;

/** A number of minutes from a setting: "15" and "15 minutes" both give 15; empty or unreadable gives the default
 *  (never 0, which would quietly turn the protection off). */
function minutes(v: string | undefined, fallback: number): number {
  const n = parseInt(String(v ?? '').trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
