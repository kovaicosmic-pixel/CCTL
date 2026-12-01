/**
 * careersAuth.ts — Admin authentication for the careers system.
 *
 * Flow:
 *   1. Admin submits email + password to `loginAdmin`
 *   2. Server verifies password, signs a JWT, sets it as an httpOnly cookie
 *   3. Every subsequent admin server function calls `requireAdminSession`
 *      (careersSession.ts) to validate the cookie before doing anything
 *   4. `logoutAdmin` clears the cookie
 */

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { Resend } from "resend";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { db, admins, passwordResets, verifyPassword, hashPassword, ensureDb } from "./db";
import { buildPasswordResetEmail, senderWithName } from "./careerEmails";
import { EMAIL_LOGO_ATTACHMENT } from "./emailLogo";
import {
  RESET_MAX_BAD_TOKENS_PER_IP,
  RESET_MAX_PER_EMAIL,
  RESET_MAX_PER_IP,
  RESET_TOKEN_MINUTES,
  assertResetNotLocked,
  generateResetToken,
  hashResetToken,
  resetBaseUrl,
} from "./passwordReset";
import {
  COOKIE_MAX_AGE,
  COOKIE_NAME,
  getAdminSessionFromCookie,
  signToken,
  toSession,
} from "./careersSession";
import {
  LOCK_MINUTES,
  MAX_ACCOUNT_FAILURES,
  MAX_IP_FAILURES,
  assertNotLocked,
  clearFailures,
  clientIp,
  dummyPasswordHash,
  lockedMessage,
  recordFailure,
} from "./loginThrottle";

// Browser code imports the session *type* from here; the helpers themselves
// live in careersSession.ts so they never end up in the client bundle.
export type { AdminSession } from "./careersSession";

// ─── Server functions ─────────────────────────────────────────────────────────

const loginSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(200),
});

export const loginAdmin = createServerFn({ method: "POST" })
  .validator((data: unknown) => loginSchema.parse(data))
  .handler(async ({ data }) => {
    // Ensure DB + superadmin are initialised on first login attempt
    await ensureDb();

    const email = data.email.toLowerCase();
    const accountKey = `login:email:${email}`;
    const ip = await clientIp();
    const ipKey = ip ? `login:ip:${ip}` : null;

    // Locked accounts / networks don't even get a password check
    await assertNotLocked(ipKey ? [accountKey, ipKey] : [accountKey]);

    const [admin] = await db().select().from(admins).where(eq(admins.email, email)).limit(1);

    // Unknown emails still pay for a full hash check, so response time doesn't
    // reveal which addresses have accounts
    const valid = admin
      ? await verifyPassword(data.password, admin.passwordHash)
      : (await verifyPassword(data.password, await dummyPasswordHash()), false);

    if (!admin || !valid) {
      const [accountFailures] = await Promise.all([
        recordFailure(accountKey, MAX_ACCOUNT_FAILURES),
        ipKey ? recordFailure(ipKey, MAX_IP_FAILURES) : Promise.resolve(0),
      ]);
      const left = MAX_ACCOUNT_FAILURES - accountFailures;
      if (left <= 0) throw new Error(lockedMessage(LOCK_MINUTES));
      if (left <= 2) {
        throw new Error(
          `Invalid email or password. ${left} attempt${left === 1 ? "" : "s"} left before sign-in is locked for ${LOCK_MINUTES} minutes.`,
        );
      }
      throw new Error("Invalid email or password");
    }

    await clearFailures(accountKey);
    await db()
      .update(admins)
      .set({ lastLoginAt: new Date(), lastActiveAt: new Date(), loginCount: sql`${admins.loginCount} + 1` })
      .where(eq(admins.id, admin.id));

    const session = toSession(admin);

    const token = await signToken(session);

    const { setCookie } = await import("@tanstack/react-start/server");
    setCookie(COOKIE_NAME, token, {
      httpOnly: true,
      secure: process.env["NODE_ENV"] === "production",
      sameSite: "lax",
      maxAge: COOKIE_MAX_AGE,
      path: "/",
    });

    return { ok: true as const, session };
  });

export const logoutAdmin = createServerFn({ method: "POST" }).handler(async () => {
  const { deleteCookie } = await import("@tanstack/react-start/server");
  deleteCookie(COOKIE_NAME, { path: "/" });
  return { ok: true as const };
});

export const getSession = createServerFn({ method: "GET" }).handler(async () => {
  const session = await getAdminSessionFromCookie();
  return { session };
});

export const changePassword = createServerFn({ method: "POST" })
  .validator(
    (data: unknown) =>
      z
        .object({
          currentPassword: z.string().min(1),
          newPassword: z.string().min(8).max(200),
        })
        .parse(data),
  )
  .handler(async ({ data }) => {
    // Not requireAdminSession(): admins on a temporary password must reach this
    const session = await getAdminSessionFromCookie();
    if (!session) throw new Error("Unauthorized: no valid admin session");

    const result = await db()
      .select()
      .from(admins)
      .where(eq(admins.id, session.id))
      .limit(1);

    const admin = result[0];
    if (!admin) throw new Error("Admin not found");

    // Same brute-force protection for guessing the current password
    const pwKey = `pwchange:admin:${session.id}`;
    await assertNotLocked([pwKey]);
    const valid = await verifyPassword(data.currentPassword, admin.passwordHash);
    if (!valid) {
      const failures = await recordFailure(pwKey, MAX_ACCOUNT_FAILURES);
      if (failures >= MAX_ACCOUNT_FAILURES) throw new Error(lockedMessage(LOCK_MINUTES));
      throw new Error("Current password is incorrect");
    }
    await clearFailures(pwKey);

    if (data.newPassword === data.currentPassword) {
      throw new Error("Your new password must be different from the current one.");
    }

    const newHash = await hashPassword(data.newPassword);

    await db()
      .update(admins)
      .set({ passwordHash: newHash, mustChangePassword: false })
      .where(eq(admins.id, session.id));

    return { ok: true as const, session: { ...session, mustChangePassword: false } };
  });

