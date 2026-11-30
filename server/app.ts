import express, { type Express } from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import { pool } from "./db";
import { registerRoutes } from "./routes";
import { storage } from "./storage";

const PgSession = connectPgSimple(session);

export async function createApp(): Promise<Express> {
  const app = express();

  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ extended: false, limit: "10mb" }));

  // Vercel and most production hosts sit behind a proxy
  app.set("trust proxy", 1);

  if (!process.env.SESSION_SECRET) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("SESSION_SECRET must be set in production");
    }
    console.warn("⚠️  SESSION_SECRET not set; using insecure dev default");
  }

  // Crons are protected by `Authorization: Bearer $CRON_SECRET`. Without it,
  // the cron endpoints fall back to session auth, which means anyone with a
  // valid session can trigger them — and if BYPASS_AUTH is on, anyone at all.
  if (process.env.NODE_ENV === "production" && !process.env.CRON_SECRET) {
    console.error(
      "⚠️  CRON_SECRET is not set in production. Cron endpoints (daily-sync, list-ramp) " +
        "have no Vercel-cron Bearer auth — they will only be protected by session auth.",
    );
  }
  // BYPASS_AUTH turns every request into the admin user. Useful for staging
  // demos, dangerous in production. Warn loudly so it's visible in logs, but
  // do NOT crash the app — throwing here takes down the whole function
  // (every request, including login, returns FUNCTION_INVOCATION_FAILED).
  if (process.env.NODE_ENV === "production" && process.env.BYPASS_AUTH === "true") {
    console.warn(
      "⚠️  BYPASS_AUTH=true in production — every request is treated as the admin user. " +
        "Remove this env var and sign in normally to secure the app.",
    );
  }

  app.use(
    session({
      store: new PgSession({
        pool: pool as any,
        tableName: "user_sessions",
        createTableIfMissing: true,
        pruneSessionInterval: false,
      }),
      secret: process.env.SESSION_SECRET || "dev-only-insecure-secret",
      resave: false,
      saveUninitialized: false,
      cookie: {
        secure: process.env.NODE_ENV === "production",
        httpOnly: true,
        sameSite: "lax",
        maxAge: 24 * 60 * 60 * 1000,
      },
    }),
  );

  app.use((req, res, next) => {
    const start = Date.now();
    res.on("finish", () => {
      if (req.path.startsWith("/api")) {
        console.log(
          `${req.method} ${req.path} ${res.statusCode} in ${Date.now() - start}ms`,
        );
      }
    });
    next();
  });

  // SELLING PAUSED (2026-11-30, operator's request): every background job —
  // TME price/stock sync, listing ramp, recategorize sweep, order and message
  // pulls, auto-messages, maintenance — is refused here, whoever calls it.
  // The Vercel cron schedule is also emptied (vercel.json), so nothing calls
  // them; this guard makes sure a stray or manual call can't either.
  // To resume selling: set ALL_JOBS_PAUSED to false and restore the crons.
  const ALL_JOBS_PAUSED = true;
  if (ALL_JOBS_PAUSED) {
    app.use("/api/cron", (_req, res) => {
      res.json({ success: true, skipped: true, reason: "all jobs paused (selling on hold)" });
    });
  }

  await registerRoutes(app);

  // Apply additive schema/index migrations on first boot per process. All
  // statements are CREATE/ALTER IF NOT EXISTS so they're safe to repeat, and
  // this stops new deploys from needing someone to hit the manual
  // /api/__apply-migration endpoint to get the indexes the query plans rely on.
  //
  // AWAITED, unlike before: routes are registered above, and the app is
  // returned to the serverless handler the moment this function resolves. Left
  // unawaited, a cold start on a new deployment could serve requests from code
  // that expects a column its own migration had not yet added — the classic
  // deploy-time 500 that looks like a random outage.
  //
  // Two guards keep this from becoming a liability of its own: a timeout, so a
  // slow or stuck migration degrades to the previous behaviour rather than
  // hanging every cold start; and a caught rejection, so a bad statement is
  // logged but never takes down the app.
  const MIGRATION_GATE_MS = Math.max(1000, Number(process.env.MIGRATION_GATE_MS) || 8000);
  await Promise.race([
    storage.applyScaleMigration().then(
      (r) => console.log(`📐 ensureCoreSchema: ${r.statements} statement(s) applied`),
      (e) => console.error("ensureCoreSchema failed:", e),
    ),
    new Promise<void>((resolve) =>
      setTimeout(() => {
        console.warn(`ensureCoreSchema still running after ${MIGRATION_GATE_MS}ms — serving anyway`);
        resolve();
      }, MIGRATION_GATE_MS).unref?.(),
    ),
  ]);

  // Admin credentials come from the environment, so the seeded default
  // password cannot survive in a live deployment. Runs after the migration
  // gate above, since it writes to the users table.
  storage.applyAdminCredentialsFromEnv().then(
    (r) => console.log(`🔑 admin credentials: ${r.note}`),
    (e) => console.error("admin credential sync failed:", e),
  );

  // One-time: align DB pricing tiers to the canonical config before the
  // calculations begin reading DB tiers, so wiring them up doesn't reprice.
  storage.ensurePricingTiersAligned().catch((e) =>
    console.error("ensurePricingTiersAligned failed:", e),
  );

  app.use((err: any, _req: any, res: any, _next: any) => {
    const status = err.status || err.statusCode || 500;
    console.error("[express-error]", err);
    res.status(status).json({ message: err.message || "Internal Server Error" });
  });

  return app;
}
