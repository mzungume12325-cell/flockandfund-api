import { Environment } from "./Environment.js";

export class AppUrlHelper {
  /** The church's member-site origin. B1APP_ROOT may hold a {subdomain} template (hosted) or a bare origin (self-hosted). */
  static b1AppUrl(subDomain: string): string {
    const template = Environment.b1AppRoot || "https://{subdomain}.flockandfund.com";
    return template.split("{subdomain}").join(subDomain).replace(/\/$/, "");
  }

  /** The same address without https://, for links and comparisons: grace.flockandfund.com */
  static siteHost(subDomain: string): string {
    return AppUrlHelper.b1AppUrl(subDomain).replace(/^https?:\/\//i, "").toLowerCase();
  }

  /** True for our own hosted addresses (the bare domain and every church under it), taken from B1APP_ROOT. */
  static isSiteHost(host: string): boolean {
    const base = AppUrlHelper.siteHost("").replace(/^\./, "").replace(/[:/].*$/, "");
    const h = (host || "").toLowerCase();
    return !!base && base.includes(".") && (h === base || h.endsWith("." + base));
  }
}
