import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { originAllowed, parseOrigins } from "../corsPolicy.js";

describe("which websites may call the server", () => {
  it("allows everyone when no list is set, as stock B1 does", () => {
    assert.equal(parseOrigins(undefined), null);
    assert.equal(parseOrigins(" , "), null);
    assert.equal(originAllowed("https://anything.example", null), true);
  });

  it("allows listed sites and church subdomains, and nothing that only looks like them", () => {
    const list = parseOrigins("https://flockandfund.com, https://*.flockandfund.com/ ,http://localhost:3101");
    for (const ok of ["https://flockandfund.com", "https://admin.flockandfund.com", "https://grace.flockandfund.com", "https://ADMIN.flockandfund.com", "http://localhost:3101"]) {
      assert.equal(originAllowed(ok, list), true, ok);
    }
    for (const no of ["https://evil.com", "https://flockandfund.com.evil.com", "https://evilflockandfund.com", "http://admin.flockandfund.com", "http://localhost:3000", "https://evil.com/.flockandfund.com"]) {
      assert.equal(originAllowed(no, list), false, no);
    }
  });

  it("never blocks callers that send no Origin (phone apps, Stripe, other servers)", () => {
    assert.equal(originAllowed(undefined, parseOrigins("https://flockandfund.com")), true);
  });
});
