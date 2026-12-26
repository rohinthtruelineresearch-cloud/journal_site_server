// Searchable list of colleges / universities / affiliations for the submission form.
//   GET    /api/institutions?q=&limit=20&type=   public search
//   POST   /api/institutions                     signed-in users add a missing name
//   PUT    /api/institutions/:id                 admin: rename, change type, verify
//   DELETE /api/institutions/:id                 admin: remove
const express = require('express');
const router = express.Router();
const Institution = require('../models/Institution');
const { INSTITUTION_TYPES, normalizeName, cleanName } = require('../models/Institution');
const { protect, admin } = require('../middleware/authMiddleware');
const { escapeRegex, isValidObjectId } = require('../utils/validation');

const toJson = (i) => ({ _id: i._id, name: i.name, type: i.type, verified: i.verified });

router.get('/', async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const type = typeof req.query.type === 'string' && INSTITUTION_TYPES.includes(req.query.type) ? req.query.type : null;

    const filter = {};
    if (q) {
      // Escaped: user text is matched literally, never run as a regular expression
      const words = normalizeName(q).split(' ').filter(Boolean).slice(0, 6);
      filter.$and = words.map(w => ({ normalizedName: { $regex: escapeRegex(w) } }));
    }
    // Entries of other types are still useful (a university can be an affiliation),
    // so the type only orders the results
    const docs = await Institution.find(filter)
      .sort({ verified: -1, usageCount: -1, name: 1 })
      .limit(type ? limit * 3 : limit)
      .lean();
    const sorted = type
      ? [...docs.filter(d => d.type === type), ...docs.filter(d => d.type !== type)].slice(0, limit)
      : docs;
    res.set('Cache-Control', 'public, max-age=60');
    res.json(sorted.map(toJson));
  } catch (error) {
    console.error('Institution search error:', error);
    res.status(500).json({ success: false, message: 'Could not search institutions' });
  }
});

router.post('/', protect, async (req, res) => {
  try {
    const name = cleanName(req.body && req.body.name);
    if (normalizeName(name).length < 2) {
      return res.status(400).json({ success: false, message: 'Please enter the institution name' });
    }
    const type = INSTITUTION_TYPES.includes(req.body.type) ? req.body.type : 'other';
    const institution = await Institution.upsertByName(name, { type, createdBy: req.user._id });
    res.status(201).json(toJson(institution));
  } catch (error) {
    console.error('Institution create error:', error);
    res.status(500).json({ success: false, message: 'Could not save the institution' });
  }
});

router.put('/:id', protect, admin, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Institution not found' });
    const institution = await Institution.findById(req.params.id);
    if (!institution) return res.status(404).json({ success: false, message: 'Institution not found' });
    if (typeof req.body.name === 'string' && normalizeName(req.body.name).length >= 2) institution.name = req.body.name;
    if (INSTITUTION_TYPES.includes(req.body.type)) institution.type = req.body.type;
    if (typeof req.body.verified === 'boolean') institution.verified = req.body.verified;
    await institution.save();
    res.json(toJson(institution));
  } catch (error) {
    if (error && error.code === 11000) {
      return res.status(400).json({ success: false, message: 'An institution with this name already exists' });
    }
    console.error('Institution update error:', error);
    res.status(500).json({ success: false, message: 'Could not update the institution' });
  }
});

router.delete('/:id', protect, admin, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Institution not found' });
    const result = await Institution.deleteOne({ _id: req.params.id });
    if (result.deletedCount === 0) return res.status(404).json({ success: false, message: 'Institution not found' });
    res.json({ success: true });
  } catch (error) {
    console.error('Institution delete error:', error);
    res.status(500).json({ success: false, message: 'Could not delete the institution' });
  }
});

module.exports = router;
