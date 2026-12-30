// Automatic emails about manuscripts.
//
//   Authors:  submission received, revision received, every decision (under review,
//             revision requested, accepted, rejected, published), with the editor's comments
//   Editors:  new submission, revision received, reviewer accepted/declined, review submitted
//   Reviewers: invitation, revised version ready to review
//
// Peer review is double-blind: emails to authors never name reviewers, and emails to
// reviewers never name authors.
//
// Sending happens in the background: a slow or failing mail server never delays or
// fails the action that caused the email. Failures are logged.
// Set EMAIL_NOTIFICATIONS=false to turn these emails off (password-reset emails still go out).
const sendEmail = require('./sendEmail');
const User = require('../models/User');

const JOURNAL = 'Journal of AI Enabled Innovation and Discovery';
const SHORT = 'JAIEID';

const siteUrl = () => (process.env.SITE_URL || process.env.FRONTEND_URL || 'https://www.jaieid.com').replace(/\/+$/, '');
const enabled = () => String(process.env.EMAIL_NOTIFICATIONS || 'true').toLowerCase() !== 'false';

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const validEmail = (e) => typeof e === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim());
const uniqueEmails = (list) => {
  const seen = new Set();
  return list
    .filter(validEmail)
    .map((e) => e.trim())
    .filter((e) => (seen.has(e.toLowerCase()) ? false : seen.add(e.toLowerCase())));
};

const label = (article) => article.manuscriptId || 'your manuscript';
const titleOf = (article) => String(article.title || 'Untitled manuscript');

// One email as plain text and HTML.
//   paragraphs: text lines; details: [label, value] rows; quote: long text such as comments;
//   button: { label, url }
function compose({ greeting, paragraphs = [], details = [], quoteTitle, quote, button, closing }) {
  const text = [
    greeting,
    '',
    ...paragraphs.flatMap((p) => [p, '']),
    ...details.map(([k, v]) => `${k}: ${v}`),
    details.length ? '' : null,
    quote ? `${quoteTitle || 'Comments'}:\n${quote}\n` : null,
    button ? `${button.label}: ${button.url}\n` : null,
    closing || `Kind regards,\nEditorial Office\n${JOURNAL} (${SHORT})\n${siteUrl()}`,
  ].filter((l) => l !== null).join('\n');

  const html = `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:24px 0;"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;">
<tr><td style="background:#065f46;padding:20px 28px;color:#ffffff;">
  <div style="font-size:20px;font-weight:bold;letter-spacing:1px;">${SHORT}</div>
  <div style="font-size:13px;opacity:.9;">${JOURNAL}</div>
</td></tr>
<tr><td style="padding:28px;font-size:15px;line-height:1.6;">
  <p style="margin:0 0 16px;">${escapeHtml(greeting)}</p>
  ${paragraphs.map((p) => `<p style="margin:0 0 16px;">${escapeHtml(p)}</p>`).join('\n  ')}
  ${details.length ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px;font-size:14px;border-collapse:collapse;">
    ${details.map(([k, v]) => `<tr><td style="padding:4px 16px 4px 0;color:#475569;vertical-align:top;white-space:nowrap;">${escapeHtml(k)}</td><td style="padding:4px 0;font-weight:bold;">${escapeHtml(v)}</td></tr>`).join('\n    ')}
  </table>` : ''}
  ${quote ? `<div style="margin:0 0 20px;padding:14px 16px;background:#f8fafc;border-left:4px solid #047857;font-size:14px;white-space:pre-wrap;"><div style="font-size:12px;font-weight:bold;text-transform:uppercase;color:#475569;margin-bottom:6px;">${escapeHtml(quoteTitle || 'Comments')}</div>${escapeHtml(quote)}</div>` : ''}
  ${button ? `<p style="margin:24px 0;"><a href="${escapeHtml(button.url)}" style="background:#047857;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:bold;font-size:14px;display:inline-block;">${escapeHtml(button.label)}</a></p>` : ''}
  <p style="margin:24px 0 0;white-space:pre-line;">${escapeHtml(closing || `Kind regards,\nEditorial Office\n${JOURNAL} (${SHORT})`)}</p>
