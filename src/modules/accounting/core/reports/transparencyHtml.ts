// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { TransparencyReport } from "./transparency.js";
import { money } from "./boardPackHtml.js";

// The "Open books" page as one standalone HTML file, built from the Figma design (Website
// (landing) > Transparency, node 8:2): header with the Flock & Fund lockup, the month's three
// figures, what it cost to run, where the rest went (with the costs/missionaries bar), and the CSV
// download. Self-contained (inline CSS and logo) so it can be dropped on any static host.
// Everything from the ledger (account and payee names, memos) is escaped.

export interface TransparencyHtmlOptions {
  /** Under "Fees collected", e.g. "From 3 churches, 1,912 gifts" (the ledger doesn't count churches). */
  feesNote?: string;
  /** Under "Our costs", e.g. "Hosting, email, support". Defaults to the cost lines' names. */
  costsNote?: string;
  /** Link for the CSV of every ledger line, e.g. "2026-11.csv". */
  csvHref: string;
  /** Link back to the site's home page. */
  homeHref?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shortDate = (iso: string) => `${SHORT[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}`;

const MARK = `<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M26 58V24C26 13 34 7 42 9C49 11 51 19 47 24C44 28 38 27 37 23" fill="none" stroke="#2B4C7E" stroke-width="6" stroke-linecap="round"/><ellipse cx="42" cy="40" rx="9" ry="9" fill="#C8922A"/><ellipse cx="42" cy="40" rx="5" ry="5" fill="none" stroke="#FFFFFF" stroke-opacity=".55" stroke-width="1.5"/></svg>`;

const CSS = `
:root{--bg:#FBFAF8;--surface:#FFF;--brand:#2B4C7E;--brand-subtle:#EEF2F8;--text:#1A1917;--muted:#6B675F;--accent:#C8922A;--accent-text:#8C6417;--success:#23633E;--border:#DCD8CF}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--brand)}.wrap{max-width:1184px;margin:0 auto;padding:0 48px}
header{height:60px;display:flex;align-items:center;gap:20px}
.logo{display:inline-flex;align-items:center;gap:8px;text-decoration:none;color:var(--brand);font:600 22px/1 "Source Serif 4",Georgia,serif;white-space:nowrap}
.logo svg{width:34px;height:34px}.logo em{font-style:normal;color:var(--accent)}
nav a{color:var(--muted);text-decoration:none;font-size:15px;margin-left:12px}nav a.on{color:var(--brand);font-weight:600}
.hero{background:var(--brand-subtle);padding:48px 0}
.eyebrow{font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--brand);margin:0 0 12px}
h1{font:600 38px/1.15 "Source Serif 4",Georgia,serif;margin:0 0 16px}
.lede{color:var(--muted);max-width:760px;margin:0}
.draft{display:inline-block;background:#FBF1DC;color:var(--accent-text);border-radius:6px;padding:2px 8px;font-size:13px;font-weight:600;margin-left:8px}
main.wrap{padding-top:48px;padding-bottom:48px}
.cards{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-bottom:24px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:24px}
.label{font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.big{font-size:24px;font-weight:600;margin:6px 0}.note{color:var(--muted);font-size:14px}.good{color:var(--success)}
.two{display:grid;grid-template-columns:1fr 1fr;gap:24px;align-items:start}
h2{font-size:20px;font-weight:600;margin:0 0 20px}
.row{display:flex;justify-content:space-between;gap:16px;padding:14px 0;color:var(--muted)}.row span:last-child{color:var(--text);font-variant-numeric:tabular-nums}
.row.total{border-top:1px solid var(--border);color:var(--text);font-weight:600;margin-top:8px}
.gift{display:flex;justify-content:space-between;gap:16px;margin-bottom:16px}.gift b{font-weight:600}.gift .amt{font-size:20px;font-weight:600;color:var(--success);white-space:nowrap}
.bar{display:flex;height:12px;border-radius:6px;overflow:hidden;background:var(--brand);margin:20px 0 12px}.bar i{background:var(--accent);display:block}
.key{display:flex;gap:16px;font-size:14px}.key span::before{content:"";display:inline-block;width:10px;height:10px;margin-right:6px;vertical-align:-1px}
.key .c{color:var(--accent-text)}.key .c::before{background:var(--accent-text)}.key .m{color:var(--brand)}.key .m::before{background:var(--brand)}
.foot{display:flex;justify-content:space-between;align-items:center;gap:24px;margin-top:32px;color:var(--muted)}
.btn{border:1.5px solid var(--brand);border-radius:8px;padding:16px 24px;color:var(--brand);font-weight:600;text-decoration:none;white-space:nowrap}
.small{font-size:13px;color:var(--muted);margin-top:24px}
@media(max-width:760px){.wrap{padding:0 20px}h1{font-size:30px}.cards,.two{grid-template-columns:1fr}.foot{flex-direction:column;align-items:flex-start}nav{display:none}}
`;

export function transparencyHtml(r: TransparencyReport, opts: TransparencyHtmlOptions): string {
  const m = (c: number) => money(c, false, r.currency.toUpperCase());
  const monthYear = `${MONTHS[r.month - 1]} ${r.year}`;
  const costsNote = opts.costsNote ?? (r.costs.map((c) => c.name).slice(0, 3).join(", ") || "None this month");
  const costShare = r.costsCents + r.givenCents > 0 ? Math.round((r.costsCents / (r.costsCents + r.givenCents)) * 100) : 0;
  const costRows = r.costs.map((c) => `<div class="row"><span>${esc(c.name)}</span><span>${m(c.cents)}</span></div>`).join("");
  const gifts = r.gifts.length
    ? r.gifts.map((g) => `<div class="gift"><div><b>${esc(g.payee ?? g.memo ?? "Missionary support")}</b><div class="note">Sent ${shortDate(g.date)}${g.payee && g.memo ? ` · ${esc(g.memo)}` : ""}</div></div><div class="amt">${m(g.cents)}</div></div>`).join("")
    : `<p class="note">Nothing was sent to missionaries this month.</p>`;
  const held = r.heldOverCents === 0 ? "" : r.heldOverCents > 0
    ? `<div class="row"><span>Kept for next month's costs</span><span>${m(r.heldOverCents)}</span></div>`
    : `<div class="row"><span>Given from earlier months' fees</span><span>${m(-r.heldOverCents)}</span></div>`;
  const csvName = `${MONTHS[r.month - 1]}`;

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Open books · ${esc(monthYear)} · Flock &amp; Fund</title>
<meta name="description" content="Where every dollar of the Flock &amp; Fund platform fee went in ${esc(monthYear)}: fees collected, our costs, and what was given to Assemblies of God missionaries.">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Source+Serif+4:opsz,wght@8..60,600&display=swap" rel="stylesheet">
<style>${CSS}</style></head><body>
<header class="wrap"><a class="logo" href="${esc(opts.homeHref ?? "/")}">${MARK}<span>Flock <em>&amp;</em> Fund</span></a>
<nav><a href="${esc(opts.homeHref ?? "/")}#who">For churches</a><a href="${esc(opts.homeHref ?? "/")}#pricing">Pricing</a><a class="on" href="#">Open books</a></nav></header>
<section class="hero"><div class="wrap">
<p class="eyebrow">Open books · ${esc(monthYear)}${r.draft ? `<span class="draft">Draft: the month isn't closed yet</span>` : ""}</p>
<h1>Where every dollar of our fee went</h1>
<p class="lede">The church software is free. A small fee on online card gifts pays for it. After our costs, everything left goes to Assemblies of God missionaries. We publish the numbers every month.</p>
</div></section>
<main class="wrap">
<div class="cards">
<div class="card"><div class="label">Fees collected</div><div class="big">${m(r.feesCents)}</div><div class="note">${esc(opts.feesNote ?? `In ${MONTHS[r.month - 1]}`)}</div></div>
<div class="card"><div class="label">Our costs</div><div class="big">${m(r.costsCents)}</div><div class="note">${esc(costsNote)}</div></div>
<div class="card"><div class="label">Given to missionaries</div><div class="big">${m(r.givenCents)}</div><div class="note good">${r.feesCents > 0 ? `${r.givenPercent}% of every fee dollar` : "No fees yet"}</div></div>
</div>
<div class="two">
<div class="card"><h2>What it cost to run</h2>${costRows || `<p class="note">No costs this month.</p>`}<div class="row total"><span>Total costs</span><span>${m(r.costsCents)}</span></div>${held}</div>
<div class="card"><h2>Where the rest went</h2>${gifts}
${r.costsCents + r.givenCents > 0 ? `<div class="bar" role="img" aria-label="Costs ${costShare}%, missionaries ${100 - costShare}%"><i style="width:${costShare}%"></i></div>
<div class="key"><span class="c">Costs ${costShare}%</span><span class="m">Missionaries ${100 - costShare}%</span></div>` : ""}</div>
</div>
<div class="foot"><span>Every line ties to our own fund-accounting ledger, and anyone can download it.</span><a class="btn" href="${esc(opts.csvHref)}" download>Download ${esc(csvName)} (CSV)</a></div>
<p class="small">Made for His glory by For His Glory, a ministry. “Whatever you do, do it all for the glory of God.” 1 Corinthians 10:31</p>
</main></body></html>
`;
}
