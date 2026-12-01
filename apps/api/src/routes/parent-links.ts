/**
 * Parent links (the front end's docs/backend-request-parent-links.md, 30 Nov 2026): a link made for
 * one child, for schools with no parent email or phone on file. The school hands it over (WhatsApp,
 * in person, a printed slip); whoever opens it sets up a parent account that follows the child.
 *
 * Owners and admins:
 *   GET    /v1/parent-links                  the Parent links page: children, parent-app access, links
 *   POST   /v1/parent-links                  { studentIds } → a new link per child (replaces the old)
 * No session (rate-limited by address):
 *   GET    /v1/parent-links/{token}          what the parent sees first: school, child, class, guardian
 *   POST   /v1/parent-links/{token}/accept   { fullName, email, phone?, password }: account, signed in
 * A parent signed in here:
 *   POST   /v1/parent-links/{token}/accept   with no fields: adds this child to their account
 *
 * A link works once and lasts LINK_DAYS. Its token is an HMAC of the row's id under AUTH_SECRET, so
 * the page can show a child's unused link again without the token being stored; only its hash is
 * kept, for lookup. (Rotating AUTH_SECRET retires every unused link.) The child's guardian is their
 * primary guardian record: the new account takes it over unless someone already uses the parent app
 * with it, in which case the parent gets a guardian record of their own for the child.
 */
import { fullName as nameOf, normaliseNigerianPhone } from "@brillianda/core";
import { hashPassword } from "@brillianda/auth";
import {
  and,
  asc,
  auditLog,
  desc,
  eq,
  gt,
  guardians,
  inArray,
  invitations,
  isNull,
  parentJoinLinks,
  parentLinks,
  schoolMembers,
  studentGuardians,
  students,
  users,
  withSchool,
  type Tx,
} from "@brillianda/db";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { EmailSchema, PasswordSchema, startSession } from "../auth-helpers.js";
import type { AppEnv } from "../context.js";
import { parentAccessOf } from "../lib/attendance.js";
import { ApiError, problemContent } from "../lib/errors.js";
import { RATE_RULES } from "../lib/rate-limit.js";
import type { ResolvedSchool } from "../lib/school-directory.js";
import { schoolUrl } from "../lib/urls.js";
import { enforceRateLimit, requireSchool, schoolRoute, type Role } from "../school-route.js";
import { armOptions } from "./classes.js";

export const parentLinkRoutes = new OpenAPIHono<AppEnv>();

/** How long a link works. */
export const LINK_DAYS = 30;
const DAY_MS = 86_400_000;
const ADMINS: readonly Role[] = ["owner", "admin"];
const SECTION = z.enum(["preschool", "primary", "junior", "senior"]);
const ok = <T extends z.ZodTypeAny>(description: string, schema: T) => ({ description, content: { "application/json": { schema } } });
const errors = { 401: problemContent("Not signed in to this school"), 403: problemContent("Owners and admins only") } as const;

// ——— Tokens ———

/** The link's token: derived from its id, never stored. */
const tokenOf = (c: Context<AppEnv>, linkId: string) => Buffer.from(c.get("deps").secret.hash("parent-link", linkId), "hex").toString("base64url");
const lookupHash = (c: Context<AppEnv>, token: string) => c.get("deps").secret.hash("parent-link-lookup", token);
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

function linkUrl(c: Context<AppEnv>, school: ResolvedSchool, linkId: string): string {
  return schoolUrl(c.get("deps").config, school.subdomain, `/parent-link/${tokenOf(c, linkId)}`);
}

type LinkState = "open" | "used" | "expired" | "invalid";
const stateOf = (l: { usedAt: Date | null; revokedAt: Date | null; expiresAt: Date }, now = new Date()): LinkState =>
  l.usedAt ? "used" : l.revokedAt ? "invalid" : l.expiresAt <= now ? "expired" : "open";

/** The link a token names (any state), with its child; undefined for an unknown token. */
async function findLink(tx: Tx, c: Context<AppEnv>, token: string) {
  if (!TOKEN.test(token)) return undefined;
  const [row] = await tx
    .select({ link: parentJoinLinks, student: students })
    .from(parentJoinLinks)
    .innerJoin(students, and(eq(students.schoolId, parentJoinLinks.schoolId), eq(students.id, parentJoinLinks.studentId)))
    .where(eq(parentJoinLinks.tokenHash, lookupHash(c, token)))
    .limit(1);
  if (!row || row.student.deletedAt) return undefined;
  return row;
}