</td></tr>
<tr><td style="padding:16px 28px;background:#f8fafc;font-size:12px;color:#64748b;">
  This is an automatic message from <a href="${escapeHtml(siteUrl())}" style="color:#047857;">${escapeHtml(siteUrl().replace(/^https?:\/\//, ''))}</a>. Sign in to your account to see the full details.
</td></tr>
</table></td></tr></table></body></html>`;

  return { text, html };
}

// Sends without blocking the caller
function deliver({ to, cc, bcc, subject, content }) {
  if (!enabled()) return;
  const recipients = uniqueEmails(Array.isArray(to) ? to : [to]);
  const ccList = uniqueEmails(cc || []).filter((e) => !recipients.some((r) => r.toLowerCase() === e.toLowerCase()));
  const bccList = uniqueEmails(bcc || []);
  if (!recipients.length && !bccList.length) return;

  Promise.resolve()
    .then(() => sendEmail({
      email: recipients.length ? recipients.join(', ') : undefined,
      cc: ccList.length ? ccList.join(', ') : undefined,
      bcc: bccList.length ? bccList.join(', ') : undefined,
      subject,
      message: content.text,
      html: content.html,
    }))
    .catch((err) => console.error(`Email "${subject}" failed:`, err.message));
}

// The person who submitted, plus the corresponding author (copied) when that is someone else
async function authorRecipients(article) {
  let submitter = null;
  try {
    if (article.submittedBy) submitter = await User.findById(article.submittedBy).select('name email');
  } catch (err) {
    console.error('Could not look up the submitting author:', err.message);
  }
  const authors = Array.isArray(article.authors) ? article.authors : [];
  const corresponding = authors.find((a) => a && a.isCorresponding) || authors[0];
  const name = submitter?.name
    || [corresponding?.firstName, corresponding?.lastName].filter(Boolean).join(' ')
    || 'Author';
  const to = submitter?.email || corresponding?.email;
  const cc = corresponding?.email && corresponding.email !== to ? [corresponding.email] : [];
  return { to, cc, name };
}

// EDITORIAL_EMAIL (comma-separated) if set, otherwise every admin account
async function editorRecipients() {
  const configured = String(process.env.EDITORIAL_EMAIL || '').split(',').map((e) => e.trim()).filter(Boolean);
  if (configured.length) return configured;
  try {
    const admins = await User.find({ role: 'admin' }).select('email');
    return admins.map((a) => a.email);
  } catch (err) {
    console.error('Could not look up editors:', err.message);
    return [];
  }
}

const authorLink = (article) => `${siteUrl()}/author/submission/${article._id}`;
const articleLink = (article) => {
  const v = article.issue?.match(/Vol\s*(\d+)/i)?.[1];
  const i = article.issue?.match(/Issue\s*(\d+)/i)?.[1];
  return article.articleNumber && v && i
    ? `${siteUrl()}/article/volume${v}/issue${i}/article${article.articleNumber}`
    : `${siteUrl()}/article/${article._id}`;
};

// Runs an email job in the background; lookups and sending never throw into the caller
const background = (job) => {
  if (!enabled()) return;
  Promise.resolve().then(job).catch((err) => console.error('Email job failed:', err.message));
};

// ---- Authors and editors: submissions --------------------------------------------------

function submissionReceived(article) {
  background(async () => {
    const author = await authorRecipients(article);
    deliver({
      to: author.to,
      cc: author.cc,
      subject: `${SHORT}: Submission received - ${label(article)}`,
      content: compose({
        greeting: `Dear ${author.name},`,
        paragraphs: [
          `Thank you for submitting your manuscript to the ${JOURNAL}. We have received it and it will now be checked by the editorial office.`,
          'We will email you when peer review starts and when a decision has been made. Please quote the manuscript ID in any correspondence.',
        ],
        details: [['Manuscript ID', label(article)], ['Title', titleOf(article)], ['Submitted', new Date().toUTCString()]],
        button: { label: 'Track your submission', url: authorLink(article) },
      }),
    });

    deliver({
      bcc: await editorRecipients(),
      subject: `${SHORT}: New submission ${label(article)}`,
      content: compose({
        greeting: 'Dear Editor,',
        paragraphs: ['A new manuscript has been submitted and is waiting for the desk check.'],
        details: [
          ['Manuscript ID', label(article)],
          ['Title', titleOf(article)],
          ['Authors', (article.authors || []).map((a) => [a.firstName, a.lastName].filter(Boolean).join(' ')).join(', ')],
        ],
        button: { label: 'Open the editorial dashboard', url: `${siteUrl()}/admin` },
      }),
    });
  });
}

function revisionReceived(article, revisionNumber) {
  background(async () => {
    const author = await authorRecipients(article);
    deliver({
      to: author.to,
      cc: author.cc,
      subject: `${SHORT}: Revision ${revisionNumber} received - ${label(article)}`,
      content: compose({
        greeting: `Dear ${author.name},`,
        paragraphs: [
          `Thank you for submitting Revision ${revisionNumber} of your manuscript. It has been passed to the editors and reviewers.`,
          'We will email you when a decision has been made.',
        ],
        details: [['Manuscript ID', label(article)], ['Title', titleOf(article)]],
        button: { label: 'Track your submission', url: authorLink(article) },
      }),
    });

    deliver({
      bcc: await editorRecipients(),
      subject: `${SHORT}: Revision ${revisionNumber} submitted for ${label(article)}`,
      content: compose({
        greeting: 'Dear Editor,',
        paragraphs: [`The author has submitted Revision ${revisionNumber}.`],
        details: [['Manuscript ID', label(article)], ['Title', titleOf(article)]],
        button: { label: 'Open the editorial dashboard', url: `${siteUrl()}/admin` },
      }),
    });
  });
}

// ---- Authors: decisions ------------------------------------------------------------------

// Called after the paper's status changed from previousStatus to article.status
function statusChanged(article, previousStatus) {
  const status = article.status;
  if (!status || status === previousStatus) return;

  const comments = String(article.reviewerComments || '').trim();
  const details = [['Manuscript ID', label(article)], ['Title', titleOf(article)]];
  const track = { label: 'View your submission', url: authorLink(article) };

  const messages = {
    under_review: {
      subject: `${SHORT}: Your manuscript ${label(article)} is under peer review`,
      paragraphs: [
        'Your manuscript has passed the editorial check and is now with independent reviewers (double-blind peer review).',
        'We will email you as soon as the editor has made a decision.',
      ],
      button: track,
    },
    revision_required: {
      subject: `${SHORT}: Revision requested for ${label(article)}`,
      paragraphs: [
        'The editor has reviewed the reports on your manuscript and is asking for a revision before a final decision.',
        'Please read the comments below, revise your manuscript, and upload the revised version together with a point-by-point response to the reviewers from your author dashboard.',
      ],
      quoteTitle: "Editor and reviewers' comments",
      quote: comments || 'The comments are available in your author dashboard.',
      button: { label: 'Submit your revision', url: authorLink(article) },
    },
    accepted: {
      subject: `${SHORT}: Your manuscript ${label(article)} has been accepted`,
      paragraphs: [
        `Congratulations! We are pleased to tell you that your manuscript has been accepted for publication in the ${JOURNAL}.`,
        'The editorial office will contact you about the next steps: final proofreading, DOI assignment and online publication.',
      ],
      ...(comments && { quoteTitle: "Editor's comments", quote: comments }),
      button: track,
    },
    rejected: {
      subject: `${SHORT}: Decision on your manuscript ${label(article)}`,
      paragraphs: [
        'Thank you for giving us the opportunity to consider your work. After careful evaluation, we regret that we are unable to accept your manuscript for publication.',
        'We hope the comments below are helpful, and we wish you success in publishing your research.',
      ],
      ...(comments && { quoteTitle: "Editor and reviewers' comments", quote: comments }),
      button: track,
    },
    published: {
      subject: `${SHORT}: Your article has been published`,
      paragraphs: [
        `Your article is now published online in the ${JOURNAL}${article.issue ? ` (${article.issue})` : ''}.`,
        'Thank you for publishing with us. Please share the link below with your colleagues.',
      ],
      extra: article.doi ? [['DOI', `https://doi.org/${article.doi}`]] : [],
      button: { label: 'View your published article', url: articleLink(article) },
    },
  };

  const m = messages[status];
  if (!m) return; // proofreading sends its own emails (routes/proofRoutes.js)

  background(async () => {
    const author = await authorRecipients(article);
    deliver({
      to: author.to,
      cc: author.cc,
      subject: m.subject,
      content: compose({
        greeting: `Dear ${author.name},`,
        paragraphs: m.paragraphs,
        details: [...details, ...(m.extra || [])],
        quoteTitle: m.quoteTitle,
        quote: m.quote,
        button: m.button,
      }),
    });
  });
}

