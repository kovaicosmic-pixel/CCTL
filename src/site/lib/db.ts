/**
 * db.ts — Drizzle ORM client + full schema for the careers system.
 *
 * Tables:
 *   job_postings   — managed by admin, shown on /careers
 *   applications   — submitted by candidates via /careers apply modal
 *   admins         — admin panel users (superadmin + admin roles)
 *
 * On first boot the `initDb()` call creates all tables if they don't exist.
 * No separate migration runner needed — just deploy and go.
 */

import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import {
  pgTable,
  text,
  boolean,
  timestamp,
  uuid,
  integer,
} from "drizzle-orm/pg-core";

// ─── Schema ─────────────────────────────────────────────────────────────────

export const jobPostings = pgTable("job_postings", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  department: text("department").notNull().default("Engineering"),
  experienceBand: text("experience_band").notNull(),
  employmentType: text("employment_type").notNull().default("Onsite"),
  /** JSON-encoded string[]: ["coimbatore","bangalore"] */
  locations: text("locations").notNull().default('["coimbatore","bangalore"]'),
  /** JSON-encoded string[]: list of bullet points */
  responsibilities: text("responsibilities").notNull().default("[]"),
  /** JSON-encoded string[]: list of bullet points */
  requirements: text("requirements").notNull().default("[]"),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const applications = pgTable("applications", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** null for general (speculative) applications not tied to a posting */
  jobId: uuid("job_id"),
  jobTitle: text("job_title").notNull(),
  fullName: text("full_name").notNull(),
  email: text("email").notNull(),
  phone: text("phone").notNull(),
  yearsExperience: text("years_experience").notNull(),
  currentLocation: text("current_location").notNull(),
  /** "coimbatore" | "bangalore" | "either" — set on general applications */
  preferredLocation: text("preferred_location"),
  coverLetter: text("cover_letter").notNull().default(""),
  resumeFilename: text("resume_filename").notNull(),
  resumeData: text("resume_data").notNull(), // base64 encoded
  /** "new" | "reviewed" | "shortlisted" | "rejected" */
  status: text("status").notNull().default("new"),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
  /** Cached AI note summary (plain text) + when it was generated. */
  aiSummary: text("ai_summary"),
  aiSummaryAt: timestamp("ai_summary_at", { withTimezone: true }),
  /** Cached AI resume↔job match result, stored as a JSON string. */
  aiMatch: text("ai_match"),
  aiMatchAt: timestamp("ai_match_at", { withTimezone: true }),
});

export const admins = pgTable("admins", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  /** "superadmin" | "admin" */
  role: text("role").notNull().default("admin"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid("created_by"), // nullable — null for the seeded superadmin
  /** true for invited admins until they replace their temporary password */
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  /** Activity — shown on the Team tab so super admins can see who uses the portal */
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  lastActiveAt: timestamp("last_active_at", { withTimezone: true }),
  loginCount: integer("login_count").notNull().default(0),
});

/**
 * Failed sign-in counters for brute-force protection (see loginThrottle.ts).
 * key is e.g. "login:email:x@y.com", "login:ip:1.2.3.4" or "pwchange:admin:<id>".
 */
export const loginAttempts = pgTable("login_attempts", {
  key: text("key").primaryKey(),
  failures: integer("failures").notNull().default(0),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull().defaultNow(),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
});

/**
 * Append-only notes / comments on an application.
 * Multiple admins can insert simultaneously — no row locking, no conflicts.
 * Each note records who wrote it and when, so the activity log is self-evident.
 */
