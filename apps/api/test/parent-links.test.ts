import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { browser, schoolHost, signUpAndLand, tokenFrom, waitForMail, type Client } from "./flows.js";
import { createHarness, type Harness } from "./helpers.js";

let h: Harness;
let owner: Client;
let other: Client;
let teacher: Client;
const kids: Record<string, string> = {};
const families: Record<string, string> = {};

async function json<T>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as T;
}
async function problem(res: Response | Promise<Response>, status: number) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as { code: string; detail: string; errors?: { pointer: string; detail: string }[] };
}

type Row = { studentId: string; fullName: string; admissionNo: string; armLabel: string; section?: string; guardianName: string | null; access: string; link: { url: string; expiresAt: number } | null };
type Page = { schoolName: string; arms: { id: string; label: string; section: string }[]; students: Row[] };
type Preview = { status: string; schoolName: string; childName: string; className: string; guardianName: string | null };

const page = async () => json<Page>(owner.get("/v1/parent-links"));
const row = async (name: string) => (await page()).students.find((s) => s.fullName === name)!;
const make = async (...names: string[]) => (await json<{ links: { studentId: string; url: string; expiresAt: number }[] }>(owner.post("/v1/parent-links", { studentIds: names.map((n) => kids[n]) }))).links;
const tokenOf = (url: string) => url.split("/parent-link/")[1]!;
const visitor = () => browser(h, schoolHost("elm"));
const changes = async () => (await json<{ entries: { what: string }[] }>(owner.get("/v1/changes"))).entries.map((e) => e.what);

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T09:30:00Z") });
  h = await createHarness();
  ({ school: owner } = await signUpAndLand(h, { schoolName: "Elm Academy", subdomain: "elm", email: "owner@elm.test", password: "elm-owner-pw", fullName: "Tola Elm" }));
  ({ school: other } = await signUpAndLand(h, { schoolName: "Ash Academy", subdomain: "ash", email: "owner@ash.test", password: "ash-owner-pw" }));
  await json(owner.send("POST", "/v1/classes/setup", { levels: [{ key: "jss1", name: "JSS 1", short: "JSS1", section: "junior" }], arms: [{ name: "Gold", code: "GOL" }], armsByLevel: [[0]] }), 201);
  const { arms } = await json<{ arms: { id: string; label: string }[] }>(owner.get("/v1/students"));
  const gold = arms[0]!.id;
  const add = async (first: string, last: string, guardian: Record<string, string> = {}) =>
    (await json<{ id: string }>(owner.send("POST", "/v1/students", { firstName: first, lastName: last, gender: "female", armId: gold, ...guardian }), 201)).id;
  kids.Ada = await add("Ada", "Obi");
  kids.Ben = await add("Ben", "Obi");
  kids.Kemi = await add("Kemi", "Eze", { guardianName: "Uche Eze", guardianPhone: "08030000002", guardianEmail: "uche@family.test" });
  kids.Lara = await add("Lara", "Bello", { guardianName: "Sade Bello", guardianPhone: "08030000003" });
  kids.Tobi = await add("Tobi", "Ade", { guardianName: "Funke Ade", guardianPhone: "08030000004", guardianEmail: "funke@family.test" });
  for (const g of (await json<{ guardians: { id: string; name: string }[] }>(owner.get("/v1/parents"))).guardians) families[g.name] = g.id;

  await json(owner.post("/v1/invitations", { email: "t@elm.test", fullName: "Femi Form", role: "teacher" }), 201);
  teacher = browser(h, schoolHost("elm"));
  await json(teacher.post("/v1/invitations/accept", { token: tokenFrom((await waitForMail(h, "t@elm.test", "invitation")).text)!, password: "teacher-password" }));
});
afterAll(async () => {
  vi.useRealTimers();
  await h?.t.close();
});