// ——— A child's guardian ———

/** Each child's guardian record: the primary contact first, then the oldest. */
async function guardianOfChildren(tx: Tx, studentIds: string[]): Promise<Map<string, { id: string; name: string }>> {
  const out = new Map<string, { id: string; name: string }>();
  if (!studentIds.length) return out;
  const rows = await tx
    .select({ studentId: studentGuardians.studentId, id: guardians.id, name: guardians.fullName })
    .from(studentGuardians)
    .innerJoin(guardians, and(eq(guardians.schoolId, studentGuardians.schoolId), eq(guardians.id, studentGuardians.guardianId)))
    .where(inArray(studentGuardians.studentId, studentIds))
    .orderBy(desc(studentGuardians.primaryContact), asc(studentGuardians.createdAt), asc(studentGuardians.id));
  for (const r of rows) if (!out.has(r.studentId)) out.set(r.studentId, { id: r.id, name: r.name });
  return out;
}

const LinkOut = z.object({ url: z.string().url(), expiresAt: z.number().int().openapi({ description: "Milliseconds since 1970" }) });

// ——— The Parent links page ———

const PageSchema = z
  .object({
    schoolName: z.string(),
    arms: z.array(z.object({ id: z.string().uuid(), label: z.string(), section: SECTION })),
    students: z.array(
      z.object({
        studentId: z.string().uuid(),
        fullName: z.string(),
        admissionNo: z.string(),
        armId: z.string().uuid(),
        armLabel: z.string(),
        section: SECTION.optional(),
        guardianName: z.string().nullable(),
        access: z.enum(["none", "invited", "active"]).openapi({ description: "Whether the child's guardian uses the parent app; none without a guardian" }),
        link: LinkOut.nullable().openapi({ description: "The child's unused link, if one was made" }),
      }),
    ),
  })
  .openapi("ParentLinksPage");

parentLinkRoutes.openapi(
  createRoute({
    method: "get",
    path: "/v1/parent-links",
    tags: ["parents"],
    summary: "The Parent links page: current students, their guardian's parent-app access, and each child's unused link",
    responses: { 200: ok("The page", PageSchema), ...errors },
  }),
  async (c) => {
    const data = await schoolRoute(c, { roles: ADMINS }, async ({ tx, school }) => {
      const allArms = await armOptions(tx, { all: true });
      const byArm = new Map(allArms.map((a) => [a.id, a]));
      const kids = await tx
        .select()
        .from(students)
        .where(and(isNull(students.deletedAt), eq(students.status, "active")))
        .orderBy(asc(students.lastName), asc(students.firstName));
      const guardianOf = await guardianOfChildren(tx, kids.map((s) => s.id));
      const access = await parentAccessOf(tx, [...new Set([...guardianOf.values()].map((g) => g.id))]);
      const now = new Date();
      const open = await tx
        .select({ id: parentJoinLinks.id, studentId: parentJoinLinks.studentId, expiresAt: parentJoinLinks.expiresAt })
        .from(parentJoinLinks)
        .where(and(isNull(parentJoinLinks.usedAt), isNull(parentJoinLinks.revokedAt), gt(parentJoinLinks.expiresAt, now)));
      const linkOf = new Map(open.map((l) => [l.studentId, l]));
      return {
        schoolName: school.name,
        arms: (await armOptions(tx)).map((a) => ({ id: a.id, label: a.label, section: a.section })),
        students: kids
          .map((s) => {
            const arm = byArm.get(s.classArmId);
            const g = guardianOf.get(s.id);
            const l = linkOf.get(s.id);
            return {
              studentId: s.id,
              fullName: nameOf(s),
              admissionNo: s.admissionNumber,
              armId: s.classArmId,
              armLabel: arm?.label ?? "No class",
              ...(arm ? { section: arm.section } : {}),
              guardianName: g?.name ?? null,
              access: g ? (access.get(g.id) ?? "none") : ("none" as const),
              link: l ? { url: linkUrl(c, school, l.id), expiresAt: l.expiresAt.getTime() } : null,
            };
          })
          .sort((a, b) => a.fullName.localeCompare(b.fullName)),
      };
    });
    return c.json(data, 200);
  },
);