export const applicationNotes = pgTable("application_notes", {
  id: uuid("id").primaryKey().defaultRandom(),
  applicationId: uuid("application_id").notNull(),
  adminId: uuid("admin_id").notNull(),
  adminName: text("admin_name").notNull(),
  note: text("note").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One-time "forgot password" links. Only a SHA-256 hash of the token is stored
 * (the real token exists only in the emailed link), so a database leak can't be
 * used to take over accounts. A link is valid for 60 minutes and works once.
 */
export const passwordResets = pgTable("password_resets", {
  id: uuid("id").primaryKey().defaultRandom(),
  adminId: uuid("admin_id").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// ─── Type exports ────────────────────────────────────────────────────────────

export type JobPosting = typeof jobPostings.$inferSelect;
export type NewJobPosting = typeof jobPostings.$inferInsert;
export type Application = typeof applications.$inferSelect;
export type NewApplication = typeof applications.$inferInsert;
export type Admin = typeof admins.$inferSelect;
export type NewAdmin = typeof admins.$inferInsert;
export type ApplicationNote = typeof applicationNotes.$inferSelect;
export type NewApplicationNote = typeof applicationNotes.$inferInsert;

// ─── Connection + Drizzle client (singleton) ─────────────────────────────────

let _db: ReturnType<typeof drizzle> | null = null;

function getDb() {
  if (_db) return _db;

  const url = process.env["DATABASE_URL"];
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Add it to your .env file.\n" +
        "Example: DATABASE_URL=postgresql://postgres:password@db.xxx.supabase.co:5432/postgres",
    );
  }

  const client = postgres(url, {
    max: 10,
    ssl: url.includes("supabase.co") || url.includes("supabase.com") ? "require" : false,
    idle_timeout: 20,
    connect_timeout: 10,
  });

  _db = drizzle(client);
  return _db;
}

export function db() {
  return getDb();
}

// ─── Password hashing (Web Crypto — no extra package) ────────────────────────

const PBKDF2_ITERATIONS = 310_000;
const HASH_LENGTH = 32;

async function deriveKey(password: string, salt: Uint8Array): Promise<ArrayBuffer> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  return crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    keyMaterial,
    HASH_LENGTH * 8,
  );
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Hash a plaintext password — store the result in the DB. */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await deriveKey(password, salt);
  return `${toHex(salt)}:${toHex(hash)}`;
}

