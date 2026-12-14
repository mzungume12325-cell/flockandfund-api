// Flock & Fund: B1's email template ends with ChurchApps' own support address, phone number and app links.
// Our churches must not be sent there, so the footer is swapped as the template is read. The template itself
// stays in B1's package, so their layout fixes still reach us.
import { EmailHelper } from "@churchapps/apihelper";

type Reader = (templateFile?: string) => string;
const B1_BLUE = /#0288d1/gi;
const NAVY = "#2B4C7E";

export function brandTemplate(html: string, supportEmail?: string): string {
  const ours = supportEmail && !/churchapps\.org/i.test(supportEmail) ? supportEmail.trim() : "";
  const help = `<h3 class="heading">Flock &amp; Fund</h3>
                        <ul>${ours ? `
                          <li><span class="text"><a href="mailto:${ours}">${ours}</a></span></li>` : ""}
                          <li><span class="text"><a href="https://flockandfund.com">flockandfund.com</a></span></li>
                        </ul>`;
  return html
    .replace(/<h3 class="heading">Contact Support<\/h3>\s*<ul>[\s\S]*?<\/ul>/, help)
    .replace(/<h3 class="heading">Explore Our Apps<\/h3>\s*<ul>[\s\S]*?<\/ul>/, '<p class="text" style="margin: 0;">Made for His glory</p>')
    .replace(B1_BLUE, NAVY);
}

/** Call once at start-up. */
export function installMailBranding(supportEmail?: string): void {
  const helper = EmailHelper as unknown as { readTemplate: Reader; fhgBranded?: boolean };
  if (helper.fhgBranded) return;
  const original = helper.readTemplate.bind(EmailHelper);
  helper.readTemplate = (templateFile) => brandTemplate(original(templateFile), supportEmail);
  helper.fhgBranded = true;
}
