# Connecting the frontend

The frontend (Next.js, separate repo) serves `brillianda.com` and every `<school>.brillianda.com`.
Browsers never call this API directly. Each school host forwards `/api/*` to it, so cookies stay
pinned to that school's host.

```
Browser ── surebloom.brillianda.com/api/v1/me ──▶ Next.js proxy.ts ──▶ API /v1/me
                                                   adds x-forwarded-host: surebloom.brillianda.com
                                                   adds x-brillianda-proxy-secret: <secret>
```

## proxy.ts (Next.js 16) sketch

```ts
// src/proxy.ts
import { NextResponse, type NextRequest } from "next/server";

const API_URL = process.env.API_URL!;              // e.g. https://brillianda-api.internal
const PROXY_SECRET = process.env.API_PROXY_SECRET!; // same value as the API's PROXY_SHARED_SECRET

export function proxy(req: NextRequest) {
  if (req.nextUrl.pathname.startsWith("/api/")) {
    const target = new URL(req.nextUrl.pathname.replace(/^\/api/, "") + req.nextUrl.search, API_URL);
    const headers = new Headers(req.headers);
    // Never let the browser choose these.
    headers.delete("x-brillianda-proxy-secret");
    headers.set("x-forwarded-host", req.headers.get("host") ?? "");
    headers.set("x-forwarded-proto", req.nextUrl.protocol.replace(":", ""));
    headers.set("x-forwarded-for", req.headers.get("x-forwarded-for") ?? "");
    headers.set("x-brillianda-proxy-secret", PROXY_SECRET);
    return NextResponse.rewrite(target, { request: { headers } });
  }
  // ...subdomain → /s/[school] rewrite as in the plan
}
```

## Calling from Server Components / Server Actions

Server-side fetches go straight to `API_URL` with the same three headers, plus the incoming
`cookie` and `origin` (for POSTs) copied from the browser request. Forward any `set-cookie` from
the API response back to the browser.

## Contract

- `openapi.json` at this repo's root is the contract. Generate types with
  `npx openapi-typescript <path-to>/openapi.json -o src/lib/api/schema.d.ts` and call with `openapi-fetch`.
- Errors are RFC 9457 problem details (`application/problem+json`). Switch on `code`; the full
  list, with what the UI should do for each, is in `docs/api-conventions.md`.
  `validation_failed` carries `errors[]` with a JSON Pointer per field; `rate_limited` carries `Retry-After`.
- Every non-GET needs a same-origin `Origin` header. Browsers send it automatically.

## Errors, mapped to the frontend's ActionResult

Older notes in the frontend's `docs/data-contract.md` describe `{ error: { code, message, details[] } }`.
That shape is gone. Every error is a problem document:

```json
{
  "type": "https://brillianda.com/problems/validation-failed",
  "title": "Some fields need fixing",
  "status": 422,
  "detail": "…",
  "code": "validation_failed",
  "requestId": "…",
  "errors": [{ "pointer": "#/terms/1/startsOn", "code": "custom", "detail": "Starts after First Term ends" }]
}
```

