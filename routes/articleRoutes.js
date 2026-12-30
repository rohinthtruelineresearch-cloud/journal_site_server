const express = require('express');
const router = express.Router();
const Article = require('../models/Article');
const Notification = require('../models/Notification');
const User = require('../models/User');
const { protect, admin, optionalAuth } = require('../middleware/authMiddleware');

const Institution = require('../models/Institution');
const {
  toPublicArticle, toAuthorArticle, toReviewerArticle, serializeArticle,
} = require('../utils/articleSerializers');
const { validateSubmission } = require('../utils/submissionValidation');
const journalEmails = require('../utils/journalEmails');
const { isValidObjectId, isValidEmail, normalizeEmail, sameId, cleanString } = require('../utils/validation');

// Lists leave out the large proofreading HTML; open a single article to get it
const WITHOUT_FULL_TEXT = '-proofs.sourceHtml -proofs.authorHtml -fullTextHtml';

// Never send internal error details to the browser in production
const serverError = (res, error, label = 'Article route error') => {
  console.error(`${label}:`, error);
  res.status(500).json({
    success: false,
    message: process.env.NODE_ENV === 'production' ? 'Server error' : error.message,
  });
};
const notFound = (res) => res.status(404).json({ success: false, message: 'Article not found' });

// Loads an article by its id; sends 404 for malformed or unknown ids
const loadArticle = async (req, res) => {
  if (!isValidObjectId(req.params.id)) { notFound(res); return null; }
  const article = await Article.findById(req.params.id);
  if (!article) { notFound(res); return null; }
  return article;
};

const SITE_URL = () => (process.env.SITE_URL || process.env.FRONTEND_URL || 'https://www.jaieid.com').replace(/\/+$/, '');
const API_URL = () => (process.env.PUBLIC_API_URL || 'https://api.jaeid.trueline.dpdns.org').replace(/\/+$/, '');

const { saveFile } = require('../utils/storage');
const {
  createDocumentUpload, handleUpload, assertValidDocuments, UploadError, MAX_DOCUMENT_SIZE, MAX_SUBMISSION_SIZE,
} = require('../utils/documentUpload');

// New submissions: 15 MB per file; a typed cover letter may also arrive as a .txt file
const submissionUpload = handleUpload(createDocumentUpload({
  maxSize: MAX_SUBMISSION_SIZE, maxFiles: 2, textFields: ['coverLetter'],
}).fields([{ name: 'manuscript', maxCount: 1 }, { name: 'coverLetter', maxCount: 1 }]), { maxSize: MAX_SUBMISSION_SIZE });
// Revisions: 25 MB per file
const revisionUpload = handleUpload(createDocumentUpload({ maxSize: MAX_DOCUMENT_SIZE, maxFiles: 2 })
  .fields([{ name: 'manuscript', maxCount: 1 }, { name: 'responseLetter', maxCount: 1 }]), { maxSize: MAX_DOCUMENT_SIZE });
// Final published PDF: PDF only
const finalPdfUpload = handleUpload(createDocumentUpload({ maxSize: MAX_DOCUMENT_SIZE, maxFiles: 1, extensions: ['.pdf'] })
  .single('pdf'), { maxSize: MAX_DOCUMENT_SIZE });



// @desc    Upload PDF
// @route   POST /api/articles/upload
// @access  Private/Admin
router.post('/upload', protect, admin, finalPdfUpload, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }
    assertValidDocuments(req);
    const publicUrl = await saveFile(req.file, 'final-pdfs', req);
    res.send(publicUrl);
  } catch (error) {
    if (error instanceof UploadError) return res.status(400).json({ success: false, message: error.message });
    serverError(res, error, 'File upload error');
  }
});


// @desc    Get next article number for a specific volume/issue
// @route   GET /api/articles/next-number
// @access  Private/Admin
router.get('/next-number', protect, admin, async (req, res) => {
    try {
        const { query } = req;
        // Construct the issue string to match how we save it, e.g. "Vol 1, Issue 2"
        // The frontend sends volume=1, issue=2
        let issueString = `Vol ${parseInt(query.volume, 10) || 0}, Issue ${parseInt(query.issue, 10) || 0}`;

        if (typeof query.title === 'string' && query.title.trim()) {
            issueString = query.title.trim().slice(0, 200);
        }
        
        // Count articles with this issue string
        const count = await Article.countDocuments({ issue: issueString });
        const nextNumber = count + 1;
        
        res.json({ nextArticleNumber: nextNumber });
    } catch (error) {
        serverError(res, error);
    }
});

// @desc    Get logged in user's articles
// @route   GET /api/articles/my-articles
// @access  Private
router.get('/my-articles', protect, async (req, res) => {
  try {
    const articles = await Article.find({ submittedBy: req.user._id }).select(WITHOUT_FULL_TEXT).sort({ createdAt: -1 });
    res.json(articles.map(toAuthorArticle));
  } catch (error) {
    serverError(res, error);
  }
});

