// Final proofreading before publication, on the full paper as HTML.
//
// 1. An admin uploads the final Word file of an accepted paper. It is converted to HTML and
//    sent to the author with optional points to check. Status becomes "proofreading".
// 2. The submitting author edits the paper (drafts can be saved), replies to the points and
//    returns it.
// 3. The admin reviews the author's changes as tracked changes, accepts or rejects each one,
//    and then either approves the result (it becomes the article's full text and the status
//    goes back to "accepted", ready to publish) or sends the merged result for another round.
//
// All HTML is sanitized on the way in. Mounted at /api/articles (see server.js).
const express = require('express');
const multer = require('multer');
const path = require('path');
const router = express.Router();
const Article = require('../models/Article');
const Notification = require('../models/Notification');
const User = require('../models/User');
const { protect, admin } = require('../middleware/authMiddleware');
const { saveFile } = require('../utils/storage');
const sendEmail = require('../utils/sendEmail');
const { convertDocxToHtml, sanitizePaperHtml, isEmptyHtml, MAX_HTML_LENGTH } = require('../utils/paperHtml');
const { hasValidSignature, MAX_DOCUMENT_SIZE } = require('../utils/documentUpload');
const { isValidObjectId } = require('../utils/validation');
const { toAuthorArticle } = require('../utils/articleSerializers');

const MAX_ITEMS = 30;
const MAX_ROUNDS = 5;
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

// HTML travels as multipart fields: the app-wide JSON parser only accepts 100 KB
const proofForm = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_DOCUMENT_SIZE, fieldSize: 3 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const isDocx = path.extname(file.originalname).toLowerCase() === '.docx'
      && [DOCX_MIME, 'application/octet-stream', 'application/zip'].includes(file.mimetype);
    if (isDocx) return cb(null, true);
    cb(new ProofError('Please upload the final paper as a Word .docx file'));
  },
});

class ProofError extends Error {}

const latestProof = (article) => (article.proofs && article.proofs.length ? article.proofs[article.proofs.length - 1] : null);
const isSubmitter = (article, user) => !!article.submittedBy && article.submittedBy.equals(user._id);
const paperLabel = (article) => article.manuscriptId || 'Manuscript';
const frontendUrl = () => (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
const proofFolder = (article, number) => `proofs/${article.manuscriptId || article._id}/P${number}`;

const parseJson = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { throw new ProofError('Malformed request data'); }
};
const cleanText = (value, max) => String(value ?? '').trim().slice(0, max);

// Sanitize HTML that came from a browser and check it is usable
const cleanPaperHtml = (raw, what) => {
  const html = sanitizePaperHtml(raw);
  if (isEmptyHtml(html)) throw new ProofError(`The ${what} is empty`);
  if (html.length > MAX_HTML_LENGTH) throw new ProofError(`The ${what} is too large (over 1 MB of text)`);
  return html;
};

// multer errors (wrong file type, too large) become 400s
const withForm = (middleware) => (req, res, next) => middleware(req, res, (err) => {
  if (!err) return next();
  const message = err instanceof ProofError ? err.message
    : err.code === 'LIMIT_FILE_SIZE' ? `The file is larger than ${Math.round(MAX_DOCUMENT_SIZE / 1024 / 1024)} MB`
      : err.code === 'LIMIT_FIELD_VALUE' ? 'The paper is too large to send'
        : 'Could not read the upload';
  res.status(400).json({ success: false, message });
});

const sendError = (res, error, label) => {
  if (error instanceof ProofError) return res.status(400).json({ success: false, message: error.message });
  console.error(`${label}:`, error);
  res.status(500).json({ success: false, message: process.env.NODE_ENV === 'production' ? 'Server error' : error.message });
};

// Notifications and emails must never make the main action fail
const notify = async (entries) => {
  try {
    if (entries.length) await Notification.insertMany(entries);
  } catch (err) {
    console.error('Failed to create proofreading notifications:', err.message);
  }
};
const emailUser = async (userId, subject, message) => {
  try {
    const user = await User.findById(userId).select('email name');
    if (user && user.email) await sendEmail({ email: user.email, subject, message });
  } catch (err) {
    console.error('Failed to send proofreading email:', err.message);
  }
};
const markEditorActivity = (article, user) => {
  article.lastEditorViewAt = new Date();
  article.lastEditorViewBy = user._id;
};

