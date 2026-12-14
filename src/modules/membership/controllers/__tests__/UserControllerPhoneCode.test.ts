import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { LoginUserChurch, User } from "../../models/index.js";

// Flock & Fund: sign in with a texted code. The text goes through a fake messaging gateway; nothing is really sent.
type Chain = { (...args: unknown[]): Chain; [key: string]: Chain };
const chain: Chain = new Proxy(function () {} as Chain, { get: () => chain, apply: () => chain });

const authLogin = mock.fn(async (churches: LoginUserChurch[], user: User) => ({ user: { id: user.id, email: user.email }, userChurches: churches }));
const sent: { churchId: string; to: string; text: string }[] = [];
let canText = true;
const gateway = {
  canSendText: mock.fn(async () => canText),
  sendSystemText: mock.fn(async (churchId: string, to: string, text: string) => { sent.push({ churchId, to, text }); return { success: true }; })
};

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("express-validator", { exports: { body: () => chain, oneOf: () => chain, validationResult: mock.fn(() => ({ isEmpty: () => true, array: () => [] })) } });
mock.module("../../auth/index.js", { exports: { AuthenticatedUser: { login: authLogin, loadUserByJwt: mock.fn() } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMessagingModuleGateway: () => gateway } });
{
  const { LoginRateLimiter } = await import("../../helpers/LoginRateLimiter.js");
  mock.module("../../helpers/index.js", {
    exports: {
      LoginRateLimiter,
      PublicPersonRateLimiter: { allow: mock.fn(async () => true) },
      UserHelper: { replaceDomainAdminPermissions: mock.fn(), addAllReportingPermissions: mock.fn() },
      UserChurchHelper: { createForNewUser: mock.fn() },
      AuthGuidHelper: {},
      UniqueIdHelper: { shortId: () => "tmp" },
      Environment: { currentEnvironment: "test", jwtSecret: "test-secret" },
      Permissions: { server: { admin: "serverAdmin" }, people: { edit: "peopleEdit" } },
      AuditLogHelper: { getClientIp: mock.fn(() => "1.1.1.1"), logLogin: mock.fn(), log: mock.fn() },
      MauticHelper: { trackLogin: mock.fn(() => Promise.resolve()) },
      ChurchHelper: { appendLogos: mock.fn(async () => {}) }
    }
  });
}
mock.module("../../models/index.js", { exports: {} });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: () => null, getAll: () => [] }, EncryptionHelper: {} } });

const { UserController } = await import("../UserController.js");
const { PhoneSignInHelper } = await import("../../helpers/PhoneSignInHelper.js");

type Result = { status?: number; obj?: Record<string, unknown> & { user?: User; phoneToken?: string; choosePerson?: { id: string; name: string }[] } };
const res = {} as express.Response;

type PersonRow = { id: string; firstName: string; lastName: string; mobilePhone: string; removed?: boolean; smsOptedOut?: boolean };

