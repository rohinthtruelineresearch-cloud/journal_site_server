// Multer settings for manuscript-type uploads (PDF, DOC, DOCX), kept in memory and then
// written to server storage with utils/storage.js. Shared by the article, merge and proof routes.
//
// Files are checked twice: by name/MIME type while uploading, and by their first bytes
// ("magic bytes") afterwards, so a renamed executable or HTML page is not accepted as a PDF.
const multer = require('multer');
const path = require('path');

const MB = 1024 * 1024;
const MAX_DOCUMENT_SIZE = 25 * MB;   // general document uploads (revisions, final PDFs)
const MAX_SUBMISSION_SIZE = 15 * MB; // new submissions and the merge preview

const DOCUMENT_MIMES = [
  'application/pdf',
  'application/msword', // .doc
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  'application/octet-stream', // sometimes sent by browsers
  'application/zip', // docx is sometimes detected as zip
  'application/x-zip-compressed',
];
const TEXT_MIMES = ['text/plain', 'application/octet-stream'];

const SIGNATURES = {
  '.pdf': [Buffer.from('%PDF-')],
  '.docx': [Buffer.from([0x50, 0x4b, 0x03, 0x04])], // ZIP container
  '.doc': [Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])], // OLE2 container
};

class UploadError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 400;
  }
}

const extOf = (file) => path.extname(file.originalname || '').toLowerCase();

// Plain text: valid UTF-8 without NUL bytes
const looksLikeText = (buffer) => {
  if (buffer.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
};

// True when the file's content matches its extension
const hasValidSignature = (file, { allowText = false } = {}) => {
  const ext = extOf(file);
  const buffer = file.buffer;
  if (!buffer || buffer.length === 0) return false;
  if (ext === '.txt') return allowText && looksLikeText(buffer);
  const signatures = SIGNATURES[ext];
  if (!signatures) return false;
  if (ext === '.pdf') {
    // "%PDF-" must appear in the first KB (some generators add a few bytes first)
    return buffer.subarray(0, 1024).includes(signatures[0]);
  }
  return signatures.some(sig => buffer.subarray(0, sig.length).equals(sig));
};

// Checks every uploaded file in req.file / req.files; throws UploadError on the first bad one
const assertValidDocuments = (req, { textFields = [] } = {}) => {
  const files = req.file ? [req.file] : Object.values(req.files || {}).flat();
  for (const file of files) {
    const allowText = textFields.includes(file.fieldname);
    if (!hasValidSignature(file, { allowText })) {
      throw new UploadError(`"${String(file.originalname).slice(0, 100)}" is not a valid ${allowText ? 'PDF, Word or text' : 'PDF or Word'} file`);
    }
  }
};

/**
 * Build a multer instance for documents.
 * @param {object} options
 * @param {number} options.maxSize    bytes per file
 * @param {number} options.maxFiles   files per request
 * @param {string[]} options.textFields field names that may also be .txt (cover letters)
 * @param {string[]} options.extensions allowed extensions (default PDF, DOC, DOCX)
 */
const createDocumentUpload = ({
  maxSize = MAX_DOCUMENT_SIZE,
  maxFiles = 5,
  textFields = [],
  extensions = ['.pdf', '.doc', '.docx'],
} = {}) => multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxSize, files: maxFiles, fieldSize: 1 * MB, fields: 50 },
  fileFilter: (req, file, cb) => {
    const ext = extOf(file);
    const isText = ext === '.txt' && textFields.includes(file.fieldname) && TEXT_MIMES.includes(file.mimetype);
    const isDocument = extensions.includes(ext) && DOCUMENT_MIMES.includes(file.mimetype);
    if (isText || isDocument) return cb(null, true);
    const allowed = extensions.map(e => e.slice(1).toUpperCase()).join(', ');
    return cb(new UploadError(`Only ${allowed} files are accepted${textFields.includes(file.fieldname) ? ' (or a .txt cover letter)' : ''}`));
  },
});

// Wrap a multer middleware so its errors become 400 responses with a readable message
const handleUpload = (middleware, { maxSize = MAX_DOCUMENT_SIZE } = {}) => (req, res, next) =>
  middleware(req, res, (err) => {
    if (!err) return next();
    const message = err instanceof UploadError ? err.message
      : err.code === 'LIMIT_FILE_SIZE' ? `Each file must be at most ${Math.round(maxSize / MB)} MB`
        : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE' ? 'Unexpected or too many files'
          : 'Could not read the upload';
    return res.status(400).json({ success: false, message });
  });

const documentUpload = createDocumentUpload();

module.exports = documentUpload;
module.exports.createDocumentUpload = createDocumentUpload;
module.exports.handleUpload = handleUpload;
module.exports.assertValidDocuments = assertValidDocuments;
module.exports.hasValidSignature = hasValidSignature;
module.exports.UploadError = UploadError;
module.exports.MAX_DOCUMENT_SIZE = MAX_DOCUMENT_SIZE;
module.exports.MAX_SUBMISSION_SIZE = MAX_SUBMISSION_SIZE;
