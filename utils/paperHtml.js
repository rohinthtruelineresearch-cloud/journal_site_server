// Full-text HTML for proofreading and the article page.
// - convertDocxToHtml: the final Word file -> HTML (images are saved as files, not inlined)
// - sanitizePaperHtml: every piece of HTML we store goes through this allowlist, because
//   author-edited HTML is later shown to editors and, once approved, to the public.
const mammoth = require('mammoth');
const sanitizeHtml = require('sanitize-html');

const MAX_HTML_LENGTH = 1_000_000; // characters, after sanitizing

const BROWSER_IMAGE_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
};

const SANITIZE_OPTIONS = {
  allowedTags: [
    'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'hr', 'blockquote', 'pre', 'code',
    'strong', 'b', 'em', 'i', 'u', 's', 'sup', 'sub', 'span',
    'ul', 'ol', 'li', 'a', 'img', 'figure', 'figcaption',
    'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  ],
  allowedAttributes: {
    a: ['href', 'id', 'target', 'rel'],
    img: ['src', 'alt', 'width', 'height'],
    td: ['colspan', 'rowspan'],
    th: ['colspan', 'rowspan'],
    ol: ['start', 'type'],
    li: ['id'],
    p: ['id'],
    sup: ['id'],
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: { img: ['http', 'https'] },
  allowProtocolRelative: false,
  transformTags: {
    // Footnote ids from Word ("footnote-1") are kept; odd ids are dropped
    a: (tagName, attribs) => {
      const out = { ...attribs };
      if (out.id && !/^[\w-]{1,60}$/.test(out.id)) delete out.id;
      if (out.href && /^https?:/i.test(out.href)) {
        out.target = '_blank';
        out.rel = 'noopener noreferrer';
      }
      return { tagName, attribs: out };
    },
  },
  exclusiveFilter: (frame) =>
    (frame.tag === 'span' && !frame.text.trim() && !frame.mediaChildren?.length)
    || (frame.tag === 'img' && !frame.attribs.src),
};

const sanitizePaperHtml = (html) => sanitizeHtml(String(html || ''), SANITIZE_OPTIONS).trim();

// True when the HTML has no visible text and no images
const isEmptyHtml = (html) => !sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} }).trim() && !/<img\b/i.test(html);

/**
 * Convert a .docx buffer to sanitized HTML.
 * @param {Buffer} buffer
 * @param {(file: {buffer: Buffer, originalname: string, mimetype: string}) => Promise<string>} saveImage
 *        stores one embedded image and returns its URL
 */
const convertDocxToHtml = async (buffer, saveImage) => {
  let imageCount = 0;
  let skippedImages = 0;
  const result = await mammoth.convertToHtml({ buffer }, {
    convertImage: mammoth.images.imgElement(async (image) => {
      const ext = BROWSER_IMAGE_TYPES[image.contentType];
      if (!ext) {
        skippedImages += 1; // e.g. EMF/WMF drawings: browsers cannot show them
        return { src: '' };
      }
      imageCount += 1;
      const data = image.readAsBuffer ? await image.readAsBuffer() : await image.read();
      const src = await saveImage({ buffer: data, originalname: `image-${imageCount}.${ext}`, mimetype: image.contentType });
      return { src };
    }),
  });
  return { html: sanitizePaperHtml(result.value), imageCount, skippedImages };
};

module.exports = { convertDocxToHtml, sanitizePaperHtml, isEmptyHtml, MAX_HTML_LENGTH };
