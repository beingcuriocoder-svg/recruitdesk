const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { SignJWT } = require("jose");
const { z } = require("zod");

const { loadEnv } = require("../src/config/env");
const { createMemoryDb } = require("../src/db/memory");
const { createApp } = require("../src/app");
const { computeMergedTenureYears, checkTimelineSafety } = require("../src/services/timeline");
const { createGeminiClient } = require("../src/services/gemini");

const TEST_JWT_SECRET = "super-secret-supabase-jwt-signing-key-32bytes";

async function startTestServer(envOverrides = {}, fetchImpl = global.fetch) {
  const env = loadEnv({
    NODE_ENV: "test",
    ALLOW_DEV_AUTH: "true",
    BILLING_DISABLED: "true",
    TRIAL_MODE: "true",
    SUPABASE_JWT_SECRET: TEST_JWT_SECRET,
    SUPABASE_JWT_AUDIENCE: "authenticated",
    ...envOverrides,
  });
  const db = createMemoryDb();
  const app = createApp({ env, db, fetchImpl });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { server, baseUrl, db, env };
}

describe("Config & Security Guardrails", () => {
  it("refuses to boot with ALLOW_DEV_AUTH=true in production", () => {
    assert.throws(
      () => loadEnv({ NODE_ENV: "production", ALLOW_DEV_AUTH: "true", EXPORT_SIGNING_SECRET: "x".repeat(32) }),
      /ALLOW_DEV_AUTH=true is strictly forbidden/
    );
  });

  it("defaults to trial mode / billing disabled outside production and gemini-3.5-flash-lite primary", () => {
    const env = loadEnv({
      NODE_ENV: "development",
      BILLING_DISABLED: undefined,
      TRIAL_MODE: undefined,
      GEMINI_MODEL_PRIMARY: undefined,
      GEMINI_MODEL_FALLBACK: undefined,
    });
    assert.equal(env.billingDisabled, true);
    assert.equal(env.trialMode, true);
    assert.equal(env.geminiPrimaryModel, "gemini-3.5-flash-lite");
    assert.equal(env.geminiFallbackModel, "");
  });

  it("attaches timeline anachronism, tenure, and cert flags as non-blocking warnings", () => {
    const anach = checkTimelineSafety({
      text: "Migrated microservices to Kubernetes in production",
      startYear: 2010,
      endYear: 2013,
      originalText: "Managed production servers",
    });
    assert.equal(anach.timeline_safe, false);
    assert.ok(anach.warning);
    assert.match(anach.warning, /kubernetes/i);

    const inflation = checkTimelineSafety({
      text: "Manager with 10 years of experience in delivery",
      startYear: 2019,
      endYear: 2025,
      originalText: "Manager with 6 years of experience in delivery",
    });
    assert.equal(inflation.timeline_safe, false);
    assert.match(inflation.warning, /tenure/i);

    const cert = checkTimelineSafety({
      text: "Certification / Compliance: PMP and ITIL v4",
      startYear: 2020,
      endYear: 2024,
      originalText: "Project delivery lead",
    });
    assert.equal(cert.timeline_safe, false);
    assert.match(cert.warning, /PMP/);
    assert.match(cert.warning, /ITIL/);
  });

  it("merges overlapping roles instead of double-counting tenure", () => {
    // Jan 2022–Dec 2025 (4y) + Jan 2020–Dec 2023 (4y) => merged 2020–2025 = 6.0 years (not 8y)
    const tenure = computeMergedTenureYears([
      { start_year: 2022, start_month: 1, end_year: 2025, end_month: 12 },
      { start_year: 2020, start_month: 1, end_year: 2023, end_month: 12 },
    ]);
    assert.equal(tenure, 6);
  });
});

