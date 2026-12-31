# RecruitDesk

3-Step Resume Tailor with server-side Gemini API proxy, Supabase JWT authentication (with flagged local dev bypass), and clean server-side exports. Billing/Dodo Payments has been removed for now; local/trial mode (`BILLING_DISABLED=true`, `TRIAL_MODE=true`) allows full export downloads without `402` lockouts while keeping `export_ledger` and PostgreSQL/in-memory wallet tables intact so billing can be re-attached later.

## Quick Start (Local Dev)

No PostgreSQL or Gemini key is required to boot locally — the server falls back to a transactional in-memory DB adapter, deterministic pipeline fallback, and a dev-bypass workspace in **Trial / Dev Mode**.

```bash
cp .env.example .env
cd server
npm install
npm test
npm run dev
```

Open `http://localhost:3000`.

## Configuration

1. **PostgreSQL (optional):** Set `DATABASE_URL` in `.env` and run `npm run migrate` inside `server/` to apply `src/db/migrations/001_init.sql`.
2. **Supabase Auth:** Set `ALLOW_DEV_AUTH=false`, `NODE_ENV=production`, `SUPABASE_URL`, and optionally `SUPABASE_JWT_SECRET` (HS256) or leave blank to verify via JWKS.
3. **Gemini API:** Set `GEMINI_API_KEY` (server-side only). Models are env-driven via `GEMINI_MODEL_PRIMARY` (default: `gemini-3.5-flash-lite`) and optional `GEMINI_MODEL_FALLBACK`, with `429`/`503` backoff retries and deterministic fallback when missing, unavailable, or quota-exhausted.
4. **Trial / Billing Mode:** `BILLING_DISABLED` and `TRIAL_MODE` default to `true` outside `NODE_ENV=production` so exports never hit HTTP `402`.

## API Summary

- `GET /api/health` — Public status check (DB, trial mode, Gemini models)
- `GET /api/wallet`, `GET /api/wallet/ledger` — Workspace status & ledger (retained for future billing)
- `POST /api/ai/parse-file` — Line-preserving `.DOCX`, `.PDF`, `.TXT` upload parser
- `POST /api/ai/index-resume` — Step 1 deterministic `line_id` indexing + Gemini annotation
- `POST /api/ai/parse-jd` — Step 2 JD requirements extractor
- `POST /api/ai/reconcile-gap` — Step 3 gap analysis, overlap-aware tenure merge & timeline guardrails
- `POST /api/ai/polish-line` — Single-line rewrite anchored to server-side `start_year`/`end_year`
- `POST /api/exports/commit` — Clean server-side export (`export_id` idempotency; bypasses `402` in trial mode)
- `GET /api/exports/:exportId/download` — HMAC-signed clean file download (PDF, DOCX, HTML, TXT; patches uploaded `.DOCX` XML in-place when available)