// @desc    Get articles assigned to logged in reviewer
// @route   GET /api/articles/assigned
// @access  Private (Reviewer)
router.get('/assigned', protect, async (req, res) => {
    try {
        const articles = await Article.find({ 'reviewers.user': req.user._id }).select(WITHOUT_FULL_TEXT).sort({ createdAt: -1 });
        // Double-blind: reviewers never receive author identities or other reviewers
        res.json(articles.map(a => toReviewerArticle(a, req.user)));
    } catch (error) {
        serverError(res, error);
    }
});

// @desc    Get dashboard stats
// @route   GET /api/articles/stats
// @access  Private (Admin)
router.get('/stats', protect, admin, async (req, res) => {
    try {
        const total = await Article.countDocuments({});
        const pending = await Article.countDocuments({ status: { $in: ['submitted', 'under_review'] } });
        const published = await Article.countDocuments({ status: 'published' });
        const rejected = await Article.countDocuments({ status: 'rejected' });
        
        res.json({ total, pending, published, rejected });
    } catch (error) {
        serverError(res, error);
    }
});

// ---- Editor attention (papers not viewed by an editor for a long time) ----
const { getStaleArticles, checkStaleArticles, staleConfig } = require('../utils/staleArticles');

// Record that an editor opened or acted on a paper (resets its waiting clock)
const markEditorActivity = (article, user) => {
  article.lastEditorViewAt = new Date();
  article.lastEditorViewBy = user._id;
  article.staleNotifiedAt = undefined;
};

// @desc    Papers waiting for editor attention
// @route   GET /api/articles/attention
// @access  Private/Admin
router.get('/attention', protect, admin, async (req, res) => {
  try {
    const stale = await getStaleArticles();
    res.json({
      thresholdDays: staleConfig().thresholdDays,
      articles: stale.map(({ article, since, daysWaiting }) => ({
        _id: article._id,
        manuscriptId: article.manuscriptId,
        title: article.title,
        status: article.status,
        revisionNumber: article.revisionNumber,
        waitingSince: since,
        daysWaiting,
        lastEditorViewAt: article.lastEditorViewAt,
      })),
    });
  } catch (error) {
    serverError(res, error);
  }
});

// @desc    Run the stale-paper reminder check now
// @route   POST /api/articles/attention/check
// @access  Private/Admin
router.post('/attention/check', protect, admin, async (req, res) => {
  try {
    res.json(await checkStaleArticles());
  } catch (error) {
    serverError(res, error);
  }
});

// @desc    Record that an editor viewed a paper
// @route   POST /api/articles/:id/viewed
// @access  Private/Admin
router.post('/:id/viewed', protect, admin, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return notFound(res);
    // timestamps:false so viewing doesn't change updatedAt
    const result = await Article.updateOne(
      { _id: req.params.id },
      { $set: { lastEditorViewAt: new Date(), lastEditorViewBy: req.user._id }, $unset: { staleNotifiedAt: 1 } },
      { timestamps: false }
    );
    if (result.matchedCount === 0) {
      return res.status(404).json({ success: false, message: 'Article not found' });
    }
    res.json({ success: true });
  } catch (error) {
    serverError(res, error);
  }
});

// @desc    Get articles
// @route   GET /api/articles
// @access  Public (published articles, public fields) / Admin (everything)
router.get('/', optionalAuth, async (req, res) => {
  try {
    if (req.user && req.user.role === 'admin') {
      const articles = await Article.find({}).select(WITHOUT_FULL_TEXT).sort({ createdAt: -1 });
      return res.json(articles);
    }
    const articles = await Article.find({ status: 'published' }).select(WITHOUT_FULL_TEXT).sort({ createdAt: -1 });
    res.json(articles.map(toPublicArticle));
  } catch (error) {
    serverError(res, error);
  }
});

// @desc    Get single article
// @route   GET /api/articles/by-slug/:volume/:issue/:articleNumber
// @access  Public
router.get('/by-slug/:volume/:issue/:articleNumber', async (req, res) => {
  try {
    const { volume, issue, articleNumber } = req.params;
    
    // Parse volume1 -> 1, issue1 -> 1, article1 -> 1
    const volNum = volume.replace(/\D/g, '').slice(0, 6);
    const issueNum = issue.replace(/\D/g, '').slice(0, 6);
    const artNum = articleNumber.replace(/\D/g, '').slice(0, 6);
    if (!volNum || !issueNum || !artNum) return notFound(res);

    const issueString = `Vol ${volNum}, Issue ${issueNum}`;
    
    const article = await Article.findOne({ 
      issue: issueString, 
      articleNumber: Number(artNum),
      status: 'published' // Optional: ensure it's published, though searching by these means it likely is
    });

    if (article) {
      res.json(toPublicArticle(article, { fullText: true }));
    } else {
      res.status(404).json({ success: false, message: 'Article not found' });
    }
  } catch (error) {
    serverError(res, error);
  }
});