parentLinkRoutes.openapi(
  createRoute({
    method: "post",
    path: "/v1/parent-links",
    tags: ["parents"],
    summary: `Make a link for each child (up to 200), lasting ${LINK_DAYS} days. A new link replaces the child's unused one. Children whose guardian already uses the parent app, and unknown or former students, are left out`,
    request: {
      body: {
        content: { "application/json": { schema: z.object({ studentIds: z.array(z.string().uuid("Invalid id")).min(1, "Choose at least one child").max(200, "Make at most 200 links at a time") }).openapi("MakeParentLinks") } },
        required: true,
      },
    },
    responses: { 200: ok("Made", z.object({ links: z.array(LinkOut.extend({ studentId: z.string().uuid() })) }).openapi("MadeParentLinks")), 422: problemContent("e.g. #/studentIds"), ...errors },
  }),
  async (c) => {
    const ids = [...new Set(c.req.valid("json").studentIds)];
    const data = await schoolRoute(c, { roles: ADMINS }, async ({ tx, school, auth, audit }) => {
      const kids = await tx
        .select({ id: students.id })
        .from(students)
        .where(and(inArray(students.id, ids), isNull(students.deletedAt), eq(students.status, "active")));
      const guardianOf = await guardianOfChildren(tx, kids.map((k) => k.id));
      const access = await parentAccessOf(tx, [...new Set([...guardianOf.values()].map((g) => g.id))]);
      const eligible = kids.filter((k) => {
        const g = guardianOf.get(k.id);
        return !g || access.get(g.id) !== "active";
      });
      if (!eligible.length) return { links: [] };
      const now = new Date();
      const studentIds = eligible.map((k) => k.id);
      await tx
        .update(parentJoinLinks)
        .set({ revokedAt: now, updatedBy: auth.user.id, updatedAt: now })
        .where(and(inArray(parentJoinLinks.studentId, studentIds), isNull(parentJoinLinks.usedAt), isNull(parentJoinLinks.revokedAt)));
      const expiresAt = new Date(now.getTime() + LINK_DAYS * DAY_MS);
      const links = [];
      for (const studentId of studentIds) {
        const id = crypto.randomUUID();
        await tx.insert(parentJoinLinks).values({ id, schoolId: school.id, studentId, tokenHash: lookupHash(c, tokenOf(c, id)), expiresAt, createdBy: auth.user.id, updatedBy: auth.user.id });
        links.push({ studentId, url: linkUrl(c, school, id), expiresAt: expiresAt.getTime() });
      }
      audit({
        action: "parent_link.made",
        entity: "school",
        entityId: school.id,
        changes: { students: studentIds.length },
        summary: `Made parent links for ${links.length} ${links.length === 1 ? "child" : "children"}`,
      });
      return { links };
    });
    return c.json(data, 200);
  },
);

// ——— What the parent sees ———

const TokenParam = z.object({ token: z.string().max(200) });

parentLinkRoutes.openapi(
  createRoute({
    method: "get",
    path: "/v1/parent-links/{token}",
    tags: ["parents"],
    summary: "(No session) What a parent sees before setting up: the school, the child's name and class, and the guardian's name. Nothing else, since links get forwarded",
    request: { params: TokenParam },
    responses: {
      200: ok(
        "The link",
        z
          .object({ status: z.enum(["open", "used", "expired", "invalid"]), schoolName: z.string(), childName: z.string(), className: z.string(), guardianName: z.string().nullable() })
          .openapi("ParentLinkPreview"),
      ),
      404: problemContent("No active school here"),
      429: problemContent("rate_limited"),
    },
  }),
  async (c) => {
    const school = await requireSchool(c);
    await enforceRateLimit(c, RATE_RULES.parentLinkPerIp, c.get("clientIp") ?? "unknown");
    const { token } = c.req.valid("param");
    const data = await withSchool(c.get("deps").db, school.id, async (tx) => {
      const found = await findLink(tx, c, token);
      if (!found) return { status: "invalid" as const, schoolName: school.name, childName: "", className: "", guardianName: null };
      const arm = (await armOptions(tx, { all: true })).find((a) => a.id === found.student.classArmId);
      const guardian = (await guardianOfChildren(tx, [found.student.id])).get(found.student.id);
      return { status: stateOf(found.link), schoolName: school.name, childName: nameOf(found.student), className: arm?.label ?? "", guardianName: guardian?.name ?? null };
    });
    return c.json(data, 200);
  },
);