// ─── Forgot password ──────────────────────────────────────────────────────────

const INVALID_LINK_MESSAGE =
  "This reset link is invalid or has expired. Please request a new one.";

/**
 * Step 1 — "Forgot password?". Emails a one-time link if the address belongs to
 * an admin.
 *
 * The response is identical whether or not the email has an account, so this
 * can't be used to discover which addresses are admins. Requests are rate
 * limited per email and per network, counted for unknown emails too.
 */
export const requestPasswordReset = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z.object({ email: z.string().trim().email().max(320) }).parse(data),
  )
  .handler(async ({ data }) => {
    await ensureDb();

    const email = data.email.toLowerCase();
    const ip = await clientIp();
    const emailKey = `reset:email:${email}`;
    const ipKey = ip ? `reset:ip:${ip}` : null;

    await assertResetNotLocked(
      ipKey ? [emailKey, ipKey] : [emailKey],
      "Too many reset requests. Please wait 15 minutes and try again.",
    );
    await Promise.all([
      recordFailure(emailKey, RESET_MAX_PER_EMAIL),
      ipKey ? recordFailure(ipKey, RESET_MAX_PER_IP) : Promise.resolve(0),
    ]);

    const [admin] = await db()
      .select({ id: admins.id, name: admins.name, email: admins.email })
      .from(admins)
      .where(eq(admins.email, email))
      .limit(1);

    if (admin) {
      const token = generateResetToken();
      const tokenHash = await hashResetToken(token);

      // Only the newest link works: drop any earlier unused ones, plus old rows
      await db()
        .delete(passwordResets)
        .where(and(eq(passwordResets.adminId, admin.id), isNull(passwordResets.usedAt)));
      await db()
        .delete(passwordResets)
        .where(lt(passwordResets.expiresAt, sql`now() - interval '1 day'`));
      await db()
        .insert(passwordResets)
        .values({
          adminId: admin.id,
          tokenHash,
          expiresAt: new Date(Date.now() + RESET_TOKEN_MINUTES * 60_000),
        });

      const apiKey = process.env["RESEND_API_KEY"];
      const fromAddress = process.env["CONTACT_FROM_EMAIL"];
      if (!apiKey || !fromAddress) {
        console.error(
          "requestPasswordReset: RESEND_API_KEY / CONTACT_FROM_EMAIL not set — reset email not sent.",
        );
      } else {
        const resetUrl = `${resetBaseUrl()}/careers/admin?reset=${token}`;
        const mail = buildPasswordResetEmail({
          name: admin.name,
          resetUrl,
          expiresMinutes: RESET_TOKEN_MINUTES,
        });
        // Not awaited on purpose: sending takes longer than the "no such account"
        // path, and a visible delay would reveal which emails are real.
        void new Resend(apiKey).emails
          .send({
            from: senderWithName(fromAddress),
            to: admin.email,
            subject: "Reset your CCTL careers portal password",
            html: mail.html,
            text: mail.text,
            attachments: [EMAIL_LOGO_ATTACHMENT],
          })
          .then(({ error }) => {
            if (error) console.error("requestPasswordReset: Resend error", error);
          })
          .catch((err) => console.error("requestPasswordReset: send failed", err));
      }
    }

    return { ok: true as const };
  });

/**
 * Step 2 — the admin opens the emailed link and chooses a new password.
 * The token is claimed atomically, so a link can never be used twice.
 */
export const resetPassword = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        token: z.string().min(1).max(200),
        newPassword: z.string().min(8).max(200),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    await ensureDb();

    const ip = await clientIp();
    const badTokenKey = ip ? `resetpw:ip:${ip}` : null;
    if (badTokenKey) {
      await assertResetNotLocked(
        [badTokenKey],
        "Too many attempts. Please wait 15 minutes and try again.",
      );
    }

    const tokenHash = await hashResetToken(data.token);
    // Hash the password first so the slow PBKDF2 step isn't inside the transaction
    const newHash = await hashPassword(data.newPassword);

    const adminId = await db().transaction(async (tx) => {
      // Claim the link: only succeeds if it exists, is unused and not expired
      const [claimed] = await tx
        .update(passwordResets)
        .set({ usedAt: new Date() })
        .where(
          and(
            eq(passwordResets.tokenHash, tokenHash),
            isNull(passwordResets.usedAt),
            gt(passwordResets.expiresAt, sql`now()`),
          ),
        )
        .returning({ adminId: passwordResets.adminId });
      if (!claimed) return null;

      await tx
        .update(admins)
        .set({ passwordHash: newHash, mustChangePassword: false })
        .where(eq(admins.id, claimed.adminId));
      // Spent — remove every link for this admin
      await tx.delete(passwordResets).where(eq(passwordResets.adminId, claimed.adminId));
      return claimed.adminId;
    });

    if (!adminId) {
      if (badTokenKey) await recordFailure(badTokenKey, RESET_MAX_BAD_TOKENS_PER_IP);
      throw new Error(INVALID_LINK_MESSAGE);
    }

    // They may have been locked out by failed sign-ins before resetting
    const [admin] = await db()
      .select({ email: admins.email })
      .from(admins)
      .where(eq(admins.id, adminId))
      .limit(1);
    if (admin) await clearFailures(`login:email:${admin.email}`);

    return { ok: true as const };
  });