function harness(people: PersonRow[], accounts: Record<string, { userId: string; email?: string }> = {}) {
  const counts: Record<string, number> = {};
  const users: Record<string, User> = { u9: { id: "u9", email: null, firstName: "Kim" } };
  const savedUserChurches: { userId: string; churchId: string; personId: string }[] = [];
  const repos = {
    church: { loadById: mock.fn(async () => ({ id: "c1", name: "Grace Church" })) },
    person: {
      loadIdsByMobileDigits: mock.fn(async (_c: string, digits: string) => people.filter((p) => p.mobilePhone.replace(/\D/g, "").endsWith(digits)).map((p) => p.id)),
      loadByIds: mock.fn(async (_c: string, ids: string[]) => people.filter((p) => ids.includes(p.id)))
    },
    userChurch: {
      loadByPersonId: mock.fn(async (personId: string) => (accounts[personId] ? { userId: accounts[personId].userId, email: accounts[personId].email } : null)),
      save: mock.fn(async (uc: { userId: string; churchId: string; personId: string }) => { savedUserChurches.push(uc); return uc; })
    },
    user: {
      load: mock.fn(async (id: string) => users[id] || null),
      save: mock.fn(async (u: User) => { if (!u.id) u.id = "u-new"; users[u.id] = u; return u; })
    },
    userMfa: { isEnabled: mock.fn(async () => false) },
    loginAttempt: {
      loadCount: mock.fn(async (key: string) => counts[key] ?? 0),
      increment: mock.fn(async (key: string) => { counts[key] = (counts[key] ?? 0) + 1; }),
      clear: mock.fn(async (keys: string[]) => { keys.forEach((k) => delete counts[k]); })
    }
  };
  const controller = new UserController();
  Object.assign(controller, {
    repos,
    logger: { error: mock.fn() },
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status }),
    denyAccess: (errors: string[]) => ({ obj: { errors }, status: 401 }),
    error: (errors: string[]) => ({ obj: { errors }, status: 500 }),
    getUserChurches: mock.fn(async () => [{ church: { id: "c1", name: "Grace Church" }, person: { id: "p1" } }])
  });
  const request = (body: Record<string, unknown>) => ({ body, query: {}, headers: {}, socket: { remoteAddress: "1.1.1.1" } }) as unknown as express.Request;
  const ask = async (phone = "(555) 123-4567") => (await controller.requestPhoneCode(request({ churchId: "c1", phone }) as never, res)) as Result;
  const codeFromText = () => (sent[sent.length - 1]?.text.match(/^(\d{6})/) || [])[1] || "";
  const verify = async (phoneToken: string, code: string, personId?: string) => (await controller.loginWithPhoneCode(request({ phoneToken, code, personId }) as never, res)) as Result;
  return { controller, repos, ask, verify, codeFromText, savedUserChurches, counts };
}

const kim: PersonRow = { id: "p1", firstName: "Kim", lastName: "Lee", mobilePhone: "555-123-4567" };

describe("phone sign-in helper", () => {
  it("reads US numbers with or without +1 and refuses short ones", () => {
    assert.equal(PhoneSignInHelper.digits("+1 (555) 123-4567"), "5551234567");
    assert.equal(PhoneSignInHelper.digits("555.123.4567"), "5551234567");
    assert.equal(PhoneSignInHelper.digits("123-4567"), null);
  });

  it("a token only works for its own code, unaltered and in time", () => {
    const now = Date.now();
    const token = PhoneSignInHelper.makeToken("s", "c1", "5551234567", "123456", now);
    const payload = PhoneSignInHelper.readToken("s", token, now)!;
    assert.ok(payload);
    assert.equal(PhoneSignInHelper.codeMatches("s", payload, "123456"), true);
    assert.equal(PhoneSignInHelper.codeMatches("s", payload, "123457"), false);
    assert.equal(PhoneSignInHelper.readToken("other-secret", token, now), null);
    assert.equal(PhoneSignInHelper.readToken("s", token, now + 11 * 60 * 1000), null);
    const [body, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), p: "5559999999" })).toString("base64url") + "." + sig;
    assert.equal(PhoneSignInHelper.readToken("s", forged, now), null);
  });

  it("the token does not carry the code in any readable form", () => {
    const token = PhoneSignInHelper.makeToken("s", "c1", "5551234567", "424242");
    assert.ok(!Buffer.from(token.split(".")[0], "base64url").toString().includes("424242"));
  });

  it("masks an email address", () => {
    assert.equal(PhoneSignInHelper.maskEmail("jordan@example.com"), "j•••@example.com");
  });
});