// @route   GET /api/articles/:id
// @access  Public (published only, public fields) / admin, submitting author, assigned reviewers (full)
router.get('/:id', optionalAuth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return notFound(res);
    const article = await Article.findById(req.params.id);
    // Each role gets its own view; unpublished articles look missing to everyone else
    const body = serializeArticle(article, req.user);
    if (!body) return notFound(res);
    res.json(body);
  } catch (error) {
    serverError(res, error);
  }
});



// @desc    Create a new article
// @route   POST /api/articles
// @access  Private
router.post('/', protect, submissionUpload, async (req, res) => {
  try {
    const { errors, data } = validateSubmission(req.body);

    const manuscriptFile = req.files && req.files.manuscript && req.files.manuscript[0];
    const coverLetterFile = req.files && req.files.coverLetter && req.files.coverLetter[0];
    if (!manuscriptFile) errors.push('Please upload the main document (PDF or Word)');
    if (errors.length) {
      return res.status(400).json({ success: false, message: errors[0], errors });
    }
    // The file contents must match their names (no renamed executables or web pages)
    assertValidDocuments(req, { textFields: ['coverLetter'] });

    // A typed cover letter is stored as text. (Older versions of the submit page sent it
    // as a .txt file; that is read into the text field instead of being stored as a file.)
    let { coverLetterText } = data;
    let coverLetterUrl = null;
    if (coverLetterFile && /\.txt$/i.test(coverLetterFile.originalname)) {
      if (!coverLetterText) coverLetterText = coverLetterFile.buffer.toString('utf8').trim().slice(0, 32768);
    } else if (coverLetterFile) {
      coverLetterUrl = await saveFile(coverLetterFile, 'cover-letters', req);
    }
    const manuscriptUrl = await saveFile(manuscriptFile, 'manuscripts', req);

    const article = await Article.create({
      ...data,
      coverLetterText,
      submittedBy: req.user._id,
      manuscriptUrl,
      coverLetterUrl,
      status: 'submitted',
    });
    console.log('Article created:', article._id, 'by user:', req.user._id.toString());

    // Remember the colleges / universities / affiliations for the searchable lists.
    // Failures here must never fail the submission.
    try {
      const names = [
        ...data.authors.map(a => [a.institution, 'affiliation']),
        ...data.suggestedReviewers.flatMap(r => [[r.college, 'college'], [r.university, 'university'], [r.institution, 'affiliation']]),
        ...data.opposedReviewers.map(r => [r.institution, 'affiliation']),
      ].filter(([name]) => name);
      const seen = new Set();
      for (const [name, type] of names) {
        const key = `${name.toLowerCase()}|${type}`;
        if (seen.has(key)) continue;
        seen.add(key);
        await Institution.upsertByName(name, { type, createdBy: req.user._id, countUse: true });
      }
    } catch (instError) {
      console.error('Failed to save institutions:', instError.message);
    }

    // Accounts are never upgraded from the submission form: an author who volunteers to
    // review is reported to the editors, who decide whether to grant the reviewer role.
    if ((req.body.wantsReviewerRole === 'true' || req.body.wantsReviewerRole === true) && req.user.role === 'author') {
      try {
        const admins = await User.find({ role: 'admin' }).select('_id');
        if (admins.length) {
          await Notification.insertMany(admins.map(a => ({
            title: 'Author volunteered to review',
            message: `${req.user.name} (${req.user.email}) offered to become a reviewer when submitting ${article.manuscriptId}. Grant the reviewer role in the Users list if appropriate.`,
            type: 'info',
            recipient: a._id,
            createdBy: req.user._id,
            link: '/admin',
          })));
        }
      } catch (notifError) {
        console.error('Failed to notify admins about reviewer volunteer:', notifError.message);
      }
    }

    // Confirmation to the author and a heads-up to the editors (sent in the background)
    journalEmails.submissionReceived(article);

    res.status(201).json(toAuthorArticle(article));
  } catch (error) {
    if (error instanceof UploadError) return res.status(400).json({ success: false, message: error.message });
    if (error && error.name === 'ValidationError') return res.status(400).json({ success: false, message: 'Some submission details are invalid' });
    serverError(res, error, 'Article creation error');
  }
});

