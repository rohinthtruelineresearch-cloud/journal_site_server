// Checks for a new manuscript submission (POST /api/articles). The submit page runs the
// same rules step by step; the server repeats them because the browser can be bypassed.
// Returns { errors: string[], data } where data holds the cleaned values.
const { isValidEmail, normalizeEmail, cleanString, digitsOnly } = require('./validation');

const LIMITS = {
  titleWords: 25,
  titleChars: 500,
  abstractChars: 5000,
  keywordsMin: 2,
  keywordsMax: 6,
  authorsMax: 30,
  suggestedMin: 2,
  suggestedMax: 10,
  opposedMax: 10,
  fundersMax: 20,
  coverLetterChars: 32768,
  phoneMinDigits: 7,
  phoneMaxDigits: 15,
};

const wordCount = (text) => text.trim().split(/\s+/).filter(Boolean).length;
const normalizeName = (name) => String(name || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, ' ').trim();

const parseJsonArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const firstDuplicate = (values) => {
  const seen = new Set();
  for (const v of values) {
    if (!v) continue;
    if (seen.has(v)) return v;
    seen.add(v);
  }
  return null;
};

const validateSubmission = (body = {}) => {
  const errors = [];
  const fail = (msg) => { errors.push(msg); };

  // ---- Step 1: type, title, abstract ----
  const title = cleanString(body.title, LIMITS.titleChars);
  const abstract = cleanString(body.abstract, LIMITS.abstractChars);
  if (!title) fail('Please enter a title');
  else if (wordCount(title) > LIMITS.titleWords) fail(`The title must be at most ${LIMITS.titleWords} words`);
  if (!abstract) fail('Please enter an abstract');
  const paperType = ['regular', 'research_note', 'tutorial'].includes(body.paperType) ? body.paperType : 'regular';

  // ---- Step 3: keywords ----
  const rawKeywords = parseJsonArray(body.keywords);
  const keywords = rawKeywords === null ? null
    : [...new Set(rawKeywords.map(k => cleanString(k, 100)).filter(Boolean))];
  if (keywords === null) fail('Keywords are malformed');
  else if (keywords.length < LIMITS.keywordsMin || keywords.length > LIMITS.keywordsMax) {
    fail(`Please add between ${LIMITS.keywordsMin} and ${LIMITS.keywordsMax} different keywords`);
  }

  // ---- Step 4: authors ----
  const rawAuthors = parseJsonArray(body.authors);
  let authors = [];
  if (rawAuthors === null || rawAuthors.length === 0) {
    fail('Please add at least one author');
  } else if (rawAuthors.length > LIMITS.authorsMax) {
    fail(`At most ${LIMITS.authorsMax} authors can be listed`);
  } else {
    authors = rawAuthors.map((a, i) => ({
      firstName: cleanString(a && a.firstName, 100),
      lastName: cleanString(a && a.lastName, 100),
      email: normalizeEmail(a && a.email).slice(0, 254),
      orcid: cleanString(a && a.orcid, 60).replace(/^https?:\/\/(www\.)?orcid\.org\//i, '').toUpperCase(),
      institution: cleanString(a && a.institution, 200),
      city: cleanString(a && a.city, 100),
      country: cleanString(a && a.country, 100),
      isCorresponding: !!(a && (a.isCorresponding === true || a.isCorresponding === 'true')),
      order: i + 1,
      authorRole: cleanString(a && a.authorRole, 50),
    }));
    authors.forEach((a, i) => {
      if (!a.firstName || !a.lastName) fail(`Author ${i + 1}: first and last name are required`);
      if (!isValidEmail(a.email)) fail(`Author ${i + 1}: a valid email is required`);
      if (!a.institution) fail(`Author ${i + 1}: institution is required`);
      if (a.orcid && !/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(a.orcid)) fail(`Author ${i + 1}: ORCID must look like 0000-0000-0000-0000`);
    });
    const dupEmail = firstDuplicate(authors.map(a => a.email));
    if (dupEmail) fail(`Two authors share the email ${dupEmail}`);
    if (authors.length && !authors.some(a => a.isCorresponding)) authors[0].isCorresponding = true;
  }
  const authorEmails = new Set(authors.map(a => a.email).filter(Boolean));

  // ---- Step 5: suggested and opposed reviewers ----
  const rawSuggested = parseJsonArray(body.suggestedReviewers);
  const rawOpposed = parseJsonArray(body.opposedReviewers);
  let suggestedReviewers = [];
  let opposedReviewers = [];

  if (rawOpposed === null) {
    fail('Opposed reviewers are malformed');
  } else if (rawOpposed.length > LIMITS.opposedMax) {
    fail(`At most ${LIMITS.opposedMax} opposed reviewers can be listed`);
  } else {
    opposedReviewers = rawOpposed
      .map(r => ({
        name: cleanString(r && r.name, 200),
        email: normalizeEmail(r && r.email).slice(0, 254),
        institution: cleanString(r && r.institution, 200),
      }))
      .filter(r => r.name || r.email || r.institution);
    opposedReviewers.forEach((r, i) => {
      if (!r.name) fail(`Opposed reviewer ${i + 1}: name is required`);
      if (r.email && !isValidEmail(r.email)) fail(`Opposed reviewer ${i + 1}: the email is not valid`);
    });
  }

  if (rawSuggested === null) {
    fail('Suggested reviewers are malformed');
  } else if (rawSuggested.length < LIMITS.suggestedMin) {
    fail(`Please suggest at least ${LIMITS.suggestedMin} reviewers`);
  } else if (rawSuggested.length > LIMITS.suggestedMax) {
    fail(`At most ${LIMITS.suggestedMax} reviewers can be suggested`);
  } else {
    suggestedReviewers = rawSuggested.map(r => ({
      name: cleanString(r && r.name, 200),
      email: normalizeEmail(r && r.email).slice(0, 254),
      phone: digitsOnly(r && r.phone),
      designation: cleanString(r && r.designation, 200),
      department: cleanString(r && r.department, 200),
      college: cleanString(r && r.college, 200),
      university: cleanString(r && r.university, 200),
      institution: cleanString(r && r.institution, 200),
      expertise: cleanString(r && r.expertise, 500),
      country: cleanString(r && r.country, 100),
    }));

    suggestedReviewers.forEach((r, i) => {
      const n = `Suggested reviewer ${i + 1}`;
      if (!r.name) fail(`${n}: full name is required`);
      if (!isValidEmail(r.email)) fail(`${n}: a valid email is required`);
      if (r.phone.length < LIMITS.phoneMinDigits || r.phone.length > LIMITS.phoneMaxDigits) {
        fail(`${n}: phone number must be ${LIMITS.phoneMinDigits}-${LIMITS.phoneMaxDigits} digits`);
      }
      if (!r.designation) fail(`${n}: designation is required`);
      if (!r.department) fail(`${n}: department is required`);
      // Either a university or an affiliation/institution is enough
      if (!r.university && !r.institution) fail(`${n}: enter a university or an affiliation/institution`);
      if (!r.expertise) fail(`${n}: area of expertise is required`);
      if (!r.country) fail(`${n}: country is required`);
      if (r.email && authorEmails.has(r.email)) fail(`${n}: an author of this paper cannot be a suggested reviewer`);
    });

    // Each suggested reviewer must be a different person
    const dupName = firstDuplicate(suggestedReviewers.map(r => normalizeName(r.name)));
    if (dupName) fail('Two suggested reviewers have the same name; please suggest different people');
    const dupEmail = firstDuplicate(suggestedReviewers.map(r => r.email));
    if (dupEmail) fail(`Two suggested reviewers share the email ${dupEmail}`);
    const dupPhone = firstDuplicate(suggestedReviewers.map(r => r.phone));
    if (dupPhone) fail('Two suggested reviewers share the same phone number');

    // ...and cannot also be on the opposed list
    const opposedEmails = new Set(opposedReviewers.map(r => r.email).filter(Boolean));
    const opposedNames = new Set(opposedReviewers.map(r => normalizeName(r.name)).filter(Boolean));
    suggestedReviewers.forEach((r, i) => {
      if ((r.email && opposedEmails.has(r.email)) || (r.name && opposedNames.has(normalizeName(r.name)))) {
        fail(`Suggested reviewer ${i + 1} is also listed as an opposed reviewer`);
      }
    });
  }

  // ---- Step 6: details ----
  const hasFunding = body.hasFunding === true || body.hasFunding === 'true';
  const rawFunders = parseJsonArray(body.funders);
  let funders = [];
  if (rawFunders === null) fail('Funders are malformed');
  else {
    funders = rawFunders.slice(0, LIMITS.fundersMax)
      .map(f => ({ name: cleanString(f && f.name, 200), grantNumber: cleanString(f && f.grantNumber, 100) }))
      .filter(f => f.name);
  }
  if (!hasFunding) funders = [];
  const wasConferenceAccepted = body.wasConferenceAccepted === true || body.wasConferenceAccepted === 'true';
  const conferenceName = wasConferenceAccepted ? cleanString(body.conferenceName, 300) : '';
  const coverLetterText = typeof body.coverLetterText === 'string'
    ? body.coverLetterText.replace(/\r\n/g, '\n').trim().slice(0, LIMITS.coverLetterChars)
    : '';

  return {
    errors,
    data: {
      title, abstract, paperType, keywords: keywords || [], authors,
      suggestedReviewers, opposedReviewers, hasFunding, funders,
      wasConferenceAccepted, conferenceName, coverLetterText,
      content: cleanString(body.content, 20000),
    },
  };
};

module.exports = { validateSubmission, LIMITS };
