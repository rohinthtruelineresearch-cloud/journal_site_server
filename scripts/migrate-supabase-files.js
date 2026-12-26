// One-time move of files from Supabase Storage to the server's own storage (UPLOAD_DIR).
//
// Run it on the server (Coolify > backend app > Terminal), where UPLOAD_DIR is the persistent volume:
//   node scripts/migrate-supabase-files.js           # dry run: lists what would be copied
//   node scripts/migrate-supabase-files.js --apply   # copies the files and updates the database
//
// Needs MONGO_URI, UPLOAD_DIR and PUBLIC_API_URL. Safe to run again: files already copied are skipped.
// Covers article files, revision files, proofreading source files and posters. File names are
// cleaned to letters, digits, dot, dash and underscore. At the end it reports every database
// field that still points at Supabase.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Article = require('../models/Article');
const Poster = require('../models/Poster');
const { UPLOAD_DIR } = require('../utils/storage');

const APPLY = process.argv.includes('--apply');
const PUBLIC_API_URL = (process.env.PUBLIC_API_URL || '').replace(/\/+$/, '');
const SUPABASE_PATH = /^https:\/\/[^/]+\.supabase\.co\/storage\/v1\/object\/public\/[^/]+\/(.+)$/;
const SUPABASE_ANY = /supabase\.co/i;

// Keep the folder structure but make every segment safe on disk and in a URL
const cleanSegment = (segment) => segment
  .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^A-Za-z0-9._-]+/g, '_')
  .replace(/^\.+/, '_')
  .slice(0, 150) || '_';
const cleanRelPath = (relPath) => relPath.split('/').filter(Boolean).map(cleanSegment).join('/');

const stats = { found: 0, copied: 0, alreadyThere: 0, failed: 0 };

// Returns the new URL for a Supabase URL, copying the file if needed; null if not a Supabase URL or on failure
async function moveFile(url, label) {
  const m = typeof url === 'string' && url.match(SUPABASE_PATH);
  if (!m) return null;
  stats.found++;

  let decoded;
  try {
    decoded = decodeURIComponent(m[1].split('?')[0]);
  } catch {
    decoded = m[1].split('?')[0];
  }
  if (decoded.split('/').includes('..')) {
    console.warn(`SKIP  ${label}: unexpected file path ${decoded}`);
    stats.failed++;
    return null;
  }
  const relPath = cleanRelPath(decoded);
  const target = path.join(UPLOAD_DIR, relPath);
  if (!target.startsWith(path.resolve(UPLOAD_DIR) + path.sep)) {
    console.warn(`SKIP  ${label}: file path leaves the upload folder`);
    stats.failed++;
    return null;
  }
  const newUrl = `${PUBLIC_API_URL}/uploads/${relPath}`;

  if (fs.existsSync(target)) {
    stats.alreadyThere++;
    return newUrl;
  }
  if (!APPLY) {
    console.log(`WOULD COPY  ${label}: ${relPath}`);
    return newUrl;
  }
  try {
    const res = await fetch(url, { redirect: 'error' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, buf, { flag: 'wx' });
    stats.copied++;
    console.log(`COPIED  ${label}: ${relPath} (${Math.round(buf.length / 1024)} KB)`);
    return newUrl;
  } catch (err) {
    stats.failed++;
    console.warn(`FAILED  ${label}: ${relPath} (${err.message}); left pointing at Supabase`);
    return null;
  }
}

(async () => {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
  if (!/^https:\/\//.test(PUBLIC_API_URL)) throw new Error('PUBLIC_API_URL must be set, e.g. https://api.example.org');
  if (!process.env.UPLOAD_DIR) throw new Error('UPLOAD_DIR is not set (it must be the persistent volume)');
  console.log(`${APPLY ? 'APPLYING' : 'DRY RUN'}: files go to ${UPLOAD_DIR}, URLs to ${PUBLIC_API_URL}/uploads/...\n`);

  await mongoose.connect(process.env.MONGO_URI);

  const articles = await Article.find({}).lean();
  for (const a of articles) {
    const label = a.manuscriptId || a._id.toString();
    const set = {};
    for (const field of ['manuscriptUrl', 'coverLetterUrl', 'pdfUrl', 'originalManuscriptUrl']) {
      const newUrl = await moveFile(a[field], `${label} ${field}`);
      if (newUrl) set[field] = newUrl;
    }
    for (const [i, r] of (a.revisions || []).entries()) {
      for (const field of ['manuscriptUrl', 'responseLetterUrl']) {
        const newUrl = await moveFile(r[field], `${label} R${r.number} ${field}`);
        if (newUrl) set[`revisions.${i}.${field}`] = newUrl;
      }
    }
    for (const [i, p] of (a.proofs || []).entries()) {
      const newUrl = await moveFile(p.sourceFileUrl, `${label} P${p.number} sourceFileUrl`);
      if (newUrl) set[`proofs.${i}.sourceFileUrl`] = newUrl;
    }
    if (APPLY && Object.keys(set).length) {
      await Article.updateOne({ _id: a._id }, { $set: set }, { timestamps: false });
    }
  }

  const posters = await Poster.find({}).lean();
  for (const p of posters) {
    const newUrl = await moveFile(p.imageUrl, `poster ${p._id}`);
    if (APPLY && newUrl) await Poster.updateOne({ _id: p._id }, { $set: { imageUrl: newUrl } }, { timestamps: false });
  }

  // Anything that still mentions Supabase (failed copies, or fields this script does not know)
  const remaining = [];
  const scan = (value, where) => {
    if (typeof value === 'string') {
      if (SUPABASE_ANY.test(value)) remaining.push(where);
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => scan(v, `${where}[${i}]`));
    } else if (value && typeof value === 'object' && !(value instanceof Date) && !value._bsontype) {
      for (const [k, v] of Object.entries(value)) scan(v, where ? `${where}.${k}` : k);
    }
  };
  for (const a of await Article.find({}).select('-proofs.sourceHtml -proofs.authorHtml -fullTextHtml').lean()) {
    scan(a, `article ${a.manuscriptId || a._id}`);
  }
  for (const p of await Poster.find({}).lean()) scan(p, `poster ${p._id}`);
  if (remaining.length) {
    console.log(`\nStill pointing at Supabase${APPLY ? '' : ' (before applying)'}: ${remaining.length}`);
    remaining.slice(0, 50).forEach(r => console.log(`  ${r}`));
    if (remaining.length > 50) console.log(`  ...and ${remaining.length - 50} more`);
  } else {
    console.log('\nNo database fields point at Supabase any more.');
  }

  console.log(`\nSupabase files found: ${stats.found}, copied now: ${stats.copied}, already on server: ${stats.alreadyThere}, failed: ${stats.failed}`);
  if (!APPLY) console.log('Nothing was changed. Run again with --apply to copy the files and update the database.');
  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