// @desc    Submit a revised manuscript (Revision 1, 2, 3, ...)
// @route   PUT /api/articles/:id/revise
// @access  Private (submitting author, only while status is revision_required)
// Author details are locked: this route never reads `authors` from the request.
router.put('/:id/revise', protect, revisionUpload, async (req, res) => {
  try {
    const article = await loadArticle(req, res);
    if (!article) return;

    if (!article.submittedBy || !article.submittedBy.equals(req.user._id)) {
      return res.status(403).json({ success: false, message: 'Only the submitting author can revise this manuscript' });
    }

    if (article.status !== 'revision_required') {
      return res.status(400).json({ success: false, message: 'This manuscript is not awaiting a revision' });
    }

    const manuscriptFile = req.files?.manuscript?.[0];
    const responseFile = req.files?.responseLetter?.[0];
    const responseText = (req.body.responseText || '').trim();

    if (!manuscriptFile) {
      return res.status(400).json({ success: false, message: 'Please upload the revised manuscript' });
    }
    if (!responseText && !responseFile) {
      return res.status(400).json({ success: false, message: 'Please provide a response to the reviewers (text or file)' });
    }
    assertValidDocuments(req);

    const revisionNumber = (article.revisionNumber || 0) + 1;
    const folder = `revisions/${article.manuscriptId || article._id}/R${revisionNumber}`;
    const manuscriptUrl = await saveFile(manuscriptFile, folder, req);
    const responseLetterUrl = responseFile ? await saveFile(responseFile, folder, req) : undefined;

    // Archive the completed reviews of the previous version, then reopen those
    // reviewers so they can review this revision.
    const previousReviews = [];
    const reopenedReviewerIds = [];
    for (const reviewer of article.reviewers) {
      if (reviewer.status === 'completed') {
        previousReviews.push({
          user: reviewer.user,
          decision: reviewer.decision,
          comments: reviewer.comments,
          date: reviewer.date,
        });
        reviewer.status = 'accepted';
        reviewer.decision = undefined;
        reviewer.comments = undefined;
        reviewer.date = Date.now();
        reopenedReviewerIds.push(reviewer.user);
      }
    }

    if (!article.originalManuscriptUrl) {
      article.originalManuscriptUrl = article.manuscriptUrl;
    }

    article.revisions.push({
      number: revisionNumber,
      manuscriptUrl,
      responseLetterUrl,
      responseText: responseText.slice(0, 32768),
      editorComments: article.reviewerComments,
      previousReviews,
    });
    article.revisionNumber = revisionNumber;
    article.manuscriptUrl = manuscriptUrl;

    // Title, abstract and keywords may be updated in a revision; authors may not.
    if (typeof req.body.title === 'string' && req.body.title.trim()) {
      article.title = req.body.title.trim().slice(0, 500);
    }
    if (typeof req.body.abstract === 'string' && req.body.abstract.trim()) {
      article.abstract = req.body.abstract.trim().slice(0, 5000);
    }
    if (req.body.keywords) {
      try {
        const keywords = JSON.parse(req.body.keywords);
        if (Array.isArray(keywords)) {
          article.keywords = keywords.map(k => String(k).trim().slice(0, 100)).filter(Boolean).slice(0, 6);
        }
      } catch {
        // Ignore malformed keywords and keep the existing ones
      }
    }

    // The instructions are archived in the revision entry above
    article.reviewerComments = '';
    article.status = article.reviewers.some(r => r.status === 'accepted') ? 'under_review' : 'submitted';

    const updatedArticle = await article.save();

    // Notify admins and the reopened reviewers (failures must not fail the submission)
    try {
      const label = `${article.manuscriptId || 'Manuscript'} (Revision ${revisionNumber})`;
      const admins = await User.find({ role: 'admin' }).select('_id');
      const notifications = [
        ...admins.map(a => ({
          title: 'Revised Manuscript Submitted',
          message: `${label}: "${article.title}" has been revised by the author.`,
          type: 'update',
          recipient: a._id,
          createdBy: req.user._id,
          link: '/admin',
        })),
        ...reopenedReviewerIds.map(id => ({
          title: 'Revision Ready for Review',
          message: `${label}: "${article.title}" has been revised. Please review the new version.`,
          type: 'important',
          recipient: id,
          createdBy: req.user._id,
          link: '/reviewer',
        })),
      ];
      if (notifications.length) {
        await Notification.insertMany(notifications);
      }
    } catch (notifError) {
      console.error('Failed to create revision notifications:', notifError);
    }
    journalEmails.revisionReceived(updatedArticle, revisionNumber);
    journalEmails.revisionReadyForReviewers(updatedArticle, reopenedReviewerIds, revisionNumber);

    res.json(toAuthorArticle(updatedArticle));
  } catch (error) {
    if (error instanceof UploadError) return res.status(400).json({ success: false, message: error.message });
    serverError(res, error, 'Revision submission error');
  }
});