// @desc    Send the paper to the author for proofreading.
//          First round: upload the final Word file (field "sourceFile").
//          Another round (after the author returned the last one): send the merged HTML
//          (field "sourceHtml") instead.
// @route   POST /api/articles/:id/proof
// @access  Private/Admin
router.post('/:id/proof', protect, admin, withForm(proofForm.single('sourceFile')), async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Article not found' });
    const article = await Article.findById(req.params.id);
    if (!article) return res.status(404).json({ success: false, message: 'Article not found' });

    const current = latestProof(article);
    const anotherRound = article.status === 'proofreading' && current && current.status === 'returned';
    if (article.status !== 'accepted' && !anotherRound) {
      return res.status(400).json({
        success: false,
        message: article.status === 'proofreading'
          ? 'The author has not returned the current proof yet'
          : 'Proofreading can be started once the paper is accepted',
      });
    }
    if ((article.proofs || []).length >= MAX_ROUNDS) {
      return res.status(400).json({ success: false, message: `A paper can have at most ${MAX_ROUNDS} proofreading rounds` });
    }

    const rawItems = parseJson(req.body.items, []);
    if (!Array.isArray(rawItems) || rawItems.length > MAX_ITEMS) {
      return res.status(400).json({ success: false, message: `Send at most ${MAX_ITEMS} points` });
    }
    const items = rawItems
      .map((item) => ({
        instruction: cleanText(item && item.instruction, 2000),
        requestedBy: item && item.requestedBy === 'reviewer' ? 'reviewer' : 'editor',
      }))
      .filter((item) => item.instruction);

    let dueDate;
    if (req.body.dueDate) {
      dueDate = new Date(req.body.dueDate);
      if (Number.isNaN(dueDate.getTime())) return res.status(400).json({ success: false, message: 'Invalid due date' });
    }

    const number = (article.proofs || []).length + 1;
    let sourceHtml;
    let sourceFileUrl;
    let conversion = null;

    if (req.file) {
      // A .docx is a ZIP file: reject anything else that was merely renamed
      if (!hasValidSignature(req.file)) throw new ProofError('Please upload the final paper as a Word .docx file');
      const folder = proofFolder(article, number);
      try {
        conversion = await convertDocxToHtml(req.file.buffer, (file) => saveFile(file, `${folder}/images`, req));
      } catch (err) {
        console.error('Word conversion failed:', err.message);
        throw new ProofError('Could not read the Word file. Please check it opens in Word and is saved as .docx');
      }
      sourceHtml = conversion.html;
      if (isEmptyHtml(sourceHtml)) throw new ProofError('The Word file has no text');
      if (sourceHtml.length > MAX_HTML_LENGTH) throw new ProofError('The paper is too large (over 1 MB of text)');
      sourceFileUrl = await saveFile(req.file, folder, req);
    } else if (anotherRound && req.body.sourceHtml) {
      sourceHtml = cleanPaperHtml(req.body.sourceHtml, 'paper');
    } else {
      return res.status(400).json({ success: false, message: 'Please upload the final paper as a Word .docx file' });
    }

    if (anotherRound) {
      current.status = 'superseded';
      current.closedBy = req.user._id;
      current.closedAt = new Date();
    }
    article.proofs.push({
      number,
      message: cleanText(req.body.message, 5000),
      dueDate,
      items,
      sourceFileUrl,
      sourceHtml,
      sentBy: req.user._id,
    });
    article.status = 'proofreading';
    markEditorActivity(article, req.user);
    const updated = await article.save();

    const link = `/author/proofreading/${article._id}`;
    await notify([{
      title: 'Final Proofreading Requested',
      message: `${paperLabel(article)}: "${article.title}" is ready for your final proofreading (Proof ${number}).`,
      type: 'important',
      recipient: article.submittedBy,
      createdBy: req.user._id,
      link,
    }]);
    if (article.submittedBy) {
      await emailUser(article.submittedBy,
        `Final proofreading requested: ${paperLabel(article)}`,
        `Your accepted paper "${article.title}" (${paperLabel(article)}) is ready for final proofreading.\n\n`
        + 'Please read the full paper on the proofreading page, correct any errors directly in the text, and return it to the editor.\n'
        + (items.length ? `The editor has also listed ${items.length} point(s) for you to check.\n` : '')
        + (dueDate ? `Please reply by ${dueDate.toDateString()}.\n` : '')
        + `\nOpen the proofreading page: ${frontendUrl()}${link}\n`);
    }

    res.status(201).json({
      article: updated,
      conversion: conversion && { images: conversion.imageCount, skippedImages: conversion.skippedImages },
    });
  } catch (error) {
    sendError(res, error, 'Send proof error');
  }
});

// Loads the article and checks the caller may edit the open proof
const loadOpenProofForAuthor = async (req, res) => {
  const article = isValidObjectId(req.params.id) ? await Article.findById(req.params.id) : null;
  if (!article) {
    res.status(404).json({ success: false, message: 'Article not found' });
    return null;
  }
  if (!isSubmitter(article, req.user)) {
    res.status(403).json({ success: false, message: 'Only the submitting author can edit this proof' });
    return null;
  }
  const proof = latestProof(article);
  if (article.status !== 'proofreading' || !proof || proof.status !== 'awaiting_author') {
    res.status(400).json({ success: false, message: 'There is no proof waiting for your reply' });
    return null;
  }
  return { article, proof };
};

