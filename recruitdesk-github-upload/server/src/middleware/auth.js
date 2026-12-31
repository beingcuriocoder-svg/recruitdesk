const { createRemoteJWKSet, jwtVerify } = require("jose");

function createAuthMiddleware({ env, db }) {
  const jwks = env.supabaseUrl
    ? createRemoteJWKSet(new URL(`${env.supabaseUrl.replace(/\/$/, "")}/auth/v1/.well-known/jwks.json`))
    : null;
  const hsSecret = env.supabaseJwtSecret ? new TextEncoder().encode(env.supabaseJwtSecret) : null;

  async function verifySupabaseToken(token) {
    const verifyOpts = {
      audience: env.supabaseJwtAudience || "authenticated",
    };
    if (env.supabaseUrl) {
      verifyOpts.issuer = `${env.supabaseUrl.replace(/\/$/, "")}/auth/v1`;
    }

    if (hsSecret) {
      const { payload } = await jwtVerify(token, hsSecret, {
        ...verifyOpts,
        algorithms: ["HS256"],
      });
      return payload;
    }

    if (jwks) {
      const { payload } = await jwtVerify(token, jwks, verifyOpts);
      return payload;
    }

    throw new Error("Supabase JWT verifier is not configured (set SUPABASE_JWT_SECRET or SUPABASE_URL).");
  }

  return async function requireAuth(req, res, next) {
    try {
      const authHeader = req.headers.authorization || "";
      const hasBearer = authHeader.toLowerCase().startsWith("bearer ");
      const requestedOrgId = req.headers["x-org-id"] || null;

      if (hasBearer) {
        const token = authHeader.slice(7).trim();
        let payload;
        try {
          payload = await verifySupabaseToken(token);
        } catch (err) {
          return res.status(401).json({ error: "Invalid or expired authentication token." });
        }

        const userId = payload.sub;
        const email = payload.email || payload.user_metadata?.email || "user@supabase";
        if (!userId) {
          return res.status(401).json({ error: "Token missing subject (sub) claim." });
        }

        // If client explicitly specifies x-org-id, verify membership (prevents cross-org spoofing).
        let member;
        if (requestedOrgId) {
          member = await db.getMember(userId, requestedOrgId);
          if (!member) {
            return res.status(403).json({ error: "Forbidden: not a member of the requested organization." });
          }
        } else {
          member = await db.ensureUserOrg({
            userId,
            email,
            orgName: `${email.split("@")[0]}'s Workspace`,
            initialBalancePaise: 0,
          });
        }

        req.auth = {
          mode: "supabase",
          user_id: member.user_id,
          org_id: member.org_id,
          email: member.email,
          role: member.role,
        };
        return next();
      }

      // Strictly flagged local dev bypass (impossible in production — enforced by loadEnv).
      if (!env.isProd && env.allowDevAuth) {
        const member = await db.ensureUserOrg({
          userId: env.devUserId,
          orgId: env.devOrgId,
          email: env.devUserEmail,
          orgName: "Demo Recruiting Agency",
          initialBalancePaise: env.devInitialBalancePaise,
        });
        if (requestedOrgId && requestedOrgId !== member.org_id) {
          return res.status(403).json({ error: "Forbidden: not a member of the requested organization." });
        }
        req.auth = {
          mode: "dev_bypass",
          user_id: member.user_id,
          org_id: member.org_id,
          email: member.email,
          role: member.role,
        };
        return next();
      }

      return res.status(401).json({ error: "Authentication required." });
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = { createAuthMiddleware };