// @desc    Assign reviewer
// @route   PUT /api/articles/:id/assign
// @access  Private/Admin
router.put('/:id/assign', protect, admin, async (req, res) => {
    const { reviewerId } = req.body;
    try {
        if (!isValidObjectId(reviewerId)) {
            return res.status(400).json({ success: false, message: 'Choose a reviewer' });
        }
        const article = await loadArticle(req, res);
        if (!article) return;

        const reviewer = await User.findById(reviewerId).select('_id name email role');
        if (!reviewer || !['reviewer', 'admin'].includes(reviewer.role)) {
            return res.status(400).json({ success: false, message: 'This user is not a reviewer' });
        }

        // Conflicts of interest: nobody reviews their own paper or a paper they co-wrote,
        // and the author's opposed reviewers are never invited
        const reviewerEmail = normalizeEmail(reviewer.email);
        if (article.submittedBy && article.submittedBy.equals(reviewer._id)) {
            return res.status(400).json({ success: false, message: 'Conflict of interest: this reviewer submitted the paper' });
        }
        if ((article.authors || []).some(a => normalizeEmail(a.email) === reviewerEmail)) {
            return res.status(400).json({ success: false, message: 'Conflict of interest: this reviewer is an author of the paper' });
        }
        if ((article.opposedReviewers || []).some(o => o.email && normalizeEmail(o.email) === reviewerEmail)) {
            return res.status(400).json({ success: false, message: 'The author asked for this reviewer to be excluded' });
        }

        if (!article.reviewers) article.reviewers = [];
        if (article.reviewers.some(r => r.user && r.user.equals(reviewer._id))) {
            return res.status(400).json({ success: false, message: 'Reviewer already assigned' });
        }
        if (article.reviewers.length >= 5) {
            return res.status(400).json({ success: false, message: 'Maximum 5 reviewers allowed' });
        }

        article.reviewers.push({ user: reviewer._id, status: 'invited' });
        markEditorActivity(article, req.user);
        const updatedArticle = await article.save();

        try {
            await Notification.create({
                title: 'New Review Invitation',
                message: `You have been invited to review the manuscript: "${article.title}"`,
                type: 'important',
                recipient: reviewer._id,
                createdBy: req.user._id,
                link: '/reviewer'
            });
        } catch (notifError) {
            console.error('Failed to create notification:', notifError);
        }
        journalEmails.reviewerInvited(updatedArticle, reviewer);

        res.json(updatedArticle);
    } catch (error) {
        serverError(res, error, 'Assign reviewer error');
    }
});

// @desc    Remove reviewer from article
// @route   DELETE /api/articles/:id/reviewers/:reviewerId
// @access  Private/Admin
router.delete('/:id/reviewers/:reviewerId', protect, admin, async (req, res) => {
    try {
        const article = await loadArticle(req, res);
        if (!article) return;
        article.reviewers = article.reviewers.filter(r => !sameId(r.user, req.params.reviewerId));
        await article.save();
        res.json({ success: true, message: 'Reviewer removed' });
    } catch (error) {
        serverError(res, error);
    }
});

// @desc    Accept or decline review invitation
// @route   PUT /api/articles/:id/respond-invitation
// @access  Private (Reviewer)
router.put('/:id/respond-invitation', protect, async (req, res) => {
    const { response } = req.body; // 'accepted' or 'declined'
    try {
        if (!['accepted', 'declined'].includes(response)) {
            return res.status(400).json({ success: false, message: 'Invalid response' });
        }
        const article = await loadArticle(req, res);
        if (!article) return;

        const reviewerEntry = article.reviewers.find(r => r.user && r.user.equals(req.user._id));
        if (!reviewerEntry) {
            return res.status(401).json({ success: false, message: 'Invitation not found for your account' });
        }
        if (reviewerEntry.status !== 'invited') {
            return res.status(400).json({ success: false, message: 'You have already responded to this invitation' });
        }

        reviewerEntry.status = response;
        const previousStatus = article.status;
        if (response === 'accepted' && ['submitted', 'under_review'].includes(article.status)) {
            article.status = 'under_review';
        }
        await article.save();
        journalEmails.reviewerResponded(article, req.user, response);
        // First reviewer to accept: the author is told the paper is now under review
        journalEmails.statusChanged(article, previousStatus);

        // Only editors are told (never a broadcast: reviewer identities are confidential)
        try {
            const admins = await User.find({ role: 'admin' }).select('_id');
            if (admins.length) {
                await Notification.insertMany(admins.map(a => ({
                    title: `Reviewer ${response === 'accepted' ? 'Accepted' : 'Declined'}`,
                    message: `${req.user.name} ${response} the invitation to review ${article.manuscriptId || 'a manuscript'}: "${article.title}"`,
                    type: response === 'accepted' ? 'update' : 'warning',
                    recipient: a._id,
                    createdBy: req.user._id,
                    link: '/admin'
                })));
            }
        } catch (notifError) {
            console.error('Failed to create notification for admin:', notifError);
        }

        res.json({ success: true, message: `Invitation ${response}` });
    } catch (error) {
        serverError(res, error, 'Respond invitation error');
    }
});

