const Settings = require('../models/Settings');
const Template = require('../models/Template');
const { emailVarsFor } = require('./profileCard/core');

// PORT of client/src/lib/format.ts renderTemplate() and js/app.js:214-232.
// Kept behaviourally identical, including `name.split(' ')[0]` (FIRST name only)
// and the builtins-then-customs ordering.
//
// Duplicated rather than shared because the client is ESM/TS and the server is
// CJS — sharing would mean a build-system change. IF YOU EDIT format.ts, EDIT
// THIS. A drift here shows up as a campaign email that differs from its preview.
//
// Exists because SendJob.items need fully-rendered subject/body, and until now
// the ONLY renderer lived in the browser (Step 3 posts finished strings). A
// cron-driven release has no browser.

// The card footer, one line: the card's links that the email doesn't already
// contain (a signature often has LinkedIn and GitHub), then "View my profile
// card". IDENTICAL to cardFooter() in client/src/lib/format.ts — edit both.
const MD_LINK = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
const normUrl = (u) => String(u).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
function cardFooter(body, links, cardLink) {
  const present = new Set((String(body).match(/https?:\/\/[^\s)\]<>"']+/g) || []).map(normUrl));
  const kept = [...String(links).matchAll(MD_LINK)].filter(m => !present.has(normUrl(m[2]))).map(m => m[0]);
  const parts = [...kept, cardLink].filter(Boolean);
  return parts.length ? `\n\n${parts.join(' · ')}` : '';
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Load everything the renderer needs, ONCE PER RUN.
 *
 * The Settings projection MUST exclude resume.data — the singleton holds a
 * Buffer, and pulling it once per contact would be catastrophic.
 *
 * @param {{templateKey: string, userId: import('mongoose').Types.ObjectId}} opts
 * @returns {Promise<{template: object|null, sender: {name: string, company: string,
 *                    vars: Array<{re: RegExp, value: string}>}}>}
 */
async function loadRenderContext({ templateKey, userId }) {
  const [settings, template, cardVars] = await Promise.all([
    Settings.findOne({ userId }, { senderName: 1, senderCompany: 1, customVariables: 1 }).lean(),
    Template.findOne({ userId, key: templateKey }, { key: 1, name: 1, subject: 1, body: 1, appendCard: 1, cardVariant: 1 }).lean(),
    // {{profileLink}} / {{profileLinks}} from the profile card. Applied like custom
    // variables (the client does the same with Sender.profileVars in format.ts).
    emailVarsFor(userId),
  ]);

  return {
    template: template || null,
    sender: {
      name:    (settings && settings.senderName)    || '',
      company: (settings && settings.senderCompany) || '',
      // Regexes compiled ONCE, not once per contact per variable. The key is
      // escaped defensively: routes/settings.js already validates keys against
      // /^[a-zA-Z][a-zA-Z0-9_]*$/, so this is inert today, but it's free.
      vars: [...cardVars, ...((settings && settings.customVariables) || [])].map(v => ({
        key: v.key,
        re: new RegExp(`{{${escapeRe(v.key)}}}`, 'g'),
        value: v.value || '',
      })),
    },
  };
}

/**
 * Render one contact's email. NEVER throws — one malformed row must not take out
 * the whole day's batch. Returns PLAIN TEXT: inngest-fns.js bodyToHtml() runs on
 * item.body at send time, so escaping here would double-escape the output.
 *
 * @param {{subject: string, body: string}|null} template
 * @param {{name?: string, company?: string, role?: string, sentSubject?: string, jobTitle?: string, jobUrl?: string}} contact
 * @param {{name: string, company: string, vars: Array<{re: RegExp, value: string}>}} sender
 * @param {Array<{k: string, v: string}>} [extraVars] per-row values from the sheet's
 *        unmapped columns. Nothing populates this as a variable source yet; the
 *        parameter exists so adding {{industry}} from a column is a UI change
 *        rather than a migration on a spreadsheet you no longer have.
 * @returns {{subject: string, body: string}}
 */
/**
 * A body line that uses {{jobLink}} is dropped whole when the contact has no job
 * URL, so "Job: {{jobLink}}" never goes out as a dangling "Job:". IDENTICAL to
 * withoutEmptyJobLink() in client/src/lib/format.ts.
 */
function withoutEmptyJobLink(body, c) {
  const str = String(body == null ? '' : body);
  if ((c && c.jobUrl) || !str.includes('{{jobLink}}')) return str;
  return str.split('\n').filter(line => !line.includes('{{jobLink}}')).join('\n');
}

function renderTemplate(template, contact, sender, extraVars) {
  if (!template) return { subject: '', body: '' };

  const c = contact || {};
  const first = String(c.name || '').split(' ')[0];

  const replace = (str) => {
    let out = String(str == null ? '' : str)
      .replace(/{{name}}/g, first)
      .replace(/{{company}}/g, c.company || '')
      .replace(/{{role}}/g, c.role || '')
      // Only contacts from a Naukri job carry jobTitle; a template without the
      // variable renders exactly as before.
      .replace(/{{jobTitle}}/g, c.jobTitle || '')
      .replace(/{{jobLink}}/g, c.jobUrl || '')
      .replace(/{{sender}}/g, sender.name)
      .replace(/{{senderCompany}}/g, sender.company)
      .replace(/{{sentSubject}}/g, c.sentSubject || '');
    for (const v of sender.vars) out = out.replace(v.re, v.value);
    for (const e of (extraVars || [])) {
      if (!e || !e.k) continue;
      out = out.replace(new RegExp(`{{${escapeRe(e.k)}}}`, 'g'), e.v || '');
    }
    // Same as format.ts: a sender built without the card's values still blanks them.
    return out.replace(/{{profile(?:Links?|CardLink)(?::[a-z0-9-]+)?}}/g, '');
  };

  // The card footer is two variables on their own lines. When the card is
  // unpublished or has no links they render blank, so trailing space is trimmed.
  // A template set to a card version links to that version (core.js emailVars).
  // A version deleted since the template was saved falls back to the main card.
  const hasVersion = template.cardVariant && (sender.vars || []).some(v => v.key === `profileLink:${template.cardVariant}`);
  const forVersion = (str) => (hasVersion
    ? String(str == null ? '' : str).replace(/{{(profileLink|profileCardLink)}}/g, (_, k) => `{{${k}:${template.cardVariant}}}`)
    : str);
  const render = (str) => replace(forVersion(str));
  const subject = render(template.subject);
  const out = render(withoutEmptyJobLink(template.body, c));
  if (!template.appendCard) return { subject, body: out };
  return { subject, body: `${String(out).trimEnd()}${cardFooter(out, render('{{profileLinks}}'), render('{{profileCardLink}}'))}` };
}

module.exports = { loadRenderContext, renderTemplate, cardFooter };