describe("Gemini Client Env-Driven Models, Retries & Fallback", () => {
  it("retries on 429 and falls back from GEMINI_MODEL_PRIMARY to GEMINI_MODEL_FALLBACK", async () => {
    const calls = [];
    const mockFetch = async (url) => {
      calls.push(url);
      if (url.includes("gemini-3.5-flash-lite:")) {
        return { ok: false, status: 429, text: async () => "rate limited" };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        }),
      };
    };

    const env = loadEnv({
      GEMINI_API_KEY: "test-key",
      GEMINI_MODEL_PRIMARY: "gemini-3.5-flash-lite",
      GEMINI_MODEL_FALLBACK: "gemini-2.5-flash-lite",
      GEMINI_MAX_RETRIES: "1",
    });
    const client = createGeminiClient({ env, fetchImpl: mockFetch });
    const res = await client.generateJson({
      step: "test",
      systemInstruction: "sys",
      userPrompt: "usr",
      zodSchema: z.object({ ok: z.boolean() }),
    });

    assert.equal(res.data.ok, true);
    assert.equal(res.tokenUsage.model, "gemini-2.5-flash-lite");
    assert.equal(res.tokenUsage.fallback_used, true);
    assert.equal(res.tokenUsage.total_tokens, 15);
    assert.equal(calls.length, 3); // 2 attempts on primary (429 retry) + 1 success on fallback
  });

  it("immediately switches to fallback model on 404 without retrying primary", async () => {
    const calls = [];
    const mockFetch = async (url) => {
      calls.push(url);
      if (url.includes("missing-model:")) {
        return { ok: false, status: 404, text: async () => "model not found" };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
          usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 },
        }),
      };
    };

    const env = loadEnv({
      GEMINI_API_KEY: "test-key",
      GEMINI_MODEL_PRIMARY: "missing-model",
      GEMINI_MODEL_FALLBACK: "enabled-fallback-model",
      GEMINI_MAX_RETRIES: "2",
    });
    const client = createGeminiClient({ env, fetchImpl: mockFetch });
    const res = await client.generateJson({
      step: "test",
      systemInstruction: "sys",
      userPrompt: "usr",
      zodSchema: z.object({ ok: z.boolean() }),
    });

    assert.equal(res.data.ok, true);
    assert.equal(res.tokenUsage.model, "enabled-fallback-model");
    assert.equal(res.tokenUsage.fallback_used, true);
    assert.equal(calls.length, 2); // no retries on 404, straight to fallback
  });
});