// ---- Reviewers ---------------------------------------------------------------------------

function reviewerInvited(article, reviewer) {
  if (!reviewer?.email) return;
  deliver({
    to: reviewer.email,
    subject: `${SHORT}: Invitation to review ${label(article)}`,
    content: compose({
      greeting: `Dear ${reviewer.name || 'Reviewer'},`,
      paragraphs: [
        `The editors of the ${JOURNAL} would like to invite you to review the manuscript below. The review is double-blind.`,
        'Please sign in to accept or decline the invitation. If you accept, the manuscript will be available in your reviewer dashboard.',
      ],
      details: [['Manuscript ID', label(article)], ['Title', titleOf(article)]],
      button: { label: 'Respond to the invitation', url: `${siteUrl()}/reviewer` },
    }),
  });
}

function revisionReadyForReviewers(article, reviewerIds, revisionNumber) {
  if (!reviewerIds?.length) return;
  background(async () => {
    const reviewers = await User.find({ _id: { $in: reviewerIds } }).select('name email');
    for (const reviewer of reviewers) {
      deliver({
        to: reviewer.email,
        subject: `${SHORT}: Revised manuscript ready for review - ${label(article)}`,
        content: compose({
          greeting: `Dear ${reviewer.name || 'Reviewer'},`,
          paragraphs: [
            `The authors have submitted Revision ${revisionNumber} of a manuscript you reviewed, with their response to the comments.`,
            'Please sign in to review the revised version.',
          ],
          details: [['Manuscript ID', label(article)], ['Title', titleOf(article)]],
          button: { label: 'Open your reviewer dashboard', url: `${siteUrl()}/reviewer` },
        }),
      });
    }
  });
}

