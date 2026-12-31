// Deterministic timeline & anachronism guardrails.
// Ensures overlapping roles are NOT double-counted and anachronistic technologies
// cannot be inserted into roles ending before the technology existed.

const TECH_RELEASE_YEARS = Object.freeze({
  kubernetes: 2014,
  k8s: 2014,
  docker: 2013,
  terraform: 2014,
  "react": 2013,
  "next.js": 2016,
  nextjs: 2016,
  typescript: 2012,
  graphql: 2015,
  pytorch: 2016,
  tensorflow: 2015,
  langchain: 2022,
  chatgpt: 2022,
  openai: 2015,
  "gemini": 2023,
  snowflake: 2014,
  dbt: 2016,
  "aws lambda": 2014,
  fastapi: 2018,
  "tailwind": 2017,
  "github actions": 2019,
  "github copilot": 2021,
  soc2: 2010,
  gdpr: 2018,
});

const MONTH_MAP = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

const CURRENT_YEAR = new Date().getFullYear();

function extractYearsClaimed(text) {
  const m = String(text || "").match(/(\d{1,2})\s*\+?\s*(?:years?|yrs?)/i);
  return m ? parseInt(m[1], 10) : null;
}

function extractDateRange(text) {
  const str = String(text || "");
  // Matches: "Jan 2019 - Mar 2022", "2019 – Present", "2018 to 2021", "2020-Current"
  const re =
    /(?:([A-Za-z]{3,9})\s+)?((?:19|20)\d{2})\s*(?:[-–—]|to)\s*(?:(present|current|now)|(?:([A-Za-z]{3,9})\s+)?((?:19|20)\d{2}))/i;
  const m = str.match(re);
  if (!m) return null;

  const startMonth = m[1] ? MONTH_MAP[m[1].toLowerCase()] ?? 0 : 0;
  const startYear = parseInt(m[2], 10);
  const isPresent = Boolean(m[3]);
  const endMonth = isPresent ? new Date().getMonth() : m[4] ? MONTH_MAP[m[4].toLowerCase()] ?? 11 : 11;
  const endYear = isPresent ? CURRENT_YEAR : parseInt(m[5], 10);

  if (endYear < startYear || (endYear === startYear && endMonth < startMonth)) {
    return null;
  }

  return {
    start_year: startYear,
    start_month: startMonth + 1,
    end_year: endYear,
    end_month: endMonth + 1,
    is_present: isPresent,
  };
}

// Merges overlapping monthly intervals so concurrent jobs never inflate total tenure.
function computeMergedTenureYears(ranges) {
  const intervals = ranges
    .filter((r) => r && typeof r.start_year === "number" && typeof r.end_year === "number")
    .map((r) => {
      const startIdx = r.start_year * 12 + ((r.start_month || 1) - 1);
      const endIdx = r.end_year * 12 + ((r.end_month || 12) - 1);
      return [startIdx, Math.max(startIdx, endIdx)];
    })
    .sort((a, b) => a[0] - b[0]);

  if (!intervals.length) return 0;

  const merged = [intervals[0]];
  for (let i = 1; i < intervals.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = intervals[i];
    if (curr[0] <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], curr[1]);
    } else {
      merged.push(curr);
    }
  }

  const totalMonths = merged.reduce((sum, [s, e]) => sum + (e - s + 1), 0);
  return Math.round((totalMonths / 12) * 10) / 10;
}

// Non-blocking verification checks for proposed resume edits.
// Attaches soft UI warning badges so the human recruiter decides whether to approve or reject each patch.
const CERT_PATTERNS = [
  "pmp", "itil", "cissp", "cism", "cisa", "soc2", "iso 27001", "csm", "prince2", "aws certified", "cka", "gcp",
];

function checkTimelineSafety({ text, startYear, endYear, originalText = "" }) {
  const warnings = [];
  const lower = String(text || "").toLowerCase();
  const origLower = String(originalText || "").toLowerCase();
  const effectiveEnd = typeof endYear === "number" ? endYear : CURRENT_YEAR;

  for (const [tech, releaseYear] of Object.entries(TECH_RELEASE_YEARS)) {
    const escaped = tech.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i");
    if (rx.test(lower) && effectiveEnd < releaseYear) {
      warnings.push(
        `Verify timeline: "${tech}" was introduced in ${releaseYear}, after this line's end year (${effectiveEnd}).`
      );
    }
  }

  // Flag years introduced outside the anchored role window (non-blocking)
  if (typeof startYear === "number" && typeof endYear === "number") {
    const mentionedYears = (String(text || "").match(/\b(?:19|20)\d{2}\b/g) || []).map((y) => parseInt(y, 10));
    for (const y of mentionedYears) {
      if (y < startYear || y > endYear) {
        warnings.push(`Verify date: year ${y} is outside role window ${startYear}–${endYear}.`);
      }
    }
  }

  // Flag increases in explicit years-of-experience claims (non-blocking)
  const origYears = extractYearsClaimed(originalText);
  const nextYears = extractYearsClaimed(text);
  if (origYears !== null && nextYears !== null && nextYears > origYears) {
    warnings.push(
      `Verify tenure: edit changes claimed experience from ${origYears}y to ${nextYears}y.`
    );
  }

  // Flag newly introduced certification labels for human recruiter verification (non-blocking)
  for (const cert of CERT_PATTERNS) {
    const escaped = cert.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i");
    if (rx.test(lower) && !rx.test(origLower)) {
      warnings.push(`Verify credential: confirm candidate holds ${cert.toUpperCase()} before final export.`);
    }
  }

  return {
    timeline_safe: warnings.length === 0,
    warning: warnings.length > 0 ? warnings.join(" ") : null,
    warnings,
  };
}

module.exports = {
  TECH_RELEASE_YEARS,
  extractYearsClaimed,
  extractDateRange,
  computeMergedTenureYears,
  checkTimelineSafety,
};