describe("the Parent links page", () => {
  it("lists current students with their guardian and access, and no links yet", async () => {
    const p = await page();
    expect(p.schoolName).toBe("Elm Academy");
    expect(p.arms).toEqual([expect.objectContaining({ label: "JSS 1", section: "junior" })]);
    expect(p.students.map((s) => [s.fullName, s.guardianName, s.access, s.link])).toEqual([
      ["Ada Obi", null, "none", null],
      ["Ben Obi", null, "none", null],
      ["Kemi Eze", "Uche Eze", "none", null],
      ["Lara Bello", "Sade Bello", "none", null],
      ["Tobi Ade", "Funke Ade", "none", null],
    ]);
    expect(p.students[0]).toMatchObject({ armLabel: "JSS 1", section: "junior" });
  });

  it("is for owners and admins only", async () => {
    expect((await teacher.get("/v1/parent-links")).status).toBe(403);
    expect((await teacher.post("/v1/parent-links", { studentIds: [kids.Ada] })).status).toBe(403);
    expect((await problem(owner.post("/v1/parent-links", { studentIds: [] }), 422)).errors![0]!.pointer).toBe("#/studentIds");
  });

  it("makes a link per child, shows it again, and a new one replaces the old", async () => {
    const [first] = await make("Ada");
    expect(first!.url).toMatch(/^https?:\/\/elm\.brillianda\.test(:\d+)?\/parent-link\/[A-Za-z0-9_-]{43}$/);
    expect(Math.abs(first!.expiresAt - new Date("2026-12-31T09:30:00Z").getTime())).toBeLessThan(5_000);
    expect((await row("Ada Obi")).link).toEqual({ url: first!.url, expiresAt: first!.expiresAt });
    expect((await changes())[0]).toBe("Made parent links for 1 child");

    const [second] = await make("Ada");
    expect(second!.url).not.toBe(first!.url);
    expect((await row("Ada Obi")).link!.url).toBe(second!.url);
    expect((await json<Preview>(visitor().get(`/v1/parent-links/${tokenOf(first!.url)}`))).status).toBe("invalid");
    expect(await json<Preview>(visitor().get(`/v1/parent-links/${tokenOf(second!.url)}`))).toEqual({ status: "open", schoolName: "Elm Academy", childName: "Ada Obi", className: "JSS 1", guardianName: null });
  });

  it("shows nothing at another school, and a made-up token is invalid", async () => {
    const link = (await row("Ada Obi")).link!;
    const ash = browser(h, schoolHost("ash"));
    expect((await json<Preview>(ash.get(`/v1/parent-links/${tokenOf(link.url)}`))).status).toBe("invalid");
    expect((await json<Preview>(visitor().get(`/v1/parent-links/${"x".repeat(43)}`))).status).toBe("invalid");
    expect((await json<Preview>(visitor().get("/v1/parent-links/short"))).status).toBe("invalid");
    expect((await other.get("/v1/parent-links")).status).toBe(200);
    expect((await json<Page>(other.get("/v1/parent-links"))).students).toEqual([]);
  });
});

describe("a parent opening a link", () => {
  it("for a child with no guardian: makes the account and the guardian record, signs in, works once", async () => {
    const link = (await row("Ada Obi")).link!;
    const parent = visitor();
    const bad = await problem(parent.post(`/v1/parent-links/${tokenOf(link.url)}/accept`, { fullName: "Chidi Obi", email: "chidi@family.test", phone: "12345", password: "parent-password" }), 422);
    expect(bad.errors![0]!.pointer).toBe("#/phone");
    expect((await parent.post(`/v1/parent-links/${tokenOf(link.url)}/accept`, { fullName: "Chidi Obi", email: "Chidi@Family.test", phone: "0803 000 0009", password: "parent-password" })).status).toBe(204);

    const home = await json<{ fullName: string; children: { fullName: string }[] }>(parent.get("/v1/me/children"));
    expect(home.fullName).toBe("Chidi Obi");
    expect(home.children.map((k) => k.fullName)).toEqual(["Ada Obi"]);

    expect((await json<Preview>(visitor().get(`/v1/parent-links/${tokenOf(link.url)}`))).status).toBe("used");
    expect((await problem(visitor().post(`/v1/parent-links/${tokenOf(link.url)}/accept`, { fullName: "Someone Else", email: "else@family.test", password: "parent-password" }), 410)).code).toBe("link_invalid");

    const ada = await row("Ada Obi");
    expect(ada).toMatchObject({ guardianName: "Chidi Obi", access: "active", link: null });
    const parents = await json<{ guardians: { name: string; email: string | null; phone: string | null; access: string }[] }>(owner.get("/v1/parents"));
    expect(parents.guardians.find((g) => g.name === "Chidi Obi")).toMatchObject({ email: "chidi@family.test", phone: "+2348030000009", access: "active" });
    expect(await changes()).toContain("Joined the parent app");
  });

  it("for a child whose guardian has a record: the account takes it over", async () => {
    const [link] = await make("Kemi");
    const parent = visitor();
    expect(await json<Preview>(parent.get(`/v1/parent-links/${tokenOf(link!.url)}`))).toMatchObject({ status: "open", childName: "Kemi Eze", guardianName: "Uche Eze" });
    expect((await parent.post(`/v1/parent-links/${tokenOf(link!.url)}/accept`, { fullName: "Uche Eze", email: "uche.new@family.test", password: "parent-password" })).status).toBe(204);
    const parents = await json<{ guardians: { id: string; name: string; email: string | null; phone: string | null; access: string }[] }>(owner.get("/v1/parents"));
    const uche = parents.guardians.find((g) => g.id === families["Uche Eze"])!;
    expect(uche).toMatchObject({ email: "uche.new@family.test", phone: "+2348030000002", access: "active" });
    expect((await json<{ children: { fullName: string }[] }>(parent.get("/v1/me/children"))).children.map((k) => k.fullName)).toEqual(["Kemi Eze"]);
  });

  it("skips children whose guardian already uses the app", async () => {
    expect(await make("Kemi", "Lara")).toEqual([expect.objectContaining({ studentId: kids.Lara })]);
  });

  it("refuses an email that already has an account, saying nothing more about it", async () => {
    const link = (await row("Lara Bello")).link!;
    const taken = await problem(visitor().post(`/v1/parent-links/${tokenOf(link.url)}/accept`, { fullName: "Sade Bello", email: "owner@elm.test", password: "parent-password" }), 409);
    expect(taken).toMatchObject({ code: "conflict" });
    expect(taken.errors).toEqual([expect.objectContaining({ pointer: "#/email", detail: "That email already has an account" })]);
    expect((await json<Preview>(visitor().get(`/v1/parent-links/${tokenOf(link.url)}`))).status).toBe("open");
    const missing = await problem(visitor().post(`/v1/parent-links/${tokenOf(link.url)}/accept`, { email: "sade@family.test" }), 422);
    expect(missing.errors!.map((e) => e.pointer)).toEqual(["#/fullName", "#/password"]);
  });

  it("expires after 30 days", async () => {
    const link = (await row("Lara Bello")).link!;
    vi.setSystemTime(new Date("2026-12-31T09:31:00Z"));
    try {
      expect((await json<Preview>(visitor().get(`/v1/parent-links/${tokenOf(link.url)}`))).status).toBe("expired");
      expect((await visitor().post(`/v1/parent-links/${tokenOf(link.url)}/accept`, { fullName: "Sade Bello", email: "sade@family.test", password: "parent-password" })).status).toBe(410);
    } finally {
      vi.setSystemTime(new Date("2026-12-01T09:30:00Z"));
    }
  });
});