To build `ActionResult`: `error` = `detail ?? title`; `fieldErrors` = each `errors[]` entry keyed by its
pointer without `#/` and with `/` → `.` (`#/terms/1/startsOn` → `terms.1.startsOn`, the same keys
as the frontend's `fieldErrorsOf`). Query-string problems carry `parameter` instead of `pointer`.

## Staging without school subdomains

Staging API: `https://api-rouge-nine-18.vercel.app` (`/docs` there is a live test page). Its
`PROXY_SHARED_SECRET` is shared privately, never in a repo or chat.

`*.vercel.app` can't give every school its own subdomain, so on staging the frontend's `proxy.ts`
addresses schools by path instead. For `/s/<school>/api/...` (or an `/api/...` call made from a
`/s/<school>/` page):

1. Check the browser's `Origin` is the frontend's own address (refuse otherwise).
2. Send `x-forwarded-host: <school>.<API ROOT_DOMAIN>` and `origin: https://<school>.<API ROOT_DOMAIN>`
   with the proxy secret. The API then treats the request exactly as if it came from that school's address.

With a real domain on staging (`*.staging.brillianda.com`) none of this is needed: forward the host as
in production. That is the better end state.

**Links in emails on staging.** With `FRONTEND_URL` set on the API (staging only), every link the
API builds points at your app in the path form: `FRONTEND_URL/s/<school>/auth/handover?token=…`,
`/s/<school>/auth/magic?token=…`, `/s/<school>/reset-password?token=…`, `/s/<school>/invite?token=…`,
and `FRONTEND_URL/s/<school>` for a school's home. `handoverUrl` and `school.url` from signup too.

**Reading emails on staging.** Resend only delivers to our own address until a domain is verified.
Every email the staging API sends is also kept for 7 days, and the flow never stops because the
provider refused. Read them with:

```
GET https://api-rouge-nine-18.vercel.app/v1/dev/outbox?to=you@example.com&limit=5
x-brillianda-outbox-key: <sent privately>
```

Each email comes with `code` (the 6-digit code, if any) and `links` pulled out. The route doesn't
exist in production.

**For testers, in a browser:** open
`https://api-rouge-nine-18.vercel.app/dev/outbox?key=<the key>` (add `&to=you@example.com` to filter).
It lists the last 20 emails with codes in large type and links you can click, and refreshes every 10
seconds. Bookmark it while testing.

## Pages the API's emails and responses link to

The API builds these links; the frontend must serve these paths on each school's address:

| Path (school address) | Reads | Calls |
|---|---|---|
| `/auth/handover?token=` | token | `POST /v1/auth/handover` → then go to Home (setup checklist) |
| `/auth/magic?token=` | token | `POST /v1/auth/magic-link/confirm` |
| `/reset-password?token=` | token | form → `POST /v1/auth/password-reset/confirm` |
| `/invite?token=` | token | `GET /v1/invitations/lookup` → if `existingAccount` just accept, else ask name + password → `POST /v1/invitations/accept` |

Signup lives on the main site (`brillianda.com/signup`): `POST /v1/signup/school` → `/owner` →
`/verify-email` → `/complete`, with `GET /v1/signup` to resume and `GET /v1/signup/subdomain-check`
while typing (debounce ~300 ms). The draft travels in an HttpOnly cookie; the frontend stores nothing.
`complete` returns `handoverUrl`: navigate the browser to it.

## Local development

- API: `pnpm dev` → `http://localhost:4000`, `ROOT_DOMAIN=localhost`, `PUBLIC_PROTOCOL=http`
- Frontend: `http://surebloom.localhost:3000` with `API_URL=http://localhost:4000` and the same proxy secret.
- Chrome resolves `*.localhost` without hosts-file changes.

## What changed for the frontend

**13 October 2026** (answers `docs/backend-asks.md` in the frontend repo)

- `POST /v1/signup/school` takes `sessionStart: { month, year }` (optional; defaults to September of
  the current session) and `GET /v1/signup` returns it under `school.sessionStart`.
  `levelsOffered` accepts any case (`PRIMARY` or `primary`); responses use lowercase.
- `POST /v1/signup/complete` also creates the school's first session, named `2026/2027` from
  `sessionStart.year`, with three suggested terms (the same dates as the frontend's
  `defaultTerms`), current and **unconfirmed**. The calendar endpoints that read and confirm it
  come next.
- `GET /v1/members` (owner and admins): `{ data: [{ userId, fullName, email, role, joinedAt }] }`,
  owner first. `DELETE /v1/members/{userId}` (owner only): 204; 403 for the owner or a non-owner
  caller; 404 if not a member here. The removed admin's sessions at this school end immediately.

**13 October 2026, later** (batch 5: Home and the calendar)

| Frontend function | Endpoint (school address, owner or admin) | Notes |
|---|---|---|
| `getSession` | `GET /v1/session` → `{ startYear, name, terms[{ name, startsOn, endsOn }], confirmed }` | Never null for a member: suggested dates when nothing is saved |
| `saveSession` | `PUT /v1/session` `{ startYear, terms }` → the same shape, `confirmed: true` | Same rules as `sessionSchema`; 422 pointers like `#/terms/1/startsOn`; 409 if another session already uses that year |
| `getSetupProgress` | `GET /v1/setup` → `{ items[{ id, done }], hidden }` | Ids in order: branding, calendar, classes, arms, subjects, students, admins |
| `hideChecklist` | `PUT /v1/setup/hidden` `{ hidden }` → 204 | |
| `getHomeSummary` | `GET /v1/home` → `{ students, classes, arms, subjects, admins, recent[{ id, at, who, what }] }` | `at` is ISO 8601 (the fake uses milliseconds: `Date.parse(at)`). Classes, arms, subjects and students are 0 until their endpoints ship |

`recent[].what` is a sentence written when the change happens, in the frontend's wording ("Set the
2026/2027 calendar", "Invited ada@x.ng as an admin", "Removed Bisi Ade as an admin"). Sign-ins
are recorded for security but never listed.

**13 October 2026, evening** (batch 6: classes and arms)

Shapes are the fake's `ClassStructure`, `ClassLevel`, `ArmName` and `ClassArm`. Owners and admins.

| Frontend function | Endpoint | Notes |
|---|---|---|
| `getClassStructure` | `GET /v1/classes` | `levelsOffered` is lowercase (`secondary`); upper-case it for `SchoolLevel`. `studentCount` is 0 until students ship |
| `setupClasses` | `POST /v1/classes/setup` (`classSetupSchema`) → 201 with the new structure | 409 if classes already exist |
| `addLevel` | `POST /v1/class-levels` `{ name, short, section }` → 201 `{ id }` | Goes at the end of its section, with the first arm |
| `renameLevel`, `setLevelArchived` | `PATCH /v1/class-levels/{id}` `{ name?, short?, archived? }` → 204 | |
| `removeLevel` | `DELETE /v1/class-levels/{id}` → 204 | 409 while it has students |
| `addArm` | `POST /v1/class-levels/{id}/arms` `{ armNameId }` or `{ name, code }` → 201 `{ id }` | |
| `renameArmName` | `PATCH /v1/arm-names/{id}` `{ name, code }` → 204 | Renames it in every class |
| `setArmDepartment`, `setArmArchived` | `PATCH /v1/arms/{id}` `{ department?, archived? }` → 204 | 409 for a department on a non-senior class |
| `removeArm` | `DELETE /v1/arms/{id}` → 204 | 409 with students, or for a class's only arm |
| `saveArmLayout` | `PUT /v1/arms/layout` (`armLayoutSchema`) → `{ summary }` | All or nothing; 409 when the screen is stale |

Name and code clashes are 422 with a pointer (`#/name`, `#/code`), so they land under the field.
Refusals that aren't about one field (has students, stale screen, already set up) are 409 with the
same sentence the fake returns in `detail`.

**14 October 2026** (the rest of v1: batches 7, 8, 9, branding, change history, trial requests)

Every v1 function in `docs/data-contract.md` now has an endpoint. All are on the school's address,
owners and admins, unless noted.

| Frontend function | Endpoint | Notes |
|---|---|---|
| `getSubjectsSetup` | `GET /v1/subjects` | The catalogue is served from here (the API holds the same 57 entries) |
| `addSubjects` | `POST /v1/subjects` `{ catalogueIds, custom[] }` → 201 `{ added }` | Catalogue subjects attach to their default classes; already-added ones are skipped |
| `renameSubject` | `PATCH /v1/subjects/{id}` `{ name, code }` | |
| `removeSubject` | `DELETE /v1/subjects/{id}` | |
| `setSubjectLink` | `PUT /v1/subjects/{id}/levels/{levelId}` `{ kind }` | `kind: null` unticks |
| `setSubjectDepartment` | `PUT /v1/subjects/{id}/department` `{ department }` | |
| `listStudents` | `GET /v1/students` | `gender` is lowercase (`male`, `female`); it's accepted in any case |
| `getStudent` | `GET /v1/students/{id}` | No `parentAccess` or `attendance` yet: those belong to the after-v1 parents and register work |
| `addStudent` / `updateStudent` | `POST /v1/students` → 201 `{ id, admissionNo, fullName }` / `PUT /v1/students/{id}` | Body is `studentSchema`'s fields |
| `moveStudents` | `POST /v1/students/move` `{ studentIds, armId }` → `{ moved }` | |
| `setStudentsStatus` | `POST /v1/students/status` `{ studentIds, status }` → `{ changed }` | |
| `deleteStudent` | `DELETE /v1/students/{id}` | Soft |
| `findGuardian` | `GET /v1/guardians?phone=` → `{ guardian: GuardianMatch \| null }` | |
| `getAdmissionSettings` / `setAdmissionFormat` | `GET` / `PUT /v1/admission-numbers` `{ pattern, digits }` | |
| `getImportSetup` | `GET /v1/imports/setup` | Batch `at` is ISO 8601 |
| `checkImport` | `POST /v1/imports/check` `{ rows, armId }` → `{ rows: CheckedRow[] }` | Same `checkRows` as yours; genders come back lowercase |
| `commitImport` | `POST /v1/imports` `{ rows, armId, update, fileName }` → 201 `ImportResult` | Up to 5,000 rows, 4 MB |
| `undoImport` | `POST /v1/imports/{id}/undo` → `{ removed }` | |
| `saveImportMapping` | `PUT /v1/imports/mapping` `{ mapping }` | |
| `listChanges` | `GET /v1/changes?who=&search=&from=&to=&studentId=&limit=` | `at` is ISO 8601 |
| history CSV | `GET /v1/changes/export?…` | Same filters; you can proxy it instead of building the CSV |
| `updateBranding` | `PATCH /v1/school/branding` `{ name, brandColor }` → `PublicSchool` | Owner only |
| `uploadLogo` | `PUT /v1/school/logo`, multipart, one file `logo` → `PublicSchool` | Owner only. PNG, JPEG or WebP, ≤ 300 KB, ≤ 512 px |
| `removeLogo` | `DELETE /v1/school/logo` → `PublicSchool` | Owner only |
| `requestTrial` | `POST /v1/trial-requests` (main site, no session) → 202 | Honeypot `website` accepted silently |

**Logos** are served from the school's own address: `logoUrl` is now a relative path,
`/api/v1/school/logo?v=…`, which your `proxy.ts` already forwards. No storage host is needed in your
Content Security Policy (`docs/decisions.md` #6).

**16 October 2026** (your "What the front end needs", section A)

- A1: emails no longer stop any flow on staging; read them from `GET /v1/dev/outbox` (above). Links
  in emails open your pages (`FRONTEND_URL`).
- A2: a test school, made by `pnpm --filter @brillianda/api seed:test-school`; logins sent privately.
- A3: production gets its own secret when production exists.
- A4: `/openapi.json` is generated from the code on every deploy, so it's always current. Changes are
  also listed here and sent as a note per deploy.

**16 October 2026, B1** (invitations carry a name)

- `POST /v1/invitations` accepts an optional `fullName` (2 to 120 characters; empty means none).
- `Invitation` (create and list) and `GET /v1/invitations/lookup` return `fullName`, or `null`.
- The invitation email greets the person by first name when one was given.
- `POST /v1/invitations/accept`: a new person may leave out `fullName` when the invitation has
  one; sending it still wins, so they can correct it.

**16 October 2026, later** (staging moves to `staging.brillianda.com`)

- Staging addresses become `staging.brillianda.com` (main site), `<school>.staging.brillianda.com`
  (each school) and `api.staging.brillianda.com` (the API).
- Once switched, the API sets `ROOT_DOMAIN=staging.brillianda.com` and drops `FRONTEND_URL`, so
  email links go to `https://<school>.staging.brillianda.com/…` instead of `/s/<school>/…`.
- Your proxy sends `x-forwarded-host` = the browser's real host (`greenfield.staging.brillianda.com`
  or `staging.brillianda.com`) — the same as production, just a different root.
- `/s/<school>/` and `?school=` keep working on staging for now.

**16 October 2026, C1 + B2** (teachers and the daily register)

A third role, `teacher`. `GET /v1/me` and `GET /v1/me/schools` return `role: "teacher"`; send
teachers to their own screens. **Every other existing endpoint answers 403 to a teacher.**

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `inviteTeacher` | `POST /v1/invitations` `{ email, fullName, role: "teacher" }` → 201 `Invitation` | owner, admin | Admins may invite teachers only. Inviting an email that has an open admin invite answers 409 to an admin. The email says "as a teacher". Lookup and accept work as for admins (`role` in the lookup is `teacher`) |
| `getTeachersPage` | `GET /v1/teachers` → `TeachersPage` | owner, admin | Active teachers by name, then open invites (`status: "invited"`, `id` = the invitation id, `invitedAt` in ms, `fullName` empty if none was given). Subject class `label` is `"Mathematics, JSS 1 Gold"`, as in your fake |
| `removeTeacher` | `DELETE /v1/teachers/{id}` → 204 | owner, admin | A user id removes the teacher (signed out at once, their classes freed, registers keep their name); an invitation id cancels the invite. 404 otherwise |
| `setFormTeacher` | `PUT /v1/arms/{armId}/form-teacher` `{ userId \| null }` → 204 | owner, admin | One per class; replaces the last. 422 `#/userId` if not a teacher here |
| `setSubjectClasses` | `PUT /v1/teachers/{id}/subject-classes` `[{ armId, subjectId }]` → 204 | owner, admin | The whole list; a class taken here leaves its last teacher. 409 if a class or subject is gone |
| `getRegister` | `GET /v1/arms/{armId}/register?date=` → `Register` | owner, admin, that class's form teacher | Default day: the latest school day. `taken.at` / `updatedAt` in ms. Students: active ones, by surname. 403 for another teacher |
| `saveRegister` | `PUT /v1/arms/{armId}/register` `{ date, marks: [{ studentId, mark, note? }] }` → `{ present, absent }` | same | 422 `#/date` with your `registerDayProblem` wording; 422 `#/marks` if not every student is marked once; 409 if a student isn't in the class any more (reload). Late counts as present |
| `getTeacherHome` | `GET /v1/me/teaching` → `TeacherHome` | anyone on the staff | |
| `getSubjectClass` | `GET /v1/arms/{armId}/subjects/{subjectId}/students` → `SubjectClass` | that subject's teacher, owner, admin | 403 for another teacher |
| `getRegistersToday` | `GET /v1/registers/today` → `RegistersToday` | owner, admin | `total` counts classes with at least one active student |

Changed:

- `GET /v1/members` lists the owner and admins only; `DELETE /v1/members/{userId}` answers 404 for a
  teacher (use `DELETE /v1/teachers/{id}`).
- `GET /v1/invitations` lists open **admin** invitations only; teacher invites are on the Teachers page.
- The setup checklist's "admins" step and Home's `admins` count ignore teachers.
- The rules in `packages/core/src/attendance.ts` are copied verbatim into the API's core
  (`termOf`, `isSchoolDay`, `registerDayProblem`, `schoolDaysSoFar`, `latestSchoolDay`,
  `attendanceSummary`). Days follow the school's saved calendar, or your `defaultTerms` until it
  is saved, as in your fake.

**Testing:** `pnpm --filter @brillianda/api seed:test-teachers -- fecheck` adds a form teacher
(form class JSS 1 Gold; Mathematics in the first two classes) and a subject-only teacher
(English in the first four) to `fecheck`. Their passwords are printed once and sent privately.

Not yet: attendance and parent access on the student page (B3) come with parents (C2).

**16 October 2026, C2 + B3** (parents)

A fourth role, `parent`. `GET /v1/me` returns `role: "parent"`; send them to My children. A
parent's account follows a guardian record, and every parent read is limited to that guardian's
children. **Every staff endpoint answers 403 to a parent** (and every parent endpoint to staff).

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `getParentsPage` | `GET /v1/parents` → `ParentsPage` | owner, admin | Guardians with at least one student, by name |
| `inviteParent` | `POST /v1/guardians/{id}/invite` → 201 `{ access, resent }` | owner, admin | Uses the email on the record: 422 if none. 409 if they already use the app, if the email belongs to the staff, or if it has another open invitation. Inviting again sends a fresh link (`resent: true`). If the same email already uses the app for another family record, that record is linked at once (`access: "active"`, no email) |
| `inviteAllParents` | `POST /v1/parents/invite-all` → `{ invited, withoutEmail, skipped, remaining }` | owner, admin | At most 50 per call so the request stays quick: call again while `remaining > 0`. `skipped`: emails that belong to the staff or are shared with another family |
| `removeParentAccess` | `DELETE /v1/guardians/{id}/access` → 204 | owner, admin | Ends access (signed out at once) or cancels the invite. Records stay |
| `getParentHome` | `GET /v1/me/children` → `ParentHome` | parent | Active children only. `recent`: the latest ten school days this term, newest first, without notes. `results` is `null` and `pastTerms` empty until results exist (C4–C6) |
| `getStudent` | `GET /v1/students/{id}` | owner, admin | Gains `attendance` (`AttendanceSummary`, null outside a term) and `guardian.parentAccess` (`none`, `invited`, `active`) |

The invitation email says the school invited them to its parent app and greets them by first name.
`GET /v1/invitations/lookup` returns `role: "parent"` and the guardian's name as `fullName`; accept
with just `{ token, password }` (or `{ token }` for an existing account).

Changed: `GET /v1/members` and Home's `admins` count stay owner and admins only; `POST
/v1/invitations` accepts `admin` and `teacher` only (parents are invited from their guardian record).

**Testing:** `pnpm --filter @brillianda/api seed:test-parent -- fecheck` adds a parent account for
the Okafor siblings' guardian on `fecheck`. The password is printed once and sent privately.

**21 October 2026, C14** (my profile, every role)

| Your function | Endpoint | Notes |
|---|---|---|
| who am I | `GET /v1/me` | Gains `photo` (an address for `<img src>`, through your `/api` rewrite like the logo, or `null`) and `phone` (a parent's comes from their family's record; shown locked). The other endpoints that return `Me` (login, accept, handover) don't include them |
| save my name | `PATCH /v1/me` `{ fullName }` → 204 | Your `joinName`: everything before the last space is the first name. 422 `#/fullName` if either part is empty or over 60 characters |
| set my photo | `PUT /v1/me/photo` `{ photo }` → 204 | Your `photoSchema` data URL (PNG, JPEG or WebP). The API reads the bytes: at most 150 KB and 1024 px, else 422 `#/photo` |
| remove my photo | `DELETE /v1/me/photo` → 204 | |
| the photo itself | `GET /v1/me/photo?v=` | Your own only, behind the session; cached privately for a year when `v` matches |
| change my password | `POST /v1/me/password` `{ current, password }` → 204 | 422 `#/current` when it's wrong, `#/password` when it's the same or too short. Signs the person out on their other devices, in every school; this session stays |

Every role can call these, for their own account only. `DELETE /v1/me` now answers 405 with
`Allow: GET, HEAD, PATCH`.

**21 October 2026, C1** (the team console)

All on the **main site** (your apex: `x-forwarded-host` = the root domain). On a school's address
these paths answer 404. Team accounts are separate: a school account can't sign in here and a team
session can't open a school.

| Your function | Endpoint | Notes |
|---|---|---|
| `teamSignIn` | `POST /v1/team/login` `{ email, password }` → `TeamMember` | Sets `__Host-bd_team` (Path=/, SameSite=Strict, 12 hours). Copy the `set-cookie` back like the school session; your fake used `Path=/console`, which `__Host-` doesn't allow. 401 `invalid_credentials`, 429 after too many tries |
| `teamSignOut` | `POST /v1/team/logout` → 204 | Clears the cookie |
| `getTeamMember` | `GET /v1/team/me` → `TeamMember` | 401 when not signed in |
| `getConsoleOverview` | `GET /v1/team/overview` → `ConsoleOverview` | `activity`: the team's actions and sign-ups, newest first, 12 at most |
| `listConsoleSchools` | `GET /v1/team/schools` → `ConsoleSchool[]` | By name. Setup has your seven steps (Calendar … Branding) |
| `getConsoleSchool` | `GET /v1/team/schools/{subdomain}` → `ConsoleSchoolDetail` | Writes "Viewed the school’s summary from the Brillianda team console" to the school's change history, at most once an hour per person; `who` there is "Ada Okoro (Brillianda)" |
| `setSchoolStatus` | `PUT /v1/team/schools/{subdomain}/status` `{ status: "active" \| "suspended", reason }` → 204 | Reason 3 to 200 characters (422 `#/reason`). 409 if already so. The school's history gets "Paused the school’s account: <reason>"; a paused school's addresses answer 404 `school_unavailable` |
| `listTrialRequests` | `GET /v1/team/trial-requests` → `TrialRequestRow[]` | Newest first |
| `setTrialStatus` | `PATCH /v1/team/trial-requests/{id}` `{ status, note }` → 204 | Note up to 500 characters; empty clears it |

Team accounts are made with `pnpm --filter @brillianda/api team:add -- email "Full Name"` (the
password is printed once); `-- --disable email` turns one off and signs it out; `-- --rename email "Brillianda Support"` renames one (new change-history lines use the new name; old lines keep theirs).

**21 October 2026, C2** (results: settings and score entry)

Totals, grades and positions use your `grading.ts` and `results.ts`, copied verbatim into the API's
core (the Zod schemas sit in `apps/api/src/lib/results-rules.ts` with the same rules and messages).
The term is your `ResultsTerm`: `"<session start year>-<term number>"`, the session's first term
not closed, once it has started.

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `getResultsSettings` | `GET /v1/results/settings` → `ResultsSettingsData` | owner, admin | Defaults until saved |
| `saveResultsSettings` | `PUT /v1/results/settings` (`resultsSettingsSchema`) → 204 | owner, admin | 422 with your messages; 409 if parts or marks change after scores are in this term. The scale is stored highest first |
| `getResultsOverview` | `GET /v1/results` → `ResultsOverview` | owner, admin | Classes with at least one active student. `term: null` and `next` before the term starts |
| `getArmSheets` | `GET /v1/arms/{armId}/sheets` → `{ term, armLabel, sheets }` | owner, admin | 404 when no term is open |
| `getMySheets` | `GET /v1/me/sheets` → `{ term, sheets }` | staff | The teacher's subject classes |
| `getScoreSheet` | `GET /v1/arms/{armId}/subjects/{subjectId}/sheet` → `ScoreSheetData` | that subject's teacher; owner, admin | 403 for another teacher; 404 if the class doesn't take the subject or no term is open |
| `saveScore` | `PUT …/sheet/scores` `{ studentId, componentId, raw }` → `{ status }` | same | `raw` per your `parseScoreInput`; 422 `#/raw` with its message. 409 when complete (teachers), when the student is left out, or when the student or part isn't on the sheet any more |
| `setExcluded` | `PUT …/sheet/excluded` `{ studentId, excluded }` → 204 | same | Electives only (409 otherwise); clears their scores |
| `markComplete` | `POST …/sheet/complete` → 204 | same | 409 with "N students still have empty scores…" |
| `requestUnlock` | `POST …/sheet/unlock-request` `{ reason }` → 204 | same | Reason 5 to 200 (422 `#/reason`); 409 if not locked or already asked |
| `resolveUnlock` | `POST …/sheet/unlock` `{ approve }` → 204 | owner, admin | Approve reopens (with or without a request); decline needs a request (409 otherwise) |

Saving single scores isn't written to the change history (too many); completing, unlocking,
requests, leaving a student out and settings are, with your fake's sentences.

**21 October 2026, C3 + C4** (broadsheet, remarks, ratings, publishing, report cards; parents see results)

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `getBroadsheet` | `GET /v1/arms/{armId}/broadsheet` → `Broadsheet` | owner, admin, the class's form teacher | `canPublish` false for the form teacher; positions null when the school hides them |
| `getClassReports` | `GET /v1/arms/{armId}/reports` → `ClassReports` | same | |
| `saveRemark` | `PUT /v1/arms/{armId}/students/{studentId}/remarks/{teacher\|principal}` `{ text }` → 204 | teacher remark: form teacher or admin; principal: owner, admin | Up to 300 characters (422 `#/text`); empty clears. 409 if the student left the class |
| `saveRating` | `PUT /v1/arms/{armId}/students/{studentId}/ratings` `{ trait, value }` → 204 | form teacher or admin | 1 to 5, or null to clear. 409 if ratings are off or the trait isn't on the list |
| `getRatingSettings` / `saveRatingSettings` | `GET` / `PUT /v1/results/ratings` `{ enabled, traits }` | owner, admin | Off with no traits until set (your `ratingSettingsSchema`) |
| `setPublished` | `PUT /v1/arms/{armId}/published` `{ published }` → 204 | owner, admin | 409 "2 subjects aren’t complete yet: Mathematics, French." or already so |
| `getReportCard` | `GET /v1/students/{id}/report-card?term=` → `ReportCardData` | owner, admin; the form teacher of the student's class | `term` defaults to the open one. `school.brandColor` is null when the school has none, as on `GET /v1/school` |
| `getReportTerms` | `GET /v1/students/{id}/report-terms` → `ReportTerm[]` | owner, admin | Newest first |
| parent home | `GET /v1/me/children` | parent | Each child's `results` is now `{ term, published: false }` until the class is published, then `{ term, published: true, average, position, of }`; `pastTerms` lists closed, published terms |
| `getParentReportCard` | `GET /v1/me/children/{studentId}/report-card?term=` → `ReportCardData` | parent | Their own children, published terms only; anything else 404 |

A past term's card uses the class the student had scores in then. Closing a term (C5) comes next,
which makes past terms appear.

**21 October 2026, C5** (closing a term)

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `getTermStatus` | `GET /v1/terms/status` → `TermStatusData` | owner, admin | `closed` newest first, with who closed it and when (ms) |
| `closeTerm` | `POST /v1/terms/close` `{ closeUnpublished, nextStartsOn?, nextEndsOn? }` → `{ closed, next }` | owner, admin | 409: no open term, the session's last term ("…closes when you complete promotion."), or "N classes aren’t published yet: …. Publish them, or close anyway." 422 `#/nextStartsOn` / `#/nextEndsOn` for the next term's dates (after the closed term started, ends after it starts, before the term after it). The new dates are saved to the calendar |

After closing, results move to the next term once it starts (fresh sheets for the same classes,
subjects and teachers); before then `GET /v1/results` shows `term: null` and `next`. The closed
term's scores can't change, its open unlock requests are declined, and it appears in
`report-terms`, report cards (`?term=`) and parents' `pastTerms` when published.

**24 October 2026, A2** (Find my school, no school)

`POST /v1/auth/find-school` still answers 202 either way. When the address has no school, it now
gets an email "There's no school on Brillianda for this email", asking them to check which email
their school uses, with a link to `/signup` on the main site.

**24 October 2026, B1** (promotion)

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `getPromotionPlan` | `GET /v1/promotion` → `PromotionPlan` | owner, admin | Your type exactly. Classes with active students, in the school's order. `open` only in the session's last term; `unpublished` only then. `firstTerm` is the next session's suggested first term |
| `setPassMark` | `PUT /v1/promotion/pass-mark` `{ passMark }` → 204 | owner, admin | 0 to 100 (422 `#/passMark`). Until set, the scale's lowest pass (40). Goes in the change history |
| `setDecision` | `PUT /v1/promotion/students/{id}` `{ decision, reason }` → 204 | owner, admin | `reason` up to 200 characters, or null. Choosing the suggestion clears the change and its reason. 404 for a student not in a class this session |
| `completePromotion` | `POST /v1/promotion/complete` `{ closeUnpublished, startsOn?, endsOn? }` → `{ promoted, repeating, graduated, session }` | owner, admin | 409 "Promotion opens in the session’s last term." or "N classes aren’t published yet: …. Publish them, or complete anyway." 422 `#/startsOn` (after the last term started) / `#/endsOn` (after it starts, before the next session's second term). Dates default to `firstTerm` |

Completing closes the last term, moves students up (same arm name, else the next level's first
arm; their class history gets the new class from the first term's start), keeps repeaters where
they are, marks graduates `graduated`, and makes the next session current, confirmed, with the same
number of terms and names (first term at the chosen dates, the rest suggested; change them on
the calendar). The yearly average averages each term's average, skipping terms with no results.

**24 October 2026, B2** (birthday messages)

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `getBirthdays` | `GET /v1/birthdays` → `BirthdaysPage` | owner, admin | Your type. `sent` lists texts sent and those logged with no phone (`to: null`), newest first, up to 20; a text the SMS provider refused isn't listed |
| `getBirthdaysThisWeek` | `GET /v1/birthdays?days=7` → `BirthdaysThisWeek` | owner, admin | Any `days` from 1 to 31 |
| `saveBirthdaySettings` | `PUT /v1/birthdays/settings` `{ enabled, message }` → 204 | owner, admin | Your `birthdaySettingsSchema` (422 `#/message`). Off, with your default message, until saved. Turning on or off and changing the message go in the change history |
| parent home | `GET /v1/me/children` | parent | Each child gains `birthday`: the filled-in message on the child's birthday when the school sends them, else `null` |

The texts go out from a daily job at 06:00 UTC (7:00 am Lagos; Vercel may run it up to an hour
late), to the primary guardian's phone, once per child per day. On staging every text also lands
in the outbox (`tag` `sms_birthday`, `to` the number) whether or not an SMS provider is set up.

**24 October 2026, B3** (books and things needed)

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `getBookLists` | `GET /v1/book-lists?session=2027` → `BookListsPage` | owner, admin | `session` is the start year: this session or the next (the default; any other year shows the next). Every class level in the school's order |
| `saveBookList` | `PUT /v1/book-lists/{session}/{levelId}` `{ items }` → 204 | owner, admin | Your `bookListSchema` (422 `#/items/2/name` and so on). Replaces the list; items keep the `id` you send, new ones get one. Emptying a shared list stops sharing it. 409 "Lists are for this session or the next."; 404 for a level that isn't here |
| `setBookListShared` | `PUT /v1/book-lists/{session}/{levelId}/shared` `{ shared }` → 204 | owner, admin | 409 "Add something to the list before sharing it." Sharing and stopping go in the change history (so do saves) |
| parent home | `GET /v1/me/children` | parent | Each child gains `bookLists: [{ label, list }]`: "For next session: JSS 2, 2027/2028" (none in the final class), then "This session: JSS 1, 2026/2027", shared lists only |

**25 October 2026, B4** (student details for parents, and corrections)

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `requestCorrection` | `POST /v1/me/children/{studentId}/corrections` `{ changes: [{ field, value }], note }` → 201 `{ id }` | parent | Your `correctionRequestSchema`: 422 `#/changes/1/value` with the field's message, `#/changes/1/field` for a repeat, `#/changes` "That’s what the record already says." when nothing would change. Phones come back as +234…, emails lowercase. 404 "You can ask about your own children only." |
| `getCorrections` | `GET /v1/corrections` → `CorrectionsPage` | owner, admin | `open` newest first, then the latest 20 `answered` |
| `countOpenCorrections` | `GET /v1/corrections/count` → `{ open }` | owner, admin | |
| `resolveCorrection` | `POST /v1/corrections/{id}/resolve` `{ approve, reason? }` → 204 | owner, admin | Declining needs `reason` 3 to 200 characters (422 `#/reason`). 409 "This request has already been answered." Approving changes the student (and, for phone and email, the guardian record the parent asked through) in one go; it goes in the change history with the student |
| parent home | `GET /v1/me/children` | parent | Each child gains `details` (`ChildDetails`; `guardian` is the parent's own family record, `dateOfBirth` "" when unknown) and `corrections` (the latest five, newest first) |

**25 October 2026, B5** (timetable)

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `getTimetable` | `GET /v1/timetable` → `TimetablePage` | owner, admin, teacher | `periods` is `[]` until a bell schedule is saved. `me.canEdit` is false for teachers. `file.url` is `/api/v1/timetable/document?v=…` |
| `saveBellSchedule` | `PUT /v1/timetable/periods` `{ periods }` → `{ removed }` | owner, admin | Your `periodsSchema` (422 `#/periods/1/start` "Starts after Period 1 ends", `#/periods/0/end` "Ends after it starts"); each period's `id` must be unique. Lessons in a removed period, or one made a break, are dropped and counted |
| `setLesson` | `PUT /v1/timetable/{armId}/{day}/{periodId}` `{ subjectId \| null }` → 204 | owner, admin | `day` 1 (Monday) to 5. null makes it free. 409 "No lessons in a break."; 404 for a class, period or subject that isn't here |
| `importTimetable` | `PUT /v1/timetable/classes` `{ fileName, classes: [{ armId, lessons }] }` → `{ classes, lessons }` | owner, admin | Replaces those classes' weeks. 422 `#/classes/0/lessons/2` for two lessons in one slot |
| `uploadTimetableFile` / `removeTimetableFile` | `PUT` (multipart, field `file`) / `DELETE /v1/timetable/document` → 204 | owner, admin | A PDF (checked by its bytes) up to 2 MB: 422 "Upload a PDF.", 413 over 2 MB |
| the document | `GET /v1/timetable/document` | owner, admin, teacher | `application/pdf`, inline, with its file name |
| `getMyLessonsToday` | `GET /v1/me/lessons?day=` → `[{ period, armLabel, subjectName }]` | staff | `day` defaults to today in Lagos (`[]` at weekends). The lessons whose subject and class they teach, in period order |

Clashes (a teacher in two classes at once) are listed, never refused. A lesson's teacher comes
from `PUT /v1/teachers/{id}/subject-classes`, so changing who teaches a class changes the timetable too.

**25 October 2026, B6** (student accounts and the student portal)

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `getStudentAccounts` | `GET /v1/student-accounts` → `StudentAccountsPage` | owner, admin | Active students in class order |
| `inviteStudent` | `POST /v1/students/{id}/invite` `{ email }` → 201 `{ access, email, resent }` | owner, admin | Sends the invite email (role `student`); inviting again replaces the open one. 422 `#/email` "Someone at this school already uses this email"; 409 "Ada already uses the student portal." or the email has another open invitation |
| `removeStudentAccess` | `DELETE /v1/students/{id}/access` → 204 | owner, admin | Ends access (their sessions end) or cancels the invite; the record stays |
| `getStudentHome` | `GET /v1/me/student` → `StudentHome` | student | `results` like the parent home's |
| `getStudentTimetable` | `GET /v1/me/timetable` → `ClassTimetable` | student | |
| `getStudentReportCard` | `GET /v1/me/report-card?term=` → `ReportCardData` | student | Published terms only; anything else 404 |

Accepting works as for staff: `GET /v1/invitations/lookup` gives `role: "student"` and the
student's name, then `POST /v1/invitations/accept`. `membership.role` (on `/v1/me` and sign-in) can
now be `"student"`: send them to `/learn`. Every other endpoint answers 403 to a student.

**28 October 2026, B7** (the question bank, and AI-drafted questions)

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `getQuestionBank` | `GET /v1/questions` → `QuestionBankPage` | teacher, owner, admin | Your type, plus `aiEnabled` (false while generating is switched off here; hide or disable Generate). `usage.resetsOn` is the 1st of next month, Lagos time |
| `generateQuestions` | `POST /v1/questions/generate` (your `generateRequestSchema`) → `{ questions, usage }` | same | Nothing is saved. 403 outside the person's subjects and classes. Problem codes: `ai_disabled` 503, `ai_quota_exceeded` 429 (with `resetsOn`), `ai_unavailable` 503, `ai_invalid_output` 502, `ai_refused` 422; `rate_limited` after 10 a minute per person. Allow up to 60 seconds |
| `saveQuestions` | `POST /v1/questions` `{ subjectId, levelId, questions, source }` → `{ saved }` | same | Your `questionSchema` per question (422 `#/questions/2/answer` and so on), up to 100 at a time |
| `updateQuestion` / `deleteQuestion` | `PUT /v1/questions/{id}` `{ question }` / `DELETE /v1/questions/{id}` → 204 | same | A teacher their own only (403 "You can change your own questions only. Ask an admin to change this one."); owners and admins any |

**Generating is switched off on staging for now** (`AI_PROVIDER=off`, so Generate answers
`ai_disabled`) while we wait for Google's written answer on the under-18 terms (your
docs/ai-integration.md, Step 0). The bank works fully. Only the subject, class level, topics, notes
and counts go to the model, never anything about a student.

**28 October 2026, B8** (CBT: tests taken on Brillianda)

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `getTests` | `GET /v1/tests` → `TestRow[]` | teacher (theirs), owner, admin (all) | Newest window first. `sentAt` in ms |
| `getTestEditor` | `GET /v1/tests/editor?test=` → `TestEditorData` | same | Pairs with the classes the person teaches that subject in (all for admins). 409 for a test that isn't a draft |
| `saveTest` | `POST /v1/tests` · `PUT /v1/tests/{id}` `{ subjectId, levelId, publish, settings }` → `{ id }` | same | `settings` is your `testSettingsSchema` (422 `#/settings/closesAt` and so on). The questions are copied in when saved. 403 for a class they don't teach that subject in; 409 if a question left the bank, or the test isn't a draft |
| `deleteTest` | `DELETE /v1/tests/{id}` → 204 | same | 409 "Students have started this test, so it stays. …" |
| `getTestResults` | `GET /v1/tests/{id}/results` → `TestResults` | same | Includes `accessCode` for the room |
| `markTheory` | `PUT /v1/tests/{id}/attempts/{attemptId}/marks/{index}` `{ marks }` → 204 | same | 0 to the question's marks, rounded to halves (422 `#/marks`); submitted attempts and theory questions only (409) |
| `sendScores` | `POST /v1/tests/{id}/send-scores` → `{ sent, skipped, lockedClasses }` | same | Into this term's sheet, the test's part, scaled (two decimals). Skipped: not submitted, theory unmarked, or excluded from the subject. Completed sheets are left alone and listed |
| `getMyTests` | `GET /v1/me/tests` → `StudentTestRow[]` | student | Set tests for their class |
| `getTakingTest` | `GET /v1/me/tests/{id}` → `TakingTest` | student | Plus `now`, the server's time, so the countdown can run on the server's clock. `questions` is empty until started; never any answer, accepted answers or marking guide. An option's `index` is its position in the question, which is what `{ option }` sends |
| `startTest` | `POST /v1/me/tests/{id}/start` `{ code }` → 204 | student | Any case. 409 before it opens or after it closes; 422 `#/code` for a wrong code |
| `saveAnswer` | `PUT /v1/me/tests/{id}/answers/{index}` `{ response }` → 204 | student | `index` is the question's `index`. `{ option }`, `{ value }` or `{ text }` to fit the question (422 `#/response`); null clears. 409 "Time is up. Your answers were submitted." past the deadline plus 30 seconds |
| `noteLeftPage` | `POST /v1/me/tests/{id}/left` → 204 | student | |
| `submitTest` | `POST /v1/me/tests/{id}/submit` → `{ score }` | student | `score` is null unless the test shows it |

No AI is involved in CBT: tests are built from saved bank questions, and marking follows your
`markAnswer` and `scoreAttempt`.

**20 November 2026** (your 30 October list, A1 to A4)

- **A1, the team account's name.** `team:add -- --rename <email> "Brillianda Support"` renames a
  team account. New change-history lines use the new name; lines already written keep the name they
  were written with, because the history is append-only.
- **A2, AI on staging.** Nothing changes in the API: `aiEnabled` is true wherever `AI_PROVIDER=gemini`
  is set with a key. If staging answers false, the deployment the frontend calls is missing those
  settings or wasn't redeployed after they were added.
- **A3, lesson notes.**

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `generateQuestions` | `POST /v1/questions/generate` | teacher, owner, admin | `notes` up to 20,000 characters (422 `#/notes`). With notes, the prompt says every question must be answerable from them alone |
| `readNotes` | `POST /v1/questions/notes` `{ files: [{ name, dataUrl }] }` → `{ text, truncated }` | teacher, owner, admin | Your `readNotesSchema`: 1 to 5 JPEG, PNG or WebP photos or PDFs, 3.8 million characters in all (413 past 4.4 MB). Each file's first bytes must match its type and a PDF must be 2 MB or less (422 `#/files/1/dataUrl`). A plain transcription, cut at 20,000 characters (`truncated` says so). No writing found: 422 `#/files` with code `no_text`. Doesn't use a monthly generation; 10 a minute per person (429 `rate_limited`). The same `ai_*` codes as generating. Nothing is stored; logs carry only counts and sizes |

- **A4, timetable groups.**

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `getTimetable` | `GET /v1/timetable` → `TimetablePage` | owner, admin, teacher | Now `groups: [{ id, name, sections, periods, file }]` (at least one; a school that never split has "Whole school" with every section), `canSplit: true`, and each `arms[]` entry has its `section`. `clashes` are by overlapping times. `periods` and `file` stay at the top as the first timetable's, until you've switched |
| `saveTimetableGroups` | `PUT /v1/timetable/groups` `{ groups: [{ id?, name, sections }] }` → `{ removed }` | owner, admin | Your `groupsSchema` (422 `#/groups/1/sections`, `#/groups/1/name`). Every section the school has classes in must be in one (422 `#/groups`); an unknown `id` is 422 `#/groups/0/id`. A new one copies the first one's bell schedule; a removed one's document is deleted; lessons not in a lesson period of their class's new timetable are removed and counted. Change history: "Split the timetable: Primary and JSS and SSS" (names joined as given), or "Made one timetable for the school: Whole school" |
| `saveBellSchedule` | `PUT /v1/timetable/groups/{id}/periods` `{ periods }` → `{ removed }` | owner, admin | Only that timetable's classes lose lessons. `PUT /v1/timetable/periods` still works for the first one |
| `setTimetableFile`, `removeTimetableFile` | `PUT` / `DELETE /v1/timetable/groups/{id}/document` | owner, admin | Multipart `file`, a PDF up to 2 MB, as before. The group's `file.url` is `/api/v1/timetable/groups/{id}/document?v=…` |
| | `GET /v1/timetable/groups/{id}/document` | owner, admin, teacher | The PDF |
| `setLesson`, `importTimetable` | as before | owner, admin | The period must be in the class's own timetable: 404 "That period isn’t in this class’s bell schedule any more." (import: 422 `#/classes/0/lessons/3/periodId`) |
| `getMyLessonsToday`, `getStudentTimetable`, student home | as before | | Each class's own timetable's periods; a teacher's day is in time order across timetables |

A class follows the timetable its level's section is in, else the first (your `groupFor`).

**1 December 2026** (parent links: your docs/backend-request-parent-links.md)

| Your function | Endpoint | Who | Notes |
|---|---|---|---|
| `getParentLinksPage` | `GET /v1/parent-links` → `ParentLinksPage` | owner, admin | Current (active) students, A to Z. `guardianName` and `access` are the child's primary guardian record's. `link` is the child's unused, unexpired link. `expiresAt` in ms |
| `makeParentLinks` | `POST /v1/parent-links` `{ studentIds }` → `{ links }` | owner, admin | 1 to 200 (422 `#/studentIds`). A new link revokes the child's unused one. Children whose guardian already uses the parent app, and unknown or former students, are left out. Change history: "Made parent links for 12 children" |
| `getParentLink` | `GET /v1/parent-links/{token}` → `ParentLinkPreview` | no session | Always 200: `status` is `open`, `used`, `expired` or `invalid` (unknown, replaced, cancelled, another school's, or the child was removed). For `invalid`, the names are empty |
| `acceptParentLink` | `POST /v1/parent-links/{token}/accept` `{ fullName, email, phone?, password }` → 204 | no session | Signs in with the same cookies as accepting an invitation. 410 `link_invalid` for a link that can't be used; 409 `conflict` with `#/email` for an email that has an account (nothing else said); 422 `#/phone` and so on. Change history: "Joined the parent app" |
| (step 5) | `POST /v1/parent-links/{token}/accept` with `{}` or no body → 204 | a parent signed in here | Adds the child to their account. 401 without a session, 403 for staff. Change history: "Added Ben Obi to their parent account" |

- **A link lasts 30 days** and works once. Endpoints 3 and 4 allow 30 requests per 10 minutes per address.
- **The URL** is built the same way as the links in invitation emails: `https://<school>.<root>/parent-link/<token>` in production, and staging's own form of the school address there.
- **Attaching.** The new account takes over the child's primary guardian record (its email is set, and its phone if given). If the child has none, a guardian record is made from what the parent typed. If someone already uses the parent app with that record (they joined after the link was made), the new parent gets a guardian record of their own for the child, so two parents can follow one child.
- **The parent's email isn't verified** by this, since nothing was sent to it. Signing in with a magic link later verifies it.
- `DELETE /v1/guardians/{id}/access` now also cancels the unused links of that guardian's children.