/** Verify a plaintext password against a stored hash. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [saltHex, hashHex] = stored.split(":");
  if (!saltHex || !hashHex) return false;
  const salt = Uint8Array.from(saltHex.match(/.{2}/g)!.map((b) => parseInt(b, 16)));
  const hash = await deriveKey(password, salt);
  return toHex(hash) === hashHex;
}

// ─── DB initialisation (creates tables + seeds superadmin on first boot) ─────

export async function initDb(): Promise<void> {
  const client = postgres(process.env["DATABASE_URL"]!, {
    ssl:
      process.env["DATABASE_URL"]!.includes("supabase.co") ||
      process.env["DATABASE_URL"]!.includes("supabase.com")
        ? "require"
        : false,
    max: 1,
    // "already exists, skipping" notices from the IF NOT EXISTS statements are expected
    onnotice: () => {},
  });

  try {
    // Create tables in order (no FK enforcement needed for uuid refs in Supabase)
    await client`
      CREATE TABLE IF NOT EXISTS job_postings (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        title             TEXT NOT NULL,
        department        TEXT NOT NULL DEFAULT 'Engineering',
        experience_band   TEXT NOT NULL,
        employment_type   TEXT NOT NULL DEFAULT 'Onsite',
        locations         TEXT NOT NULL DEFAULT '["coimbatore","bangalore"]',
        responsibilities  TEXT NOT NULL DEFAULT '[]',
        requirements      TEXT NOT NULL DEFAULT '[]',
        active            BOOLEAN NOT NULL DEFAULT TRUE,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;

    await client`
      CREATE TABLE IF NOT EXISTS applications (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        job_id            UUID NOT NULL,
        job_title         TEXT NOT NULL,
        full_name         TEXT NOT NULL,
        email             TEXT NOT NULL,
        phone             TEXT NOT NULL,
        years_experience  TEXT NOT NULL,
        current_location  TEXT NOT NULL,
        cover_letter      TEXT NOT NULL DEFAULT '',
        resume_filename   TEXT NOT NULL,
        resume_data       TEXT NOT NULL,
        status            TEXT NOT NULL DEFAULT 'new',
        applied_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;

    // General (speculative) applications: no linked job, preferred lab location.
    // Idempotent so it upgrades tables created before these columns existed.
    await client`ALTER TABLE applications ALTER COLUMN job_id DROP NOT NULL`;
    await client`ALTER TABLE applications ADD COLUMN IF NOT EXISTS preferred_location TEXT`;
    // Cached AI results (note summary + resume match) so they persist across visits.
    await client`ALTER TABLE applications ADD COLUMN IF NOT EXISTS ai_summary TEXT`;
    await client`ALTER TABLE applications ADD COLUMN IF NOT EXISTS ai_summary_at TIMESTAMPTZ`;
    await client`ALTER TABLE applications ADD COLUMN IF NOT EXISTS ai_match TEXT`;
    await client`ALTER TABLE applications ADD COLUMN IF NOT EXISTS ai_match_at TIMESTAMPTZ`;

    await client`
      CREATE TABLE IF NOT EXISTS admins (
        id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name           TEXT NOT NULL,
        email          TEXT NOT NULL UNIQUE,
        password_hash  TEXT NOT NULL,
        role           TEXT NOT NULL DEFAULT 'admin',
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_by     UUID
      )
    `;
    await client`
      ALTER TABLE admins ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE
    `;
    await client`ALTER TABLE admins ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ`;
    await client`ALTER TABLE admins ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ`;
    await client`ALTER TABLE admins ADD COLUMN IF NOT EXISTS login_count INTEGER NOT NULL DEFAULT 0`;

    await client`
      CREATE TABLE IF NOT EXISTS login_attempts (
        key           TEXT PRIMARY KEY,
        failures      INTEGER NOT NULL DEFAULT 0,
        window_start  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        locked_until  TIMESTAMPTZ
      )
    `;

    // One-time password-reset links (token stored as a hash). New table only —
    // nothing existing is altered, so this is safe on the live database.
    await client`
      CREATE TABLE IF NOT EXISTS password_resets (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        admin_id    UUID NOT NULL,
        token_hash  TEXT NOT NULL UNIQUE,
        expires_at  TIMESTAMPTZ NOT NULL,
        used_at     TIMESTAMPTZ,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;

    // Append-only notes on applications — collaborative, no locking.
    await client`
      CREATE TABLE IF NOT EXISTS application_notes (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        application_id  UUID NOT NULL,
        admin_id        UUID NOT NULL,
        admin_name      TEXT NOT NULL,
        note            TEXT NOT NULL,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;

    // Seed superadmin if not already present
    const superEmail = process.env["CAREERS_SUPERADMIN_EMAIL"];
    const superPassword = process.env["CAREERS_SUPERADMIN_PASSWORD"];

    if (superEmail && superPassword) {
      const existing = await client`
        SELECT id FROM admins WHERE email = ${superEmail} LIMIT 1
      `;
      if (existing.length === 0) {
        const passwordHash = await hashPassword(superPassword);
        await client`
          INSERT INTO admins (name, email, password_hash, role)
          VALUES ('Super Admin', ${superEmail}, ${passwordHash}, 'superadmin')
        `;
        console.log(`[careers] Superadmin seeded: ${superEmail}`);
      }
    }

    console.log("[careers] DB initialised successfully");
  } finally {
    await client.end();
  }
}

let _initPromise: Promise<void> | null = null;

/**
 * Runs initDb() once per server process. Admin requests call this before
 * querying, so a session cookie issued before a deploy can't hit a column the
 * new code expects but the database doesn't have yet.
 */
export function ensureDb(): Promise<void> {
  if (!_initPromise) {
    _initPromise = initDb().catch((err) => {
      _initPromise = null; // allow a retry on the next request
      throw err;
    });
  }
  return _initPromise;
}