const AcceptSchema = z
  .object({
    fullName: z.string().trim().min(2, "Enter your full name").max(120, "Use at most 120 characters").transform((v) => v.replace(/\s+/g, " ")).optional(),
    email: EmailSchema.optional(),
    phone: z
      .string()
      .trim()
      .max(30)
      .refine((v) => v === "" || normaliseNigerianPhone(v) !== null, "Enter a Nigerian number, e.g. 0803 000 0001")
      .optional(),
    password: PasswordSchema.optional(),
  })
  .openapi("AcceptParentLink");

/** The link, open, for the child; throws link_invalid otherwise. */
async function openLink(tx: Tx, c: Context<AppEnv>, token: string) {
  const found = await findLink(tx, c, token);
  if (!found || stateOf(found.link) !== "open") throw new ApiError("link_invalid", "This link can’t be used any more. Ask the school for a new one.");
  return found;
}

/** Marks the link used; throws if it was used or replaced a moment ago. */
async function useLink(tx: Tx, linkId: string, userId: string) {
  const used = await tx
    .update(parentJoinLinks)
    .set({ usedAt: new Date(), usedBy: userId, updatedBy: userId, updatedAt: new Date() })
    .where(and(eq(parentJoinLinks.id, linkId), isNull(parentJoinLinks.usedAt), isNull(parentJoinLinks.revokedAt)))
    .returning({ id: parentJoinLinks.id });
  if (!used.length) throw new ApiError("link_invalid", "This link was just used or replaced. Ask the school for a new one.");
}

/**
 * Attaches the child to the account: the child's guardian record if nobody uses the parent app with
 * it (filling in the email, and the phone if given), else `own` (the parent's own guardian record,
 * made from what they typed when they have none).
 */
async function attachChild(
  tx: Tx,
  schoolId: string,
  userId: string,
  studentId: string,
  own: { id: string } | { fullName: string; email: string; phone: string | null },
): Promise<void> {
  const current = (await guardianOfChildren(tx, [studentId])).get(studentId);
  const free = current && (await parentAccessOf(tx, [current.id])).get(current.id) !== "active";
  if (current && free) {
    if ("email" in own) {
      await tx.update(guardians).set({ email: own.email, ...(own.phone ? { phone: own.phone } : {}), updatedBy: userId, updatedAt: new Date() }).where(eq(guardians.id, current.id));
    }
    // Their email invitation, if any, has done its job.
    await tx
      .update(invitations)
      .set({ revokedAt: new Date(), updatedBy: userId })
      .where(and(eq(invitations.guardianId, current.id), eq(invitations.role, "parent"), isNull(invitations.acceptedAt), isNull(invitations.revokedAt)));
    await tx.insert(parentLinks).values({ schoolId, guardianId: current.id, userId, createdBy: userId, updatedBy: userId }).onConflictDoNothing();
    return;
  }
  let guardianId: string;
  if ("id" in own) guardianId = own.id;
  else {
    const [made] = await tx
      .insert(guardians)
      .values({ schoolId, fullName: own.fullName, email: own.email, phone: own.phone, createdBy: userId, updatedBy: userId })
      .returning({ id: guardians.id });
    guardianId = made!.id;
    await tx.insert(parentLinks).values({ schoolId, guardianId, userId, createdBy: userId, updatedBy: userId });
  }
  await tx
    .insert(studentGuardians)
    .values({ schoolId, studentId, guardianId, primaryContact: !current, createdBy: userId, updatedBy: userId })
    .onConflictDoNothing({ target: [studentGuardians.schoolId, studentGuardians.studentId, studentGuardians.guardianId] });
}

