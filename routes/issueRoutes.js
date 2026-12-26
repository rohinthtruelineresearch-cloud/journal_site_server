const express = require('express');
const router = express.Router();
const Issue = require('../models/Issue');
const { protect, admin } = require('../middleware/authMiddleware');

const serverError = (res, error) => {
  console.error('Issue route error:', error);
  res.status(500).json({ success: false, message: process.env.NODE_ENV === 'production' ? 'Server error' : error.message });
};
const toPositiveInt = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 100000 ? n : null;
};

// @desc    Get next issue number for a volume
// @route   GET /api/issues/next-number/:volume
// @access  Private (Admin)
router.get('/next-number/:volume', protect, admin, async (req, res) => {
  try {
    const volume = toPositiveInt(req.params.volume);
    if (!volume) return res.status(400).json({ success: false, message: 'Invalid volume number' });

    // Find the issue with the highest number for this volume
    const lastIssue = await Issue.findOne({ volume }).sort({ issue: -1 });
    
    const nextIssueNumber = lastIssue ? lastIssue.issue + 1 : 1;
    
    res.json({ nextIssueNumber });
  } catch (error) {
    serverError(res, error);
  }
});

// @desc    Publish a new issue
// @route   POST /api/issues/publish
// @access  Private (Admin)
router.post('/publish', protect, admin, async (req, res) => {
    const volume = toPositiveInt(req.body.volume);
    const requestedIssue = req.body.issue === undefined || req.body.issue === '' ? null : toPositiveInt(req.body.issue);
    const title = typeof req.body.title === 'string' ? req.body.title.trim().slice(0, 200) : '';
    const description = typeof req.body.description === 'string' ? req.body.description.trim().slice(0, 5000) : undefined;
    const publishedMonth = typeof req.body.publishedMonth === 'string' && /^\d{4}-\d{2}$/.test(req.body.publishedMonth)
        ? req.body.publishedMonth : null;

    if (!volume) {
        return res.status(400).json({ success: false, message: "Volume number is required" });
    }
    if (req.body.issue !== undefined && req.body.issue !== '' && !requestedIssue) {
        return res.status(400).json({ success: false, message: "Invalid issue number" });
    }

    try {
        let issueNumber;
        const pubDate = publishedMonth ? new Date(`${publishedMonth}-01`) : Date.now();

        if (requestedIssue) {
            // Logic 1: Use strictly requested Issue Number
            issueNumber = requestedIssue;

            // Check if it exists
            let existingIssue = await Issue.findOne({ volume, issue: issueNumber });
            if (existingIssue) {
                // Update publicationDate if specified
                if (publishedMonth) {
                    existingIssue.publicationDate = pubDate;
                    await existingIssue.save();
                }
                return res.status(200).json(existingIssue);
            }
        } else {
            // Logic 2: Auto-increment (Fallback)
            const lastIssue = await Issue.findOne({ volume }).sort({ issue: -1 });
            issueNumber = lastIssue ? lastIssue.issue + 1 : 1;
        }

        const issue = await Issue.create({
            volume,
            issue: issueNumber,
            title: title || `Volume ${volume}, Issue ${issueNumber}`,
            description,
            type: ['regular', 'special'].includes(req.body.type) ? req.body.type : 'regular',
            publicationDate: pubDate
        });

        res.status(201).json(issue);
    } catch (error) {
        if (error.code === 11000) {
             // Race condition caught
 const existing = await Issue.findOne({ volume, issue: requestedIssue });
             return res.status(200).json(existing);
        } else {
            serverError(res, error);
        }
    }
});

// @desc    Get all issues
// @route   GET /api/issues
// @access  Public
router.get('/', async (req, res) => {
    try {
        const { type } = req.query;
        const query = { isPublished: true };
        if (typeof type === 'string' && type) {
            query.type = type;
        }

        const issues = await Issue.find(query).sort({ volume: -1, issue: -1 });
        res.json(issues);
    } catch (error) {
        serverError(res, error);
    }
});



module.exports = router;
