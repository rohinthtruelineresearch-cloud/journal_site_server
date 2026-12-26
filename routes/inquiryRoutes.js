const express = require('express');
const router = express.Router();
const Inquiry = require('../models/Inquiry');
const { protect, admin } = require('../middleware/authMiddleware');
const { isValidEmail, normalizeEmail, isValidObjectId, cleanString } = require('../utils/validation');

const STATUSES = ['new', 'read', 'replied', 'closed'];

// @desc    Submit a new inquiry
// @route   POST /api/inquiries
// @access  Public (rate limited in server.js)
router.post('/', async (req, res) => {
  try {
    const name = cleanString(req.body && req.body.name, 200);
    const email = normalizeEmail(req.body && req.body.email);
    const submissionId = cleanString(req.body && req.body.submissionId, 50);
    const message = cleanString(req.body && req.body.message, 5000);

    if (!name || !message) {
      return res.status(400).json({ message: 'Please provide name, email and message' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ message: 'Please enter a valid email address' });
    }

    const inquiry = await Inquiry.create({ name, email, submissionId, message });

    // Only confirm receipt; the stored record is for the editors
    res.status(201).json({ message: 'Inquiry submitted successfully', inquiry: { _id: inquiry._id } });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @desc    Get all inquiries
// @route   GET /api/inquiries
// @access  Private/Admin
router.get('/', protect, admin, async (req, res) => {
  try {
    const inquiries = await Inquiry.find().sort({ createdAt: -1 }).limit(500);
    res.json(inquiries);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @desc    Update inquiry status
// @route   PUT /api/inquiries/:id
// @access  Private/Admin
router.put('/:id', protect, admin, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Inquiry not found' });
    const { status } = req.body || {};
    if (!STATUSES.includes(status)) return res.status(400).json({ message: 'Unknown status' });

    const inquiry = await Inquiry.findById(req.params.id);
    if (!inquiry) return res.status(404).json({ message: 'Inquiry not found' });

    inquiry.status = status;
    res.json(await inquiry.save());
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;
