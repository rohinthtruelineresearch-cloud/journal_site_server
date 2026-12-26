// What each kind of user may see of an article.
//
//   public   - visitors: published articles only, no emails, reviewers or manuscripts
//   author   - the submitting author: their own paper, but never who reviewed it
//   reviewer - an assigned reviewer: double-blind, so no author identities, cover
//              letter, funders or the author's reviewer suggestions, and only their
//              own review entry
//   admin    - editors: everything
//
// Always send articles through serializeArticle() (or one of the to* helpers) instead of
// res.json(article), so a new field is private until it is added here on purpose.
const { sameId } = require('./validation');

const pick = (obj, keys) => Object.fromEntries(keys.filter(k => obj[k] !== undefined).map(k => [k, obj[k]]));
const plain = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : { ...doc });

// ---- Public ----
const PUBLIC_ARTICLE_FIELDS = [
  '_id', 'title', 'abstract', 'keywords', 'paperType', 'content', 'issue', 'articleNumber',
  'doi', 'pdfUrl', 'status', 'publishedDate', 'hasFunding', 'funders',
  'wasConferenceAccepted', 'conferenceName', 'createdAt', 'updatedAt',
];
const PUBLIC_AUTHOR_FIELDS = ['firstName', 'lastName', 'institution', 'city', 'country', 'orcid', 'isCorresponding', 'order', 'authorRole'];

// fullText adds the approved proofreading full text (single-article views only)
const toPublicArticle = (doc, { fullText = false } = {}) => {
  const article = plain(doc);
  return {
    ...pick(article, PUBLIC_ARTICLE_FIELDS),
    ...(fullText && article.fullTextHtml ? { fullTextHtml: article.fullTextHtml } : {}),
    authors: (article.authors || []).map(a => (typeof a === 'string' ? a : pick(a, PUBLIC_AUTHOR_FIELDS))),
  };
};

// ---- Submitting author ----
// Editor-only bookkeeping that nobody else needs
const EDITOR_ONLY_FIELDS = ['lastEditorViewAt', 'lastEditorViewBy', 'staleNotifiedAt'];

const toAuthorArticle = (doc) => {
  const article = plain(doc);
  for (const f of EDITOR_ONLY_FIELDS) delete article[f];
  // Reviewers stay anonymous to authors: progress only, no identities or private remarks
  article.reviewers = (article.reviewers || []).map(r => pick(r, ['status', 'date']));
  article.revisions = (article.revisions || []).map(rev => {
    const { previousReviews, ...rest } = rev;
    return { ...rest, previousReviews: (previousReviews || []).map(p => pick(p, ['decision', 'date'])) };
  });
  // Proof rounds: who on the editorial side handled them is internal
  article.proofs = (article.proofs || []).map(p => {
    const { sentBy, closedBy, ...rest } = p;
    return rest;
  });
  return article;
};

// ---- Assigned reviewer (double-blind) ----
const REVIEWER_ARTICLE_FIELDS = [
  '_id', 'title', 'abstract', 'keywords', 'paperType', 'content', 'status', 'manuscriptId',
  'manuscriptUrl', 'revisionNumber', 'createdAt', 'updatedAt',
];

const toReviewerArticle = (doc, user) => {
  const article = plain(doc);
  const ownEntry = (article.reviewers || []).find(r => sameId(r.user, user));
  // Until the invitation is accepted (or after it is declined) the reviewer sees the
  // title and abstract only, not the manuscript files
  const hasAccess = !!ownEntry && !['invited', 'declined'].includes(ownEntry.status);
  if (!hasAccess) {
    return {
      ...pick(article, ['_id', 'title', 'abstract', 'keywords', 'paperType', 'status', 'manuscriptId', 'revisionNumber', 'createdAt', 'updatedAt']),
      reviewers: ownEntry ? [pick(ownEntry, ['user', 'status', 'date'])] : [],
      revisions: [],
    };
  }
  return {
    ...pick(article, REVIEWER_ARTICLE_FIELDS),
    // Only the reviewer's own entry; other reviewers are not revealed
    reviewers: ownEntry ? [pick(ownEntry, ['user', 'status', 'comments', 'decision', 'date'])] : [],
    // The author's response to the previous round is part of the review; files keep
    // their random names, and the reviewer sees only their own earlier review
    revisions: (article.revisions || []).map(rev => ({
      ...pick(rev, ['number', 'manuscriptUrl', 'responseLetterUrl', 'responseText', 'editorComments', 'submittedAt']),
      previousReviews: (rev.previousReviews || [])
        .filter(p => sameId(p.user, user))
        .map(p => pick(p, ['decision', 'comments', 'date'])),
    })),
  };
};

// ---- Who sees what ----
const isAdmin = (user) => !!user && user.role === 'admin';
const isSubmitter = (user, article) => !!user && !!article.submittedBy && sameId(article.submittedBy, user);
const isAssignedReviewer = (user, article) => !!user && (article.reviewers || []).some(r => sameId(r.user, user));

// The view a user gets of an article, or null when they may not see it at all
const viewFor = (user, article) => {
  if (isAdmin(user)) return 'admin';
  if (isSubmitter(user, article)) return 'author';
  if (isAssignedReviewer(user, article)) return 'reviewer';
  if (article.status === 'published') return 'public';
  return null;
};

const serializeArticle = (doc, user, { fullText = true } = {}) => {
  if (!doc) return null;
  switch (viewFor(user, doc)) {
    case 'admin': return plain(doc);
    case 'author': return toAuthorArticle(doc);
    case 'reviewer': return toReviewerArticle(doc, user);
    case 'public': return toPublicArticle(doc, { fullText });
    default: return null;
  }
};

module.exports = {
  PUBLIC_ARTICLE_FIELDS,
  PUBLIC_AUTHOR_FIELDS,
  toPublicArticle,
  toAuthorArticle,
  toReviewerArticle,
  serializeArticle,
  viewFor,
  isAdmin,
  isSubmitter,
  isAssignedReviewer,
};
