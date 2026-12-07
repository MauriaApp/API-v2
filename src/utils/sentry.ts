// Sentry is intentionally NOT initialized (decision 2026-12-07, audit
// F-05): the previous DSN pointed at ingest.us.sentry.io with
// sendDefaultPii: true, which shipped request bodies — including the
// {email, password} credentials — and client IPs to a US processor without
// SCCs (RGPD art. 44-49, Schrems II). Any `Sentry.captureException` call
// left in the codebase is a safe no-op without init. Do not re-enable
// without an EU DSN, sendDefaultPii: false and a beforeSend scrubber.