// @desc    Update article status and comments
// @route   PUT /api/articles/:id
// @access  Private/Admin (or Reviewer for status/comments)
router.put('/:id', protect, async (req, res) => {
  const { 
    status, 
    reviewerComments,
    title,
    abstract,
    authors,
    articleNumber,
    issue,
    doi,
    publishedDate
  } = req.body;

  try {
    const article = await loadArticle(req, res);
    if (!article) return;
    const previousStatus = article.status;

    {
      // Check permission: Admin or Assigned Reviewer
      const isAdmin = req.user.role === 'admin';
      const reviewerEntry = article.reviewers.find(r => r.user && r.user.equals(req.user._id));
      const isReviewer = !!reviewerEntry;

      if (!isAdmin && !isReviewer) {
          return res.status(401).json({ success: false, message: 'Not authorized' });
      }

      if (isAdmin) {
          const STATUSES = Article.schema.path('status').enumValues;
          if (status !== undefined && !STATUSES.includes(status)) {
              return res.status(400).json({ success: false, message: 'Invalid status' });
          }
          if (authors !== undefined && (!Array.isArray(authors) || authors.length === 0 || authors.length > 30)) {
              return res.status(400).json({ success: false, message: 'Authors must be a non-empty list' });
          }
          // Proofreading has its own routes (routes/proofRoutes.js): it starts with a list of points
          if (status === 'proofreading' && article.status !== 'proofreading') {
              return res.status(400).json({ success: false, message: 'Use "Send for proofreading" to start proofreading' });
          }
          // Moving a paper out of proofreading closes the open proof
          if (article.status === 'proofreading' && status && status !== 'proofreading') {
              const openProof = article.proofs[article.proofs.length - 1];
              if (openProof && ['awaiting_author', 'returned'].includes(openProof.status)) {
                  openProof.status = 'cancelled';
                  openProof.closedBy = req.user._id;
                  openProof.closedAt = new Date();
              }
          }
          // Admin can update global status and details
           if (status) article.status = status;
           if (reviewerComments !== undefined) article.reviewerComments = cleanString(reviewerComments, 32768);
           if (title) article.title = cleanString(title, 500);
           if (abstract) article.abstract = cleanString(abstract, 5000);
           if (authors) article.authors = authors;
           if (articleNumber) article.articleNumber = articleNumber;
           if (issue) article.issue = cleanString(issue, 200);
           if (doi !== undefined) article.doi = cleanString(doi, 200);
           if (publishedDate !== undefined) {
               article.publishedDate = publishedDate ? new Date(publishedDate) : null;
           }
           markEditorActivity(article, req.user);

      } else if (isReviewer) {
          // A reviewer can only record their own recommendation, and only after
          // accepting the invitation. The paper's status is the editor's decision.
          if (!['accepted', 'completed'].includes(reviewerEntry.status)) {
              return res.status(400).json({ success: false, message: 'Accept the invitation before submitting a review' });
          }
          if (!['accepted', 'rejected', 'revision_required'].includes(status)) {
              return res.status(400).json({ success: false, message: 'Choose a recommendation' });
          }
          reviewerEntry.status = 'completed';
          reviewerEntry.comments = typeof reviewerComments === 'string' && reviewerComments.trim()
              ? reviewerComments.trim().slice(0, 32768)
              : reviewerEntry.comments;
          reviewerEntry.decision = status;
          reviewerEntry.date = Date.now();
      }

      const updatedArticle = await article.save();
      if (isAdmin) {
          // Decision emails to the author (with the editor's comments) when the status changed
          journalEmails.statusChanged(updatedArticle, previousStatus);
      } else {
          journalEmails.reviewSubmitted(updatedArticle, req.user, reviewerEntry.decision, reviewerEntry.comments);
      }
      res.json(isAdmin ? updatedArticle : toReviewerArticle(updatedArticle, req.user));
    }
  } catch (error) {
    serverError(res, error, 'Update article error');
  }
});

// @desc    Delete article
// @route   DELETE /api/articles/:id
// @access  Private/Admin
router.delete('/:id', protect, admin, async (req, res) => {
    try {
        const article = await loadArticle(req, res);
        if (!article) return;
        await Article.deleteOne({ _id: article._id });
        res.json({ success: true, message: 'Article removed' });
    } catch (error) {
        serverError(res, error);
    }
});

