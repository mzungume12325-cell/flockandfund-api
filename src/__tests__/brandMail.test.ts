import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EmailHelper } from "@churchapps/apihelper";
import { brandTemplate, installMailBranding } from "../brandMail.js";

const read = (f?: string) => (EmailHelper as unknown as { readTemplate: (f?: string) => string }).readTemplate(f);

describe("email footer", () => {
  it("B1's own template still has the parts we swap (fails if an upgrade moves them)", () => {
    const raw = read("EmailTemplate.html");
    assert.match(raw, /<h3 class="heading">Contact Support<\/h3>/);
    assert.match(raw, /<h3 class="heading">Explore Our Apps<\/h3>/);
  });

  it("sends nobody to ChurchApps or B1, and keeps the slots the sender fills in", () => {
    const html = brandTemplate(read("EmailTemplate.html"), "help@flockandfund.com");
    for (const gone of [
      "churchapps.org", "994-2638", "19189942638", "b1.church", "freeshow", "lessons.church", "votd.org", "Explore Our Apps", "#0288d1"
    ]) assert.ok(!html.toLowerCase().includes(gone.toLowerCase()), gone);
    assert.match(html, /mailto:help@flockandfund\.com/);
    assert.match(html, /flockandfund\.com<\/a>/);
    assert.match(html, /Made for His glory/);
    assert.ok(html.includes("{appLink}") && html.includes("{contents}"));
  });

  it("shows no support address rather than ChurchApps' when ours is not set", () => {
    const html = brandTemplate(read("EmailTemplate.html"), "support@churchapps.org");
    assert.ok(!html.includes("mailto:"));
    assert.match(html, /flockandfund\.com<\/a>/);
  });

  it("once installed, every email read through B1's helper gets our footer", () => {
    installMailBranding("help@flockandfund.com");
    installMailBranding("help@flockandfund.com");
    for (const f of ["EmailTemplate.html", "ChurchEmailTemplate.html"]) assert.ok(!/churchapps\.org|b1\.church/i.test(read(f)), f);
  });
});