describe("a second child", () => {
  it("is added to a signed-in parent's account with an empty body", async () => {
    const parent = visitor();
    const [ada] = await make("Ben");
    // Sign Chidi in, then open Ben's link.
    await json(parent.post("/v1/auth/login", { email: "chidi@family.test", password: "parent-password" }));
    expect((await parent.post(`/v1/parent-links/${tokenOf(ada!.url)}/accept`)).status).toBe(204);
    const home = await json<{ children: { fullName: string }[] }>(parent.get("/v1/me/children"));
    expect(home.children.map((k) => k.fullName).sort()).toEqual(["Ada Obi", "Ben Obi"]);
    expect((await row("Ben Obi"))).toMatchObject({ guardianName: "Chidi Obi", access: "active", link: null });
    expect((await changes())[0]).toBe("Added Ben Obi to their parent account");
  });

  it("needs a parent session when no fields are sent", async () => {
    const [link] = await make("Tobi");
    expect((await visitor().post(`/v1/parent-links/${tokenOf(link!.url)}/accept`, {})).status).toBe(401);
    expect((await owner.post(`/v1/parent-links/${tokenOf(link!.url)}/accept`, {})).status).toBe(403);
  });
});

describe("a second parent for the same child", () => {
  it("gets a guardian record of their own when the child's guardian joined the app since the link was made", async () => {
    const [link] = await make("Tobi");
    await json(owner.post(`/v1/guardians/${families["Funke Ade"]}/invite`), 201);
    const funke = visitor();
    await json(funke.post("/v1/invitations/accept", { token: tokenFrom((await waitForMail(h, "funke@family.test", "invitation")).text)!, password: "parent-password" }));
    const dad = visitor();
    expect((await dad.post(`/v1/parent-links/${tokenOf(link!.url)}/accept`, { fullName: "Bayo Ade", email: "bayo@family.test", password: "parent-password" })).status).toBe(204);
    const parents = await json<{ guardians: { name: string; children: { fullName: string }[]; access: string }[] }>(owner.get("/v1/parents"));
    expect(parents.guardians.filter((g) => g.children.some((k) => k.fullName === "Tobi Ade")).map((g) => [g.name, g.access])).toEqual([
      ["Bayo Ade", "active"],
      ["Funke Ade", "active"],
    ]);
    expect((await row("Tobi Ade")).guardianName).toBe("Funke Ade");
  });
});

describe("ending a guardian's access", () => {
  it("cancels their children's unused links", async () => {
    const [link] = await make("Lara");
    expect((await owner.send("DELETE", `/v1/guardians/${families["Sade Bello"]}/access`)).status).toBe(204);
    expect((await json<Preview>(visitor().get(`/v1/parent-links/${tokenOf(link!.url)}`))).status).toBe("invalid");
    expect((await row("Lara Bello")).link).toBeNull();
  });
});