// @desc    Update article DOI
// @route   PUT /api/articles/:id/doi
// @access  Private/Admin
router.put('/:id/doi', protect, admin, async (req, res) => {
  const { doi } = req.body;
  try {
    const article = await loadArticle(req, res);
    if (!article) return;

    {
      article.doi = cleanString(doi, 200) || `10.66153/jaeid.${new Date().getFullYear()}.${article.articleNumber || article._id.toString().slice(-4)}`;
      const updatedArticle = await article.save();
      // await clearCache(`article_${req.params.id}`);
      res.json(updatedArticle);
    }
  } catch (error) {
    serverError(res, error);
  }
});

// @desc    Get CrossRef XML for an article
// @route   GET /api/articles/:id/crossref-xml
// @access  Private/Admin
router.get('/:id/crossref-xml', protect, admin, async (req, res) => {
  try {
    const article = await loadArticle(req, res);
    if (!article) return;

    // Parse issue details
    const volumeMatch = article.issue ? article.issue.match(/Vol (\d+)/i) : null;
    const issueMatch = article.issue ? article.issue.match(/Issue (\d+)/i) : null;
    const volume = volumeMatch ? volumeMatch[1] : '1';
    const issueNum = issueMatch ? issueMatch[1] : '1';

    // Parse publication dates
    const pubDate = article.publishedDate || article.createdAt || new Date();
    const pubYear = pubDate.getFullYear();
    const pubMonth = String(pubDate.getMonth() + 1).padStart(2, '0');
    const pubDay = String(pubDate.getDate()).padStart(2, '0');

    const timestamp = new Date().toISOString().replace(/[-T:.Z]/g, '').slice(0, 14) + '000';

    // Helper to escape XML special characters
    const escapeXml = (unsafe) => {
      if (unsafe === null || unsafe === undefined) return '';
      return unsafe.toString().replace(/[<>&'"]/g, (c) => {
        switch (c) {
          case '<': return '&lt;';
          case '>': return '&gt;';
          case '&': return '&amp;';
          case '\'': return '&apos;';
          case '"': return '&quot;';
          default: return c;
        }
      });
    };

    // Build contributors XML
    let contributorsXml = '';
    if (article.authors && article.authors.length > 0) {
      article.authors.forEach((author, index) => {
        const seq = index === 0 ? 'first' : 'additional';
        
        let givenName = '';
        let surname = '';
        let instName = '';
        let orcidVal = '';
        
        if (typeof author === 'string') {
          const parts = author.trim().split(/\s+/);
          if (parts.length > 1) {
            givenName = parts[0];
            surname = parts.slice(1).join(' ');
          } else {
            surname = parts[0] || '';
          }
        } else if (author && typeof author === 'object') {
          givenName = author.firstName || '';
          surname = author.lastName || '';
          instName = author.institution || '';
          orcidVal = author.orcid || '';
          
          if (!givenName && !surname && author.name) {
            const parts = author.name.trim().split(/\s+/);
            if (parts.length > 1) {
              givenName = parts[0];
              surname = parts.slice(1).join(' ');
            } else {
              surname = parts[0] || '';
            }
          }
        }

        contributorsXml += `
          <person_name contributor_role="author" sequence="${seq}" language="en">
            <given_name>${escapeXml(givenName)}</given_name>
            <surname>${escapeXml(surname)}</surname>
            ${instName ? `
            <affiliations>
              <institution>
                <institution_name>${escapeXml(instName)}</institution_name>
              </institution>
            </affiliations>` : ''}
            ${orcidVal ? `<orcid>${escapeXml(orcidVal)}</orcid>` : ''}
          </person_name>`;
      });
    }

    const doi = article.doi || `10.66153/jaeid.${pubYear}.${article.articleNumber || article._id.toString().slice(-4)}`;
    // Landing page on the public site (jaieid.com) and file links on this API (PUBLIC_API_URL)
    const siteUrl = SITE_URL();
    const apiUrl = API_URL();
    const articleSlug = article.articleNumber && volumeMatch && issueMatch
      ? `volume${volume}/issue${issueNum}/article${article.articleNumber}`
      : article._id;
    const articleUrl = `${siteUrl}/article/${articleSlug}`;
    
    // Construct PDF url
    let pdfUrl = '';
    if (article.pdfUrl) {
      pdfUrl = article.pdfUrl.startsWith('http')
        ? article.pdfUrl
        : `${apiUrl}${article.pdfUrl.startsWith('/') ? '' : '/'}${article.pdfUrl}`;
    }

    const xml = `<?xml version="1.0" encoding="utf-8"?>
<doi_batch xmlns="http://www.crossref.org/schema/5.4.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:jats="http://www.ncbi.nlm.nih.gov/JATS1" xmlns:ai="http://www.crossref.org/AccessIndicators.xsd" version="5.4.0" xsi:schemaLocation="http://www.crossref.org/schema/5.4.0 https://www.crossref.org/schemas/crossref5.4.0.xsd">
  <head>
    <doi_batch_id>JAIEID_${timestamp}</doi_batch_id>
    <timestamp>${timestamp}</timestamp>
    <depositor>
      <depositor_name>Trueline Publisher</depositor_name>
      <email_address>editor@jaeid.com</email_address>
    </depositor>
    <registrant>Trueline Publisher</registrant>
  </head>
  <body>
    <journal>
      <journal_metadata>
        <full_title>Journal of AI Enabled Innovation and Discovery</full_title>
        <abbrev_title>JAIEID</abbrev_title>
        <issn media_type="electronic">2583-9942</issn>
      </journal_metadata>
      <journal_issue>
        <publication_date media_type="online">
          <month>${pubMonth}</month>
          <day>${pubDay}</day>
          <year>${pubYear}</year>
        </publication_date>
        <journal_volume>
          <volume>${volume}</volume>
        </journal_volume>
        <issue>${issueNum}</issue>
      </journal_issue>
      <journal_article publication_type="full_text" language="en">
        <titles>
          <title>${escapeXml(article.title)}</title>
        </titles>
        <contributors>${contributorsXml}
        </contributors>
        <jats:abstract xml:lang="en">
          <jats:p>${escapeXml(article.abstract)}</jats:p>
        </jats:abstract>
        <publication_date media_type="online">
          <month>${pubMonth}</month>
          <day>${pubDay}</day>
          <year>${pubYear}</year>
        </publication_date>
        ${article.articleNumber ? `
        <pages>
          <first_page>${article.articleNumber}</first_page>
          <last_page>${article.articleNumber}</last_page>
        </pages>` : ''}
        <ai:program name="AccessIndicators">
          <ai:license_ref>https://creativecommons.org/licenses/by/4.0</ai:license_ref>
        </ai:program>
        <doi_data>
          <doi>${escapeXml(doi)}</doi>
          <resource>${escapeXml(articleUrl)}</resource>
          ${pdfUrl ? `
          <collection property="crawler-based">
            <item crawler="iParadigms">
              <resource>${escapeXml(pdfUrl)}</resource>
            </item>
          </collection>
          <collection property="text-mining">
            <item>
              <resource mime_type="application/pdf">${escapeXml(pdfUrl)}</resource>
            </item>
          </collection>` : ''}
        </doi_data>
      </journal_article>
    </journal>
  </body>
</doi_batch>`;

    res.header('Content-Type', 'application/xml');
    res.header('Content-Disposition', `attachment; filename="jaieid-crossref-${article._id}.xml"`);
    res.send(xml);
  } catch (error) {
    serverError(res, error);
  }
});

