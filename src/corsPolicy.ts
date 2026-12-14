// Flock & Fund: which websites may call this server from a browser.
//
// CORS_ORIGINS is a comma-separated list, for example
//   https://flockandfund.com,https://*.flockandfund.com,http://localhost:3101
// "*." stands for any subdomain (each church's member site has its own). When the variable is not
// set, every site is allowed, which is B1's stock behaviour. Phone apps, Stripe's webhooks and other
// servers send no Origin and are never affected: this only limits other people's web pages.

export function parseOrigins(value: string | undefined): string[] | null {
  const list = (value ?? "").split(",").map((s) => s.trim().toLowerCase().replace(/\/+$/, "")).filter(Boolean);
  return list.length ? list : null;
}

export function originAllowed(origin: string | undefined, allowed: string[] | null): boolean {
  if (!allowed || !origin) return true;
  const o = origin.toLowerCase().replace(/\/+$/, "");
  return allowed.some((a) => {
    if (a === o) return true;
    const star = a.indexOf("://*.");
    if (star < 0) return false;
    const scheme = a.slice(0, star + 3);
    const suffix = a.slice(star + 4); // ".example.com", port included if given
    return o.startsWith(scheme) && o.endsWith(suffix) && o.length > scheme.length + suffix.length && !o.slice(scheme.length, o.length - suffix.length).includes("/");
  });
}