describe("End-to-End API: Auth, Gemini Fallback, Pipeline & Trial Exports", () => {
  let active;
  afterEach(async () => {
    if (active) {
      active.server.close();
      await active.db.close();
      active = null;
    }
  });

  it("verifies Supabase HS256 JWT and blocks invalid token", async () => {
    active = await startTestServer({ ALLOW_DEV_AUTH: "false" });

    const unauth = await fetch(`${active.baseUrl}/api/wallet`);
    assert.equal(unauth.status, 401);

    const token = await new SignJWT({ email: "maya@agency.in" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("11111111-1111-4111-8111-111111111111")
      .setAudience("authenticated")
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(TEST_JWT_SECRET));

    const okRes = await fetch(`${active.baseUrl}/api/wallet`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(okRes.status, 200);
    const data = await okRes.json();
    assert.equal(data.auth_mode, "supabase");
    assert.equal(data.email, "maya@agency.in");
    assert.equal(data.billing_disabled, true);
  });

  it("does not expose Dodo /api/billing or /api/webhooks endpoints", async () => {
    active = await startTestServer();
    const billingRes = await fetch(`${active.baseUrl}/api/billing/checkout-session`, { method: "POST" });
    const whRes = await fetch(`${active.baseUrl}/api/webhooks/dodo`, { method: "POST" });
    assert.equal(billingRes.status, 404);
    assert.equal(whRes.status, 404);
  });

  it("runs 3-step pipeline with caching and server-authoritative polish bounds", async () => {
    active = await startTestServer();
    const resumeText = [
      "Ananya Nair",
      "Executive Summary",
      "Manager with 6 years of experience in delivery.",
      "Experience",
      "Lead, Alpha Corp (Jan 2010 - Dec 2013)",
      "Managed release pipelines and team schedules.",
    ].join("\n");
    const jdText = "10+ years of experience in management.\nStrong SQL reporting.";

    const s1 = await (await fetch(`${active.baseUrl}/api/ai/index-resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resume_text: resumeText }),
    })).json();
    assert.ok(s1.run_id);
    assert.equal(s1.lines.length, 6);

    const s2 = await (await fetch(`${active.baseUrl}/api/ai/parse-jd`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: s1.run_id, jd_text: jdText }),
    })).json();
    assert.equal(s2.requirements.length, 2);

    const s3 = await (await fetch(`${active.baseUrl}/api/ai/reconcile-gap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: s1.run_id }),
    })).json();
    assert.equal(s3.gaps.some((g) => g.status === "gap"), true);
    assert.equal(s3.step3_status, "Fallback");
    assert.ok(Array.isArray(s3.jd_matches) && s3.jd_matches.length === 2);
    assert.ok(Array.isArray(s3.patches) && s3.patches.length >= 2);
    assert.ok(["replace", "append", "insert_after"].includes(s3.patches[0].action));

    // Cache hit check on repeat reconcile call with same text
    const cached = await (await fetch(`${active.baseUrl}/api/ai/reconcile-gap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resume_text: resumeText, jd_text: jdText }),
    })).json();
    assert.equal(cached.cached, true);
    assert.equal(cached.step3_status, "Cached");

    // forceRefresh: true bypasses cache cleanly
    const refreshed = await (await fetch(`${active.baseUrl}/api/ai/reconcile-gap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resume_text: resumeText, jd_text: jdText, forceRefresh: true }),
    })).json();
    assert.equal(refreshed.cached, false);
    assert.ok(refreshed.patches.length >= 2);

    // Polish line with Kubernetes in 2010-2013 role attaches non-blocking warning
    const polish = await (await fetch(`${active.baseUrl}/api/ai/polish-line`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        run_id: s1.run_id,
        line_id: "L006",
        line_text: "Managed Kubernetes clusters in production",
        jd_context: jdText,
      }),
    })).json();
    assert.equal(polish.timeline_safe, false);
    assert.ok(polish.warning);
    assert.equal(polish.end_year, 2013);
  });

  it("produces actionable patches for missing certifications (PMP/ITIL) and bypasses stale empty cache", async () => {
    active = await startTestServer();
    const resumeText = [
      "Ananya Nair",
      "Executive Summary",
      "Operations Manager coordinating enterprise delivery teams.",
      "Skills",
      "SQL reporting, Excel dashboards, Jira",
    ].join("\n");
    const jdText = "PMP certification required.\nITIL v4 certification preferred.\nStrong SQL reporting skills.";

    // Seed a stale v2 cache entry with 0 patches and ensure cache skips it
    const s1 = await (await fetch(`${active.baseUrl}/api/ai/index-resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resume_text: resumeText }),
    })).json();
    const s2 = await (await fetch(`${active.baseUrl}/api/ai/parse-jd`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: s1.run_id, jd_text: jdText }),
    })).json();
    await active.db.updateResumeRun(s1.run_id, active.env.devOrgId, {
      gaps_json: [{ req_id: "R01", req_text: "PMP", status: "missing", target_line_id: "L005", target_line_number: 5, tag: "Missing", reason: "old" }],
      patches_json: [],
    });

    const res = await (await fetch(`${active.baseUrl}/api/ai/reconcile-gap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resume_text: resumeText, jd_text: jdText }),
    })).json();

    assert.equal(res.cached, false);
    assert.ok(res.patches.some((p) => /PMP/i.test(p.jd_requirement) && p.status === "pending"));
    assert.ok(res.patches.some((p) => /ITIL/i.test(p.jd_requirement) && p.status === "pending"));
    assert.ok(res.patches.every((p) => p.proposed_text && typeof p.target_line === "number"));
    // Non-blocking warning attached for human recruiter review
    const pmpPatch = res.patches.find((p) => /PMP/i.test(p.jd_requirement));
    assert.match(pmpPatch.warning || "", /PMP/i);
  });

  it("keeps Gemini anachronism-flagged patches visible with soft warning instead of dropping them", async () => {
    const mockFetch = async (url) => {
      if (url.includes("generateContent")) {
        const isReconcile = url.includes("gemini-3.5-flash-lite");
        const payload = isReconcile
          ? {
              jd_matches: [{ req_id: "R01", jd_requirement: "Kubernetes", status: "missing", line_numbers: [4], reason: "Missing" }],
              patches: [
                {
                  id: "P01",
                  req_id: "R01",
                  jd_requirement: "Kubernetes",
                  action: "append",
                  target_line: 4,
                  original_text: "Managed release pipelines",
                  proposed_text: "Managed release pipelines with Kubernetes",
                  reason: "Adds Kubernetes keyword for review",
                },
              ],
            }
          : { ok: true };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          }),
        };
      }
      return { ok: false, status: 500, text: async () => "unexpected" };
    };

    active = await startTestServer({ GEMINI_API_KEY: "test-key", GEMINI_MODEL_PRIMARY: "gemini-3.5-flash-lite" }, mockFetch);
    const s1 = await (await fetch(`${active.baseUrl}/api/ai/index-resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resume_text: "Dev\nExperience\nLead (2010 - 2013)\nManaged release pipelines" }),
    })).json();
    await fetch(`${active.baseUrl}/api/ai/parse-jd`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: s1.run_id, jd_text: "Kubernetes" }),
    });
    const rec = await (await fetch(`${active.baseUrl}/api/ai/reconcile-gap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: s1.run_id }),
    })).json();

    assert.equal(rec.patches.length, 1);
    assert.equal(rec.patches[0].status, "pending");
    assert.match(rec.patches[0].warning || "", /kubernetes/i);
  });

  it("falls back cleanly to deterministic mode when Gemini returns 429 or 404 (including polish-line)", async () => {
    const failingFetch = async () => ({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ error: { code: 404, message: "Model not found" } }),
    });
    active = await startTestServer(
      {
        GEMINI_API_KEY: "test-key",
        GEMINI_MODEL_PRIMARY: "gemini-3.5-flash-lite",
        GEMINI_MODEL_FALLBACK: "",
        GEMINI_MAX_RETRIES: "0",
      },
      failingFetch
    );

    const s1 = await (await fetch(`${active.baseUrl}/api/ai/index-resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resume_text: "Ananya Nair\nExperience\nManager (2020 - 2024)\nWorked on SQL reporting" }),
    })).json();
    assert.equal(s1.engine, "deterministic");
    assert.equal(s1.token_usage.steps[0].fallback_used, true);

    const polish = await (await fetch(`${active.baseUrl}/api/ai/polish-line`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        run_id: s1.run_id,
        line_id: "L004",
        line_text: "Worked on SQL reporting",
        jd_context: "SQL reporting",
      }),
    })).json();
    assert.equal(polish.engine, "deterministic");
    assert.match(polish.note, /HTTP 404/);
    assert.match(polish.after, /^Led SQL reporting/);
  });

  it("exports PDF and sanitized HTML in trial/dev mode with 0 balance and without 402", async () => {
    active = await startTestServer({ DEV_INITIAL_BALANCE_PAISE: "0", BILLING_DISABLED: "true", TRIAL_MODE: "true" });

    const w0 = await (await fetch(`${active.baseUrl}/api/wallet`)).json();
    assert.equal(w0.balance_paise, 0);
    assert.equal(w0.billing_disabled, true);

    const exportId = crypto.randomUUID();
    const res = await fetch(`${active.baseUrl}/api/exports/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        export_id: exportId,
        format: "pdf",
        html: '<h1 class="line-gap" data-line-id="L001">Ananya Nair</h1><p>Summary line</p>',
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.billing_disabled, true);
    assert.equal(data.cost_paise, 0);
    assert.equal(data.replay, false);

    // Idempotent replay with same export_id
    const replay = await (await fetch(`${active.baseUrl}/api/exports/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        export_id: exportId,
        format: "pdf",
        html: '<h1 class="line-gap" data-line-id="L001">Ananya Nair</h1><p>Summary line</p>',
      }),
    })).json();
    assert.equal(replay.replay, true);

    // Signed download works without Bearer header and returns valid PDF bytes
    const dlRes = await fetch(`${active.baseUrl}${data.download_url}`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get("content-type"), "application/pdf");
    const pdfBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(pdfBuf.subarray(0, 4).toString("ascii"), "%PDF");

    // HTML export strips highlight classes and data attributes
    const htmlExp = await (await fetch(`${active.baseUrl}/api/exports/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        export_id: crypto.randomUUID(),
        format: "html",
        html: '<p class="line-gap line-flash" data-line-id="L001" onclick="alert(1)">Clean text</p>',
      }),
    })).json();
    const htmlContent = await (await fetch(`${active.baseUrl}${htmlExp.download_url}`)).text();
    assert.equal(htmlContent.includes("line-gap"), false);
    assert.equal(htmlContent.includes("data-line-id"), false);
    assert.equal(htmlContent.includes("onclick"), false);
    assert.equal(htmlContent.includes("Clean text"), true);
  });

  it("supports multi-pass new_gaps vs minor_edits classification and editedResumeText export", async () => {
    active = await startTestServer({ DEV_INITIAL_BALANCE_PAISE: "0", BILLING_DISABLED: "true", TRIAL_MODE: "true" });

    const initialLines = [
      "Ananya Nair",
      "Executive Summary",
      "Operations manager with 6 years of experience in enterprise delivery.",
      "Skills",
      "SQL reporting, Excel dashboards",
    ];
    const jdText = "10+ years of experience in enterprise delivery.\nPMP certification required.\nStrong SQL reporting.";

    const s1 = await (await fetch(`${active.baseUrl}/api/ai/index-resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lines: initialLines }),
    })).json();
    await fetch(`${active.baseUrl}/api/ai/parse-jd`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: s1.run_id, jd_text: jdText }),
    });

    // Targeted pass: new_gaps -> ONLY "new" patches
    const newPass = await (await fetch(`${active.baseUrl}/api/ai/reconcile-gap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: s1.run_id, passMode: "new_gaps", passNumber: 1 }),
    })).json();
    assert.equal(newPass.pass_mode, "new_gaps");
    assert.ok(newPass.patches.length >= 1);
    assert.ok(newPass.patches.every((p) => p.change_type === "new"));

    // Targeted pass: minor_edits -> ONLY "minor" patches
    const minorPass = await (await fetch(`${active.baseUrl}/api/ai/reconcile-gap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: s1.run_id, passMode: "minor_edits", passNumber: 2 }),
    })).json();
    assert.equal(minorPass.pass_mode, "minor_edits");
    assert.ok(minorPass.patches.length >= 1);
    assert.ok(minorPass.patches.every((p) => p.change_type === "minor"));

    // Feed edited lines back into Pass 3 -> match_percent hits 100%
    const editedLines = [
      "Ananya Nair",
      "Executive Summary",
      "Operations manager with 10+ years of experience in enterprise delivery.",
      "Skills",
      "SQL reporting, Excel dashboards",
      "Certification / Compliance: PMP certification",
    ];
    const pass3 = await (await fetch(`${active.baseUrl}/api/ai/reconcile-gap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        run_id: s1.run_id,
        passMode: "full",
        passNumber: 3,
        currentResumeLines: editedLines,
      }),
    })).json();
    assert.equal(pass3.match_percent, 100);
    assert.equal(pass3.remaining_gaps, 0);

    // Export using editedResumeText overrides stale HTML and strips highlight markup
    const editedText = editedLines.join("\n");
    const exp = await (await fetch(`${active.baseUrl}/api/exports/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        export_id: crypto.randomUUID(),
        format: "html",
        html: '<p class="line-new pv-new">STALE INITIAL CONTENT</p>',
        editedResumeText: editedText,
      }),
    })).json();
    const body = await (await fetch(`${active.baseUrl}${exp.download_url}`)).text();
    assert.equal(body.includes("STALE INITIAL CONTENT"), false);
    assert.equal(body.includes("line-new"), false);
    assert.equal(body.includes("pv-new"), false);
    assert.equal(body.includes("10+ years of experience in enterprise delivery."), true);
    assert.equal(body.includes("PMP certification"), true);
  });

  it("rejects deprecated format:'doc' and exports real OOXML .docx (both generated and in-place patched)", async () => {
    const JSZip = require("jszip");
    const { generateCleanDocxBuffer, DOCX_MIME } = require("../src/services/exporter");
    active = await startTestServer({ DEV_INITIAL_BALANCE_PAISE: "0", BILLING_DISABLED: "true", TRIAL_MODE: "true" });

    // 1. format: "doc" must be rejected
    const docRes = await fetch(`${active.baseUrl}/api/exports/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ export_id: crypto.randomUUID(), format: "doc", plain_text: "Test" }),
    });
    assert.equal(docRes.status, 400);

    // 2. Generated .docx (no uploaded template) returns valid PK zip with DOCX MIME
    const genRes = await fetch(`${active.baseUrl}/api/exports/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        export_id: crypto.randomUUID(),
        format: "docx",
        editedResumeLines: ["Ananya Nair", "Summary", "Operations lead with SQL and Jira."],
      }),
    });
    assert.equal(genRes.status, 200);
    const genData = await genRes.json();
    const genDl = await fetch(`${active.baseUrl}${genData.download_url}`);
    assert.equal(genDl.status, 200);
    assert.equal(genDl.headers.get("content-type"), DOCX_MIME);
    const genBuf = Buffer.from(await genDl.arrayBuffer());
    assert.equal(genBuf.subarray(0, 2).toString("ascii"), "PK");

    // 3. In-place .docx patching preserves untouched paragraphs & custom header XML
    const baseDocx = await generateCleanDocxBuffer([
      "Priya Sharma",
      "Executive Summary",
      "Product Manager with 5 years of SaaS delivery.",
      "Skills",
      "SQL, Jira, Agile",
    ]);
    const origZip = await JSZip.loadAsync(baseDocx);
    origZip.file("word/header1.xml", "<w:hdr><w:p><w:r><w:t>CONFIDENTIAL HEADER</w:t></w:r></w:p></w:hdr>");
    const templatedBuf = await origZip.generateAsync({ type: "nodebuffer" });

    const fd = new FormData();
    fd.append("file", new Blob([templatedBuf], { type: DOCX_MIME }), "priya_resume.docx");
    const parseRes = await fetch(`${active.baseUrl}/api/ai/parse-file`, { method: "POST", body: fd });
    assert.equal(parseRes.status, 200);
    const parsed = await parseRes.json();
    assert.ok(parsed.layout_id);
    assert.equal(parsed.layoutSnapshot.has_headers, true);
    assert.equal(parsed.lines.length, 5);

    const patchRes = await (await fetch(`${active.baseUrl}/api/exports/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        export_id: crypto.randomUUID(),
        layout_id: parsed.layout_id,
        format: "docx",
        appliedPatches: [
          {
            node_id: "N005",
            target_line: 5,
            action: "replace",
            after_text: "SQL, Jira, Agile, Workday",
          },
        ],
      }),
    })).json();
    const patchedDl = await fetch(`${active.baseUrl}${patchRes.download_url}`);
    assert.equal(patchedDl.headers.get("content-type"), DOCX_MIME);
    const patchedBuf = Buffer.from(await patchedDl.arrayBuffer());
    assert.equal(patchedBuf.subarray(0, 2).toString("ascii"), "PK");

    const outZip = await JSZip.loadAsync(patchedBuf);
    const outXml = await outZip.file("word/document.xml").async("string");
    const outHdr = await outZip.file("word/header1.xml").async("string");
    assert.equal(outXml.includes("SQL, Jira, Agile, Workday"), true);
    assert.equal(outXml.includes("Priya Sharma"), true);
    assert.equal(outXml.includes("Product Manager with 5 years of SaaS delivery."), true);
    assert.equal(outHdr.includes("CONFIDENTIAL HEADER"), true);
    assert.equal(outXml.includes("line-new"), false);
    assert.equal(outXml.includes("line-minor"), false);
  });

  it("preserves bullet numbering and tables in vault .docx export, and falls back cleanly for .txt docId", async () => {
    const JSZip = require("jszip");
    const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell } = require("docx");
    const { DOCX_MIME } = require("../src/services/exporter");
    active = await startTestServer({ DEV_INITIAL_BALANCE_PAISE: "0", BILLING_DISABLED: "true", TRIAL_MODE: "true" });

    // Build a real .docx containing a bullet list (<w:numPr>) and a <w:tbl> table
    const richDoc = new Document({
      sections: [
        {
          children: [
            new Paragraph({ children: [new TextRun("Kiran Rao")] }),
            new Paragraph({ children: [new TextRun("Experience")] }),
            new Paragraph({ bullet: { level: 0 }, children: [new TextRun("Managed SQL reporting across teams")] }),
            new Table({
              rows: [
                new TableRow({
                  children: [
                    new TableCell({ children: [new Paragraph({ children: [new TextRun("CORE_TABLE_CELL")] })] }),
                  ],
                }),
              ],
            }),
          ],
        },
      ],
    });
    const richBuf = await Packer.toBuffer(richDoc);

    const fd = new FormData();
    fd.append("file", new Blob([richBuf], { type: DOCX_MIME }), "kiran.docx");
    const parsed = await (await fetch(`${active.baseUrl}/api/ai/parse-file`, { method: "POST", body: fd })).json();
    assert.ok(parsed.docId);
    assert.equal(parsed.ext, ".docx");
    assert.equal(parsed.mimeType, DOCX_MIME);
    assert.ok(parsed.nodeMap[3]);
    assert.equal(parsed.nodeMap[3].isBullet, true);

    // Run standard line/gap check with docId
    const rec = await (await fetch(`${active.baseUrl}/api/ai/reconcile-gap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        docId: parsed.docId,
        currentResumeLines: parsed.lines,
        jd_text: "PMP certification required.\nSQL reporting and KPI tracking.",
      }),
    })).json();
    assert.ok(rec.patches.length >= 1);
    assert.equal(rec.patches[0].docId, parsed.docId);
    assert.ok(rec.patches[0].nodeRef);

    // Export .docx with both a minor replace and a new bullet insert_after
    const exp = await (await fetch(`${active.baseUrl}/api/exports/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        export_id: crypto.randomUUID(),
        docId: parsed.docId,
        format: "docx",
        appliedPatches: [
          {
            docId: parsed.docId,
            nodeRef: parsed.nodeMap[3],
            target_line: 3,
            action: "replace",
            change_type: "minor",
            after_text: "Managed SQL reporting and KPI tracking across teams",
          },
          {
            docId: parsed.docId,
            nodeRef: parsed.nodeMap[3],
            target_line: 3,
            action: "insert_after",
            change_type: "new",
            after_text: "Certification / Compliance: PMP certification",
          },
        ],
      }),
    })).json();

    assert.equal(exp.layout_mode, "preserved_docx");
    const dlBuf = Buffer.from(await (await fetch(`${active.baseUrl}${exp.download_url}`)).arrayBuffer());
    assert.equal(dlBuf.subarray(0, 2).toString("ascii"), "PK");
    const outZip = await JSZip.loadAsync(dlBuf);
    const outXml = await outZip.file("word/document.xml").async("string");
    assert.equal(outXml.includes("Managed SQL reporting and KPI tracking across teams"), true);
    assert.equal(outXml.includes("Certification / Compliance: PMP certification"), true);
    // Table & bullet XML (<w:tbl>, <w:numPr>) preserved
    assert.equal(outXml.includes("<w:tbl"), true);
    assert.equal(outXml.includes("CORE_TABLE_CELL"), true);
    const numPrMatches = outXml.match(/<w:numPr>/g) || [];
    assert.ok(numPrMatches.length >= 2, `Expected cloned bullet <w:numPr>, found ${numPrMatches.length}`);
    assert.ok(outZip.file("word/styles.xml"));

    // Fallback: .txt docId has no .docx buffer -> cleanly rebuilds OOXML .docx
    const txtFd = new FormData();
    txtFd.append("file", new Blob(["Dev User\nSkills\nNode.js"], { type: "text/plain" }), "dev.txt");
    const txtParsed = await (await fetch(`${active.baseUrl}/api/ai/parse-file`, { method: "POST", body: txtFd })).json();
    const txtExp = await (await fetch(`${active.baseUrl}/api/exports/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        export_id: crypto.randomUUID(),
        docId: txtParsed.docId,
        format: "docx",
        editedResumeLines: txtParsed.lines,
      }),
    })).json();
    assert.equal(txtExp.layout_mode, "rebuilt_clean");
    const txtDlBuf = Buffer.from(await (await fetch(`${active.baseUrl}${txtExp.download_url}`)).arrayBuffer());
    assert.equal(txtDlBuf.subarray(0, 2).toString("ascii"), "PK");
  });

  it("converts rich htmlSnapshot (bold, italic, underline, lists, tables, punctuation) to clean OOXML .docx", async () => {
    const JSZip = require("jszip");
    const { DOCX_MIME } = require("../src/services/exporter");
    active = await startTestServer({ DEV_INITIAL_BALANCE_PAISE: "0", BILLING_DISABLED: "true", TRIAL_MODE: "true" });

    const richHtml = `
      <h1 class="line-flash" data-line-index="0">Rohan Mehta</h1>
      <p class="line-minor" data-node-id="N002"><b>Senior Lead</b>, <i>Cloud Platforms</i>, <u>Austin, TX</u>.</p>
      <ul>
        <li class="line-new">Delivered <b>99.9% uptime</b>, SQL dashboards, and API migrations.</li>
      </ul>
      <table>
        <tr><th>Skill</th><th>Level</th></tr>
        <tr><td>Kubernetes, Terraform</td><td>Expert</td></tr>
      </table>
    `;

    // Verify index-resume accepts htmlSnapshot alongside lines[]
    const idx = await (await fetch(`${active.baseUrl}/api/ai/index-resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        lines: ["Rohan Mehta", "Senior Lead, Cloud Platforms, Austin, TX."],
        htmlSnapshot: richHtml,
      }),
    })).json();
    assert.ok(idx.run_id);

    // Export clean .docx directly from rich htmlSnapshot
    const exp = await (await fetch(`${active.baseUrl}/api/exports/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        export_id: crypto.randomUUID(),
        format: "docx",
        htmlSnapshot: richHtml,
      }),
    })).json();
    assert.equal(exp.layout_mode, "rebuilt_rich_docx");

    const dlRes = await fetch(`${active.baseUrl}${exp.download_url}`);
    assert.equal(dlRes.headers.get("content-type"), DOCX_MIME);
    const buf = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(buf.subarray(0, 2).toString("ascii"), "PK");

    const zip = await JSZip.loadAsync(buf);
    const xml = await zip.file("word/document.xml").async("string");
    const plainText = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join("");
    assert.equal(plainText.includes("Senior Lead, Cloud Platforms, Austin, TX."), true);
    assert.equal(plainText.includes("Delivered 99.9% uptime, SQL dashboards, and API migrations."), true);
    assert.equal(xml.includes("<w:b/>") || xml.includes("<w:b "), true);
    assert.equal(xml.includes("<w:i/>") || xml.includes("<w:i "), true);
    assert.equal(xml.includes("<w:u ") || xml.includes("<w:u/>"), true);
    assert.equal(xml.includes("<w:tbl"), true);
    assert.equal(plainText.includes("Kubernetes, Terraform"), true);
    assert.equal(xml.includes("line-flash"), false);
    assert.equal(xml.includes("line-new"), false);
    assert.equal(xml.includes("line-minor"), false);
  });

  it("allows Firebase Hosting wildcard origins and localhost via CORS_ORIGINS, and returns 200 on /api/health", async () => {
    active = await startTestServer({
      CORS_ORIGINS: "https://*.web.app,https://*.firebaseapp.com,http://localhost:3000",
    });

    const health = await fetch(`${active.baseUrl}/api/health`);
    assert.equal(health.status, 200);

    for (const origin of ["https://recruitdesk-demo.web.app", "https://recruitdesk-demo.firebaseapp.com", "http://localhost:3000"]) {
      const preflight = await fetch(`${active.baseUrl}/api/wallet`, {
        method: "OPTIONS",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "Authorization,Content-Type",
        },
      });
      assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
      const allowedHeaders = (preflight.headers.get("access-control-allow-headers") || "").toLowerCase();
      assert.ok(allowedHeaders.includes("authorization"));
      assert.ok(allowedHeaders.includes("content-type"));
    }

    const blocked = await fetch(`${active.baseUrl}/api/wallet`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example.com", "Access-Control-Request-Method": "GET" },
    });
    assert.equal(blocked.headers.get("access-control-allow-origin"), null);
  });
});