// @desc    Update article Issue
// @route   PUT /api/articles/:id/issue
// @access  Private/Admin
router.put('/:id/issue', protect, admin, async (req, res) => {
  const { issue, articleNumber, publishedDate } = req.body;
  try {
    if (typeof issue !== 'string' || !issue.trim()) {
      return res.status(400).json({ success: false, message: 'Choose an issue' });
    }
    const article = await loadArticle(req, res);
    if (!article) return;

    {
      if (article.status === 'proofreading') {
        return res.status(400).json({ success: false, message: 'Finish or cancel proofreading before publishing this paper' });
      }
      const previousStatus = article.status;
      article.issue = issue.trim().slice(0, 200);
      article.status = 'published'; // Auto-publish
      markEditorActivity(article, req.user);
      if (articleNumber) {
          article.articleNumber = articleNumber;
      }
      if (publishedDate) {
          article.publishedDate = new Date(publishedDate);
      } else if (!article.publishedDate) {
          article.publishedDate = Date.now();
      }
      const updatedArticle = await article.save();
      journalEmails.statusChanged(updatedArticle, previousStatus);
      res.json(updatedArticle);
    }
  } catch (error) {
    serverError(res, error);
  }
});



// @desc    Update article PDF URL
// @route   PUT /api/articles/:id/pdf
// @access  Private/Admin
router.put('/:id/pdf', protect, admin, async (req, res) => {
  const { pdfUrl } = req.body;
  try {
    // Only web addresses (never javascript: or data: links) can become the article PDF
    if (pdfUrl !== '' && pdfUrl !== null && !(typeof pdfUrl === 'string' && /^https?:\/\/[^\s]+$/i.test(pdfUrl))) {
      return res.status(400).json({ success: false, message: 'The PDF address must start with http:// or https://' });
    }
    const article = await loadArticle(req, res);
    if (!article) return;

    {
      article.pdfUrl = pdfUrl || undefined;
      const updatedArticle = await article.save();
      // await clearCache(`article_${req.params.id}`);
      res.json(updatedArticle);
    }
  } catch (error) {
    serverError(res, error);
  }
});

module.exports = router;
