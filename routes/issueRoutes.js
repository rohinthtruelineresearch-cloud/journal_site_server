const express = require('express');
const router = express.Router();
const Issue = require('../models/Issue');
const Article = require('../models/Article');
const { protect, admin } = require('../middleware/authMiddleware');
const { isValidObjectId } = require('../utils/validation');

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

// @desc    Edit an issue: publication date, title, description, type
// @route   PUT /api/issues/:id
// @access  Private (Admin)
// body: { publicationDate: "YYYY-MM-DD", title, description, type, applyToArticles }
// applyToArticles: true also gives every published article in this issue the same
// published date (used on article pages, in citations and in Google Scholar data).
router.put('/:id', protect, admin, async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) {
            return res.status(404).json({ success: false, message: 'Issue not found' });
        }
        const issue = await Issue.findById(req.params.id);
        if (!issue) return res.status(404).json({ success: false, message: 'Issue not found' });

        const { publicationDate, title, description, type, applyToArticles } = req.body || {};
        let date = null;
        if (publicationDate !== undefined) {
            if (typeof publicationDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(publicationDate)) {
                return res.status(400).json({ success: false, message: 'Publication date must be a date (YYYY-MM-DD)' });
            }
            date = new Date(`${publicationDate}T00:00:00.000Z`);
            if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== publicationDate) {
                return res.status(400).json({ success: false, message: 'Publication date is not a real date' });
            }
            issue.publicationDate = date;
        }
        if (title !== undefined) {
            if (typeof title !== 'string') return res.status(400).json({ success: false, message: 'Invalid title' });
            issue.title = title.trim().slice(0, 200) || `Volume ${issue.volume}, Issue ${issue.issue}`;
        }
        if (description !== undefined) {
            if (typeof description !== 'string') return res.status(400).json({ success: false, message: 'Invalid description' });
            issue.description = description.trim().slice(0, 5000);
        }
        if (type !== undefined) {
            if (!['regular', 'special'].includes(type)) return res.status(400).json({ success: false, message: 'Invalid issue type' });
            issue.type = type;
        }
        await issue.save();

        let articlesUpdated = 0;
        if (applyToArticles === true) {
            const effective = date || issue.publicationDate;
            // Articles store their issue as text, e.g. "Vol 1, Issue 2"
            const result = await Article.updateMany(
                {
                    status: 'published',
                    issue: { $regex: `^\\s*Vol\\s*${issue.volume}\\s*,\\s*Issue\\s*${issue.issue}\\s*$`, $options: 'i' },
                },
                { $set: { publishedDate: effective } },
            );
            articlesUpdated = result.modifiedCount || 0;
        }

        res.json({ success: true, issue, articlesUpdated });
    } catch (error) {
        serverError(res, error);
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