// ---- Editors: reviewer activity ------------------------------------------------------------

const RECOMMENDATIONS = { accepted: 'Accept', rejected: 'Reject', revision_required: 'Revision required' };

function reviewerResponded(article, reviewer, response) {
  background(async () => {
    deliver({
      bcc: await editorRecipients(),
      subject: `${SHORT}: Reviewer ${response === 'accepted' ? 'accepted' : 'declined'} ${label(article)}`,
      content: compose({
        greeting: 'Dear Editor,',
        paragraphs: [
          `${reviewer.name || 'A reviewer'} has ${response} the invitation to review this manuscript.`,
          ...(response === 'declined' ? ['You may want to invite another reviewer.'] : []),
        ],
        details: [['Manuscript ID', label(article)], ['Title', titleOf(article)]],
        button: { label: 'Open the editorial dashboard', url: `${siteUrl()}/admin` },
      }),
    });
  });
}

function reviewSubmitted(article, reviewer, decision, comments) {
  background(async () => {
    deliver({
      bcc: await editorRecipients(),
      subject: `${SHORT}: Review received for ${label(article)}`,
      content: compose({
        greeting: 'Dear Editor,',
        paragraphs: [`${reviewer.name || 'A reviewer'} has submitted a review.`],
        details: [
          ['Manuscript ID', label(article)],
          ['Title', titleOf(article)],
          ['Recommendation', RECOMMENDATIONS[decision] || decision],
        ],
        quoteTitle: "Reviewer's comments",
        quote: String(comments || '').trim() || '(No comments)',
        button: { label: 'Open the editorial dashboard', url: `${siteUrl()}/admin` },
      }),
    });
  });
}

module.exports = {
  submissionReceived,
  revisionReceived,
  statusChanged,
  reviewerInvited,
  revisionReadyForReviewers,
  reviewerResponded,
  reviewSubmitted,
  // for tests
  compose,
};
