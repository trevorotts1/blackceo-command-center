import { Buffer } from 'node:buffer';
import QRCode from 'qrcode';
import { publishedSection } from '../templates/hero';
import { styles } from '../templates/styles';
import { browser, draftIssue } from '../templates/browser';

const pageKeys = new Set(['visitScope', 'prefix', 'number', 'publicBase', 'revision', 'companyName', 'answers']);
const answerKeys = new Set([
  'style', 'offer', 'founder', 'facts', 'draft', 'domain', 'path', 'quote', 'attribution', 'quoteRights',
  'customLayout', 'customAlign', 'customHierarchy', 'customSpacing', 'customCtaShape', 'customCtaPosition',
  'customBackground', 'customButton', 'customHeadline', 'customSupporting',
]);

function publicUrl(value: string): URL {
  if (typeof value !== 'string' || !/^https:\/\/[^\s\\?#]+$/.test(value) || value.length > 4096)
    throw new Error('A permanent HTTPS URL is required');
  const url = new URL(value);
  if (url.username || url.password || url.port) throw new Error('Invalid public URL');
  return url;
}

async function desktopCodes(destination: string) {
  const codes = await Promise.all(Array.from('ABCDU', async variant => {
    const svg = await QRCode.toString(destination + '&creative=' + variant, {
      type: 'svg', margin: 4, errorCorrectionLevel: 'M',
    });
    const data = Buffer.from(svg, 'utf8').toString('base64');
    return `<span data-qr="${variant}" hidden><img alt="Scan to open on your phone" src="data:image/svg+xml;base64,${data}"></span>`;
  }));
  return `<aside class="ats-qr">Open this on your phone${codes.join('')}</aside>`;
}

// Node only. The service handler authenticates the installation and accepts a
// projection of the frozen campaign. No provider calls or per-tenant globals.
export async function render(job: Record<string, any>, photoUrl: string): Promise<string> {
  const { prefix, number, visitScope, publicBase, revision, companyName, answers } = job;
  if (Object.keys(job).some(key => !pageKeys.has(key)) ||
      !answers || typeof answers !== 'object' || Array.isArray(answers) ||
      Object.entries(answers).some(([key, value]) =>
        !answerKeys.has(key) || typeof value !== 'string' || value.length > 5000) ||
      typeof answers.domain !== 'string' || typeof answers.path !== 'string' ||
      !Number.isSafeInteger(revision) || revision < 1 ||
      typeof prefix !== 'string' || !/^[A-Z0-9]{4}$/.test(prefix) ||
      typeof number !== 'string' || !/^\+[1-9]\d{7,14}$/.test(number) ||
      typeof visitScope !== 'string' || !/^[a-f0-9]{48}$/.test(visitScope))
    throw new Error('Invalid page binding');

  if (draftIssue(answers.draft)) throw new Error('Invalid customer message');
  const relay = publicUrl(publicBase);
  if (relay.origin + '/api/ad-to-text' !== publicBase) throw new Error('Invalid visit relay');
  if (photoUrl !== '') publicUrl(photoUrl);
  const site = publicUrl('https://' + answers.domain);
  if (site.hostname !== answers.domain || !/^\/[a-zA-Z0-9_-]+$/.test(answers.path))
    throw new Error('Invalid campaign URL');
  const content = publishedSection(companyName, answers, photoUrl, number);
  const scope = 'ats-' + visitScope.slice(0, 16);
  const qr = await desktopCodes(site.origin + answers.path + '?revision=' + revision);
  // Keep the executable block static. Escape JSON for an HTML script context,
  // including markup delimiters in user-provided text and Unicode separators.
  const config = JSON.stringify({
    prefix, number, message: answers.draft, visitScope, endpoint: publicBase + '/visits',
  }).replace(/[<>&\u2028\u2029]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  return `<style>${styles}</style><div class="ats-frame ats-live" id="${scope}">
${content}${qr}
</div><script>(function(root,config){${browser}
})(document.getElementById("${scope}"),${config});</script>`;
}