// @desc    Save the author's edited paper as a draft (the proof stays open)
// @route   PUT /api/articles/:id/proof/draft
// @access  Private (submitting author)
router.put('/:id/proof/draft', protect, withForm(proofForm.none()), async (req, res) => {
  try {
    const loaded = await loadOpenProofForAuthor(req, res);
    if (!loaded) return;
    const { article, proof } = loaded;
    proof.authorHtml = cleanPaperHtml(req.body.html, 'paper');
    proof.draftSavedAt = new Date();
    await article.save();
    res.json({ success: true, draftSavedAt: proof.draftSavedAt });
  } catch (error) {
    sendError(res, error, 'Save proof draft error');
  }
});

// @desc    Author returns the edited paper and replies to the points
// @route   PUT /api/articles/:id/proof
// @access  Private (submitting author)
router.put('/:id/proof', protect, withForm(proofForm.none()), async (req, res) => {
  try {
    const loaded = await loadOpenProofForAuthor(req, res);
    if (!loaded) return;
    const { article, proof } = loaded;

    const responses = parseJson(req.body.responses, {});
    if (typeof responses !== 'object' || Array.isArray(responses) || responses === null) {
      throw new ProofError('Malformed replies');
    }
    const missing = proof.items.filter(i => !cleanText(responses[i._id.toString()], 5000));
    if (missing.length) {
      return res.status(400).json({ success: false, message: `Please reply to every point (${missing.length} without a reply)` });
    }

    proof.authorHtml = cleanPaperHtml(req.body.html, 'paper');
    for (const item of proof.items) {
      item.response = cleanText(responses[item._id.toString()], 5000);
    }
    proof.authorNote = cleanText(req.body.authorNote, 5000);
    proof.status = 'returned';
    proof.returnedAt = new Date();
    const updated = await article.save();

    const admins = await User.find({ role: 'admin' }).select('_id');
    await notify(admins.map(a => ({
      title: 'Proof Returned by Author',
      message: `${paperLabel(article)}: "${article.title}" (Proof ${proof.number}) was returned. Review the author's changes.`,
      type: 'update',
      recipient: a._id,
      createdBy: req.user._id,
      link: '/admin',
    })));

    res.json(toAuthorArticle(updated));
  } catch (error) {
    sendError(res, error, 'Return proof error');
  }
});

// @desc    Approve the returned proof. "finalHtml" is the paper after the editor accepted or
//          rejected each change; it becomes the article's full text. Status goes back to
//          "accepted", ready to publish.
// @route   POST /api/articles/:id/proof/approve
// @access  Private/Admin
router.post('/:id/proof/approve', protect, admin, withForm(proofForm.none()), async (req, res) => {
  try {
    const article = isValidObjectId(req.params.id) ? await Article.findById(req.params.id) : null;
    if (!article) return res.status(404).json({ success: false, message: 'Article not found' });
    const proof = latestProof(article);
    if (article.status !== 'proofreading' || !proof || proof.status !== 'returned') {
      return res.status(400).json({ success: false, message: 'There is no returned proof to approve' });
    }
    article.fullTextHtml = cleanPaperHtml(req.body.finalHtml, 'final paper');
    const count = (value) => (Number.isInteger(Number(value)) && Number(value) >= 0 ? Number(value) : undefined);
    proof.acceptedChanges = count(req.body.acceptedChanges);
    proof.rejectedChanges = count(req.body.rejectedChanges);
    proof.status = 'approved';
    proof.closedBy = req.user._id;
    proof.closedAt = new Date();
    article.status = 'accepted';
    markEditorActivity(article, req.user);
    const updated = await article.save();

    await notify([{
      title: 'Proofreading Approved',
      message: `${paperLabel(article)}: your proofreading corrections for "${article.title}" were approved. The paper is ready for publication.`,
      type: 'info',
      recipient: article.submittedBy,
      createdBy: req.user._id,
      link: `/author/proofreading/${article._id}`,
    }]);
    res.json(updated);
  } catch (error) {
    sendError(res, error, 'Approve proof error');
  }
});

// @desc    Cancel the open proof: the paper goes back to "accepted" and its full text is unchanged
// @route   POST /api/articles/:id/proof/cancel
// @access  Private/Admin
router.post('/:id/proof/cancel', protect, admin, async (req, res) => {
  try {
    const article = isValidObjectId(req.params.id) ? await Article.findById(req.params.id) : null;
    if (!article) return res.status(404).json({ success: false, message: 'Article not found' });
    const proof = latestProof(article);
    if (article.status !== 'proofreading' || !proof || !['awaiting_author', 'returned'].includes(proof.status)) {
      return res.status(400).json({ success: false, message: 'There is no open proof to cancel' });
    }
    proof.status = 'cancelled';
    proof.closedBy = req.user._id;
    proof.closedAt = new Date();
    article.status = 'accepted';
    markEditorActivity(article, req.user);
    res.json(await article.save());
  } catch (error) {
    sendError(res, error, 'Cancel proof error');
  }
});

module.exports = router;