parentLinkRoutes.openapi(
  createRoute({
    method: "post",
    path: "/v1/parent-links/{token}/accept",
    tags: ["parents"],
    summary:
      "(No session) { fullName, email, phone?, password }: make the parent's account, attach it to the child, sign in. Or, signed in as a parent here, no fields: add this child to the account",
    request: { params: TokenParam, body: { content: { "application/json": { schema: AcceptSchema } }, required: false } },
    responses: {
      204: { description: "Joined (signed in) or the child added" },
      401: problemContent("No fields and not signed in as a parent here"),
      403: problemContent("Signed in here, but not as a parent"),
      404: problemContent("No active school here"),
      409: problemContent("conflict: the email already has an account (#/email)"),
      410: problemContent("link_invalid: used, expired, replaced or unknown"),
      422: problemContent("A field needs fixing, e.g. #/phone"),
      429: problemContent("rate_limited"),
    },
  }),
  async (c) => {
    const school = await requireSchool(c);
    await enforceRateLimit(c, RATE_RULES.parentLinkPerIp, c.get("clientIp") ?? "unknown");
    const { token } = c.req.valid("param");
    const body = (c.req.valid("json") as z.infer<typeof AcceptSchema> | undefined) ?? {};

    // A second child for a parent who is signed in here.
    if (!body.fullName && !body.email && !body.password) {
      await schoolRoute(c, { roles: ["parent"] }, async ({ tx, auth, audit }) => {
        const { link, student } = await openLink(tx, c, token);
        const [mine] = await tx.select({ guardianId: parentLinks.guardianId }).from(parentLinks).where(eq(parentLinks.userId, auth.user.id)).orderBy(asc(parentLinks.createdAt)).limit(1);
        if (!mine) throw new ApiError("forbidden", "This account doesn’t follow a family here yet.");
        await attachChild(tx, school.id, auth.user.id, student.id, { id: mine.guardianId });
        await useLink(tx, link.id, auth.user.id);
        audit({ action: "parent_link.child_added", entity: "student", entityId: student.id, changes: { linkId: link.id }, summary: `Added ${nameOf(student)} to their parent account` });
      });
      return c.body(null, 204);
    }

    const missing = [
      ...(body.fullName ? [] : [{ pointer: "#/fullName", detail: "Enter your full name", code: "required" }]),
      ...(body.email ? [] : [{ pointer: "#/email", detail: "Enter your email address", code: "required" }]),
      ...(body.password ? [] : [{ pointer: "#/password", detail: "Choose a password of at least 8 characters", code: "required" }]),
    ];
    if (missing.length) throw new ApiError("validation_failed", "Please fill in your name, email and password.", { extensions: { errors: missing } });
    const email = body.email!;
    const phone = body.phone ? normaliseNigerianPhone(body.phone) : null;
    const passwordHash = await hashPassword(body.password!);

    await withSchool(c.get("deps").db, school.id, async (tx) => {
      const { link, student } = await openLink(tx, c, token);
      const [taken] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
      if (taken) {
        throw new ApiError("conflict", "That email already has a Brillianda account. Sign in with it, then open this link again.", {
          extensions: { errors: [{ pointer: "#/email", detail: "That email already has an account", code: "taken" }] },
        });
      }
      // The email isn't verified: nobody sent it anything. Signing in by magic link verifies it later.
      const [user] = await tx.insert(users).values({ email, fullName: body.fullName!, passwordHash }).returning({ id: users.id });
      const [member] = await tx.insert(schoolMembers).values({ schoolId: school.id, userId: user!.id, role: "parent", createdBy: user!.id, updatedBy: user!.id }).returning({ id: schoolMembers.id });
      await attachChild(tx, school.id, user!.id, student.id, { fullName: body.fullName!, email, phone });
      await useLink(tx, link.id, user!.id);
      await tx.insert(auditLog).values({
        schoolId: school.id,
        actorUserId: user!.id,
        action: "member.joined",
        summary: "Joined the parent app",
        entity: "school_member",
        entityId: member!.id,
        changes: { email, role: "parent", parentLinkId: link.id },
        ip: c.get("clientIp"),
        userAgent: c.get("userAgent"),
      });
      await startSession(c, tx, school, user!.id, "parent_link");
    });
    return c.body(null, 204);
  },
);

/** Cancels the unused links of a guardian's children (when their access ends). */
export async function revokeLinksOfGuardian(tx: Tx, guardianId: string, actorId: string): Promise<void> {
  const kids = (await tx.select({ id: studentGuardians.studentId }).from(studentGuardians).where(eq(studentGuardians.guardianId, guardianId))).map((k) => k.id);
  if (!kids.length) return;
  await tx
    .update(parentJoinLinks)
    .set({ revokedAt: new Date(), updatedBy: actorId, updatedAt: new Date() })
    .where(and(inArray(parentJoinLinks.studentId, kids), isNull(parentJoinLinks.usedAt), isNull(parentJoinLinks.revokedAt)));
}
