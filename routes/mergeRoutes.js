// PDF proof shown on the last step of the submit page: the cover letter followed by the
// manuscript, merged into one PDF. Signed-in users only, small files only, and at most
// MAX_PAGES pages, because PDF work is expensive for the server.
const express = require('express');
const router = express.Router();
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const mammoth = require('mammoth');
const { protect } = require('../middleware/authMiddleware');
const {
  createDocumentUpload, handleUpload, assertValidDocuments, UploadError, MAX_SUBMISSION_SIZE,
} = require('../utils/documentUpload');

const MAX_PAGES = 100;
const MAX_TEXT_CHARS = 60000; // text shown for a Word file or a typed cover letter

const upload = handleUpload(
  createDocumentUpload({ maxSize: MAX_SUBMISSION_SIZE, maxFiles: 2, textFields: ['coverLetter'] })
    .fields([{ name: 'manuscript', maxCount: 1 }, { name: 'coverLetter', maxCount: 1 }]),
  { maxSize: MAX_SUBMISSION_SIZE }
);

// The standard PDF fonts only cover Western European characters; replace the rest
const toWinAnsi = (text) => String(text)
  .replace(/\r\n?/g, '\n')
  .replace(/[‘’]/g, "'")
  .replace(/[“”]/g, '"')
  .replace(/[–—]/g, '-')
  .replace(/…/g, '...')
  .replace(/\t/g, '    ')
  .replace(/[^\n\x20-\x7E\xA0-\xFF]/g, '?');

// Lay text out on as many A4 pages as needed (up to maxPages)
const textToPdf = async (heading, text, maxPages) => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const [width, height] = [595.28, 841.89];
  const margin = 56;
  const size = 11;
  const lineHeight = 15;
  const maxWidth = width - margin * 2;

  const lines = [];
  for (const paragraph of toWinAnsi(text).split('\n')) {
    if (!paragraph.trim()) { lines.push(''); continue; }
    let line = '';
    for (const word of paragraph.split(/ +/)) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate;
      } else {
        if (line) lines.push(line);
        // A single very long word is cut to fit the line
        let rest = word;
        while (font.widthOfTextAtSize(rest, size) > maxWidth) {
          let cut = rest.length;
          while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > maxWidth) cut--;
          lines.push(rest.slice(0, cut));
          rest = rest.slice(cut);
        }
        line = rest;
      }
    }
    lines.push(line);
  }

  let page = null;
  let y = 0;
  const newPage = () => {
    page = doc.addPage([width, height]);
    y = height - margin;
  };
  newPage();
  page.drawText(toWinAnsi(heading), { x: margin, y, size: 13, font: bold, color: rgb(0.02, 0.37, 0.27) });
  y -= lineHeight * 2;
  for (const line of lines) {
    if (y < margin) {
      if (doc.getPageCount() >= maxPages) break;
      newPage();
    }
    if (line) page.drawText(line, { x: margin, y, size, font, color: rgb(0.1, 0.1, 0.12) });
    y -= lineHeight;
  }
  return doc;
};

// A PDF document for an uploaded file or typed text
const toPdf = async ({ file, text, label }, maxPages) => {
  if (!file) return textToPdf(label, text || 'Not provided', maxPages);
  const name = String(file.originalname || '').toLowerCase();
  if (name.endsWith('.pdf')) {
    return PDFDocument.load(file.buffer, { updateMetadata: false });
  }
  if (name.endsWith('.docx')) {
    const result = await mammoth.extractRawText({ buffer: file.buffer });
    const body = result.value.length > MAX_TEXT_CHARS
      ? `${result.value.slice(0, MAX_TEXT_CHARS)}\n\n[Preview shortened]`
      : result.value;
    return textToPdf(`${label}: ${file.originalname} (text preview of the Word file)`, body, maxPages);
  }
  if (name.endsWith('.txt')) {
    return textToPdf(label, file.buffer.toString('utf8').slice(0, MAX_TEXT_CHARS), maxPages);
  }
  return textToPdf(label, `A preview is not available for this file type (${file.originalname}). The editors will receive the original file.`, maxPages);
};

// @desc    Merge Manuscript and Cover Letter
// @route   POST /api/merge-preview
// @access  Private (signed-in users; rate limited in server.js)
router.post('/merge-preview', protect, upload, async (req, res) => {
  try {
    const manuscriptFile = req.files && req.files.manuscript && req.files.manuscript[0];
    const coverLetterFile = req.files && req.files.coverLetter && req.files.coverLetter[0];
    if (!manuscriptFile) {
      return res.status(400).json({ message: 'Please upload the manuscript to preview it.' });
    }
    assertValidDocuments(req, { textFields: ['coverLetter'] });

    // Typed cover letter (no file): sent as the coverLetterText field
    const typedLetter = typeof req.body.coverLetterText === 'string' ? req.body.coverLetterText.trim().slice(0, 32768) : '';

    const mergedPdf = await PDFDocument.create();
    let truncated = false;
    const addPages = async (source) => {
      const room = MAX_PAGES - mergedPdf.getPageCount();
      if (room <= 0) { truncated = true; return; }
      const indices = source.getPageIndices();
      if (indices.length > room) truncated = true;
      const pages = await mergedPdf.copyPages(source, indices.slice(0, room));
      pages.forEach(page => mergedPdf.addPage(page));
    };

    // Cover letter first, then the manuscript
    await addPages(await toPdf({ file: coverLetterFile, text: typedLetter || 'Cover letter: not provided', label: 'Cover Letter' }, MAX_PAGES));
    await addPages(await toPdf({ file: manuscriptFile, label: 'Manuscript' }, MAX_PAGES));

    if (truncated) {
      const font = await mergedPdf.embedFont(StandardFonts.HelveticaBold);
      const last = mergedPdf.getPage(mergedPdf.getPageCount() - 1);
      last.drawText(`Preview limited to the first ${MAX_PAGES} pages. Your full files will be submitted.`, {
        x: 30, y: 16, size: 9, font, color: rgb(0.7, 0.1, 0.1),
      });
    }

    const mergedPdfBytes = await mergedPdf.save();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="preview.pdf"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(mergedPdfBytes));
  } catch (error) {
    if (error instanceof UploadError) return res.status(400).json({ message: error.message });
    console.error('Merge error:', error.message);
    res.status(400).json({ message: 'Failed to merge files. Ensure they are valid PDF or Word documents.' });
  }
});

module.exports = router;