describe("UserController phone sign-in", () => {
  beforeEach(() => { sent.length = 0; canText = true; });

  it("texts a code to a number on file and signs the person in with a new phone-only account", async () => {
    const h = harness([kim]);
    const asked = await h.ask();
    assert.equal(asked.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "5551234567");
    assert.match(sent[0].text, /^\d{6} is your Grace Church sign-in code/);
    const result = await h.verify(asked.obj!.phoneToken!, h.codeFromText());
    assert.equal(result.status, 200);
    assert.equal(result.obj!.user!.id, "u-new");
    assert.equal(result.obj!.user!.email, null);
    assert.deepEqual(h.savedUserChurches, [{ userId: "u-new", churchId: "c1", personId: "p1" }]);
  });

  it("answers the same for a number nobody has, and texts nothing", async () => {
    const h = harness([kim]);
    const asked = await h.ask("555-000-0000");
    assert.equal(asked.status, 200);
    assert.ok(asked.obj!.phoneToken);
    assert.equal(sent.length, 0);
  });

  it("refuses when the church can't text yet", async () => {
    canText = false;
    const h = harness([kim]);
    const asked = await h.ask();
    assert.equal(asked.status, 400);
    assert.equal(asked.obj!.textingAvailable, false);
  });

  it("a wrong code fails, and a used code can't be used twice", async () => {
    const h = harness([kim]);
    const asked = await h.ask();
    const code = h.codeFromText();
    const wrong = code === "000000" ? "111111" : "000000";
    assert.equal((await h.verify(asked.obj!.phoneToken!, wrong)).status, 400);
    assert.equal((await h.verify(asked.obj!.phoneToken!, code)).status, 200);
    assert.equal((await h.verify(asked.obj!.phoneToken!, code)).status, 400);
  });

  it("stops after too many wrong codes, even with the right one", async () => {
    const h = harness([kim]);
    const asked = await h.ask();
    const code = h.codeFromText();
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 10; i++) await h.verify(asked.obj!.phoneToken!, wrong);
    const result = await h.verify(asked.obj!.phoneToken!, code);
    assert.equal(result.status, 429);
  });

  it("an account with an email gets a reminder text, not a code", async () => {
    const h = harness([kim], { p1: { userId: "u1", email: "kim@example.com" } });
    await h.ask();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /signs in with your email \(k•••@example\.com\)/);
    assert.doesNotMatch(sent[0].text, /\d{6}/);
  });

  it("a family sharing one phone picks who is signing in after the right code", async () => {
    const h = harness([kim, { id: "p2", firstName: "Sam", lastName: "Lee", mobilePhone: "5551234567" }]);
    const asked = await h.ask();
    const code = h.codeFromText();
    const pick = await h.verify(asked.obj!.phoneToken!, code);
    assert.deepEqual(pick.obj!.choosePerson, [{ id: "p1", name: "Kim Lee" }, { id: "p2", name: "Sam Lee" }]);
    const result = await h.verify(asked.obj!.phoneToken!, code, "p2");
    assert.equal(result.status, 200);
    assert.deepEqual(h.savedUserChurches, [{ userId: "u-new", churchId: "c1", personId: "p2" }]);
  });

  it("someone not on that phone can't be picked", async () => {
    const h = harness([kim, { id: "p2", firstName: "Sam", lastName: "Lee", mobilePhone: "5551234567" }]);
    const asked = await h.ask();
    const result = await h.verify(asked.obj!.phoneToken!, h.codeFromText(), "p-someone-else");
    assert.ok(result.obj!.choosePerson);
    assert.equal(h.savedUserChurches.length, 0);
  });

  it("signs back in to the same phone-only account the second time", async () => {
    const h = harness([kim], { p1: { userId: "u9" } });
    const asked = await h.ask();
    const result = await h.verify(asked.obj!.phoneToken!, h.codeFromText());
    assert.equal(result.obj!.user!.id, "u9");
    assert.equal(h.savedUserChurches.length, 0);
  });

  it("people who opted out of texts get nothing", async () => {
    const h = harness([{ ...kim, smsOptedOut: true }]);
    await h.ask();
    assert.equal(sent.length, 0);
  });

  it("limits how many texts one number can be sent", async () => {
    const h = harness([kim]);
    for (let i = 0; i < 5; i++) assert.equal((await h.ask()).status, 200);
    assert.equal((await h.ask()).status, 429);
    assert.equal(sent.length, 5);
  });
});
