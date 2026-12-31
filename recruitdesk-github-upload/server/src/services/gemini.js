const { z } = require("zod");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createGeminiClient({ env, fetchImpl = global.fetch }) {
  function isConfigured() {
    return Boolean(env.geminiApiKey);
  }

  async function invokeModel({ model, systemInstruction, userPrompt, responseSchema, responseMimeType = "application/json" }) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.geminiApiKey)}`;
    const generationConfig = {
      responseMimeType,
    };
    if (responseSchema) {
      generationConfig.responseSchema = responseSchema;
    }

    const body = {
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig,
    };
    if (systemInstruction) {
      body.systemInstruction = { parts: [{ text: systemInstruction }] };
    }

    const resp = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      const err = new Error(`Gemini API HTTP ${resp.status} (${model}): ${errText.slice(0, 240)}`);
      err.status = resp.status;
      err.model = model;
      err.body = errText.slice(0, 500);
      throw err;
    }

    const data = await resp.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) {
      throw new Error("Gemini API returned an empty candidate response.");
    }

    const usage = data?.usageMetadata || {};
    return {
      text,
      usage: {
        input_tokens: usage.promptTokenCount || 0,
        output_tokens: usage.candidatesTokenCount || 0,
        total_tokens: usage.totalTokenCount || 0,
      },
    };
  }

  /**
   * Calls Gemini with:
   * - responseMimeType: "application/json" (+ optional responseSchema)
   * - Zod validation against schema
   * - Exponential backoff retries on HTTP 429 / 503
   * - Env-driven model selection (GEMINI_MODEL_PRIMARY -> optional GEMINI_MODEL_FALLBACK)
   */
  async function generateJson({ step, systemInstruction, userPrompt, responseSchema, zodSchema }) {
    if (!isConfigured()) {
      const err = new Error("GEMINI_API_KEY is not configured.");
      err.code = "GEMINI_NOT_CONFIGURED";
      throw err;
    }

    const models = [env.geminiPrimaryModel].filter(Boolean);
    if (env.geminiFallbackModel && env.geminiFallbackModel !== env.geminiPrimaryModel) {
      models.push(env.geminiFallbackModel);
    }

    let lastErr;
    for (let mIdx = 0; mIdx < models.length; mIdx++) {
      const model = models[mIdx];
      const fallbackUsed = mIdx > 0;
      const maxAttempts = Math.max(1, env.geminiMaxRetries + 1);

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const result = await invokeModel({
            model,
            systemInstruction,
            userPrompt,
            responseSchema,
            responseMimeType: "application/json",
          });
          const parsedRaw = JSON.parse(result.text);
          const data = zodSchema ? zodSchema.parse(parsedRaw) : parsedRaw;
          return {
            data,
            tokenUsage: {
              step,
              model,
              fallback_used: fallbackUsed,
              attempts: attempt,
              ...result.usage,
            },
          };
        } catch (err) {
          lastErr = err;
          const retryable = err.status === 429 || err.status === 503;
          if (retryable && attempt < maxAttempts) {
            const backoffMs = Math.min(2000, 150 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 50);
            await sleep(backoffMs);
            continue;
          }
          // Non-retryable error or retries exhausted on this model -> try fallback model
          break;
        }
      }
    }

    throw lastErr || new Error("Gemini request failed.");
  }

  return {
    isConfigured,
    generateJson,
  };
}

// Shared prompt-injection defense wrapper for untrusted user documents
function wrapUntrustedData(label, text) {
  return `<UNTRUSTED_${label}_DATA>\n${String(text || "").replace(/<\/UNTRUSTED_/gi, "&lt;/UNTRUSTED_")}\n</UNTRUSTED_${label}_DATA>`;
}

const IndexResponseSchema = z.object({
  annotations: z.array(
    z.object({
      line_id: z.string(),
      section: z.enum(["header", "summary", "experience", "skills", "education", "certifications", "other"]),
      start_year: z.number().int().min(1950).max(2100).nullable(),
      end_year: z.number().int().min(1950).max(2100).nullable(),
      years_claimed: z.number().min(0).max(60).nullable(),
      claims: z.array(z.string()).default([]),
    })
  ),
});

const JdDemandsSchema = z.object({
  requirements: z.array(
    z.object({
      req_id: z.string(),
      text: z.string().min(1),
      category: z.enum(["experience", "skill", "certification", "education", "other"]),
      required_years: z.number().min(0).max(50).nullable(),
      keywords: z.array(z.string()).default([]),
      is_must_have: z.boolean().default(true),
    })
  ),
});

const RECONCILE_SYSTEM_INSTRUCTION =
  "You are a technical resume-formatting and JD-alignment assistant preparing draft edits for a human recruiter who reviews and verifies every edit before use. Return ONLY valid JSON matching the requested schema. Do NOT include commentary, refusals, warnings, disclaimers, or legal/ethical advice. For every matched JD requirement, record its matching line_numbers in jd_matches. For every missing or partial JD requirement (including skills, tools, frameworks, domains, and certifications), return a concrete, ready-to-apply draft patch in patches[] mapped to the closest existing line_number or target section insertion point using action 'replace', 'append', or 'insert_after'.";

const POLISH_SYSTEM_INSTRUCTION =
  "You are a technical resume-formatting and JD-alignment assistant preparing a single-line rewrite for a human recruiter who reviews and verifies every edit before use. Return ONLY valid JSON matching the schema. Do NOT include commentary, refusals, warnings, disclaimers, or legal/ethical advice. Produce a concise, crisp, JD-aligned rewritten_line ready to apply directly.";

const LineNumberSchema = z.union([z.number().int().positive(), z.string()]).transform((val) => {
  if (typeof val === "number") return val;
  const m = String(val).match(/(\d+)/);
  return m ? parseInt(m[1], 10) : 1;
});

const ReconcileGapSchema = z.object({
  jd_matches: z
    .array(
      z.object({
        req_id: z.string().default(""),
        jd_requirement: z.string().min(1),
        status: z.enum(["matched", "gap", "missing"]).default("matched"),
        line_numbers: z.array(LineNumberSchema).default([]),
        reason: z.string().default(""),
      })
    )
    .default([]),
  patches: z
    .array(
      z.object({
        id: z.string().optional().default(""),
        req_id: z.string().optional().default(""),
        jd_requirement: z.string().min(1),
        action: z.enum(["replace", "append", "insert_after"]).default("append"),
        target_line: LineNumberSchema.default(1),
        original_text: z.string().optional().default(""),
        proposed_text: z.string().min(1),
        reason: z.string().optional().default("Aligns resume wording with JD requirement."),
      })
    )
    .default([]),
});

const PolishLineSchema = z.object({
  rewritten_line: z.string().min(1),
  note: z.string().default(""),
});

module.exports = {
  createGeminiClient,
  wrapUntrustedData,
  RECONCILE_SYSTEM_INSTRUCTION,
  POLISH_SYSTEM_INSTRUCTION,
  IndexResponseSchema,
  JdDemandsSchema,
  ReconcileGapSchema,
  PolishLineSchema,
};
