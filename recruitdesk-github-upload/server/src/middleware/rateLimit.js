function createOrgRateLimiter({ maxPerWindow, windowMs = 60_000 }) {
  const buckets = new Map();

  return function rateLimit(req, res, next) {
    const key = req.auth?.org_id || req.ip || "anon";
    const now = Date.now();
    const cutoff = now - windowMs;
    const hits = (buckets.get(key) || []).filter((ts) => ts > cutoff);

    if (hits.length >= maxPerWindow) {
      const retryAfterSec = Math.ceil((hits[0] + windowMs - now) / 1000);
      res.setHeader("Retry-After", String(Math.max(1, retryAfterSec)));
      return res.status(429).json({
        error: "Rate limit exceeded for AI requests. Please retry shortly.",
        retry_after_seconds: Math.max(1, retryAfterSec),
      });
    }

    hits.push(now);
    buckets.set(key, hits);
    return next();
  };
}

module.exports = { createOrgRateLimiter };
