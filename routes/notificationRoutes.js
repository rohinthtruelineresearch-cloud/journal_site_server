const express = require('express');
const router = express.Router();
const Notification = require('../models/Notification');
const { protect, admin } = require('../middleware/authMiddleware');
const { isValidObjectId } = require('../utils/validation');

const TYPES = ['info', 'warning', 'important', 'update'];
const ROLES = ['author', 'reviewer', 'all'];

// Notification links are paths on our own site ("/author"), never other sites or javascript:
const isSafeLink = (link) => typeof link === 'string' && /^\/(?![\/\\])[^\s]*$/.test(link) && link.length <= 500;

// Notifications this user may see: sent to them, or broadcast to their role / everyone
const visibleTo = (user) => ({
  $or: [
    { recipient: user._id },
    { $and: [{ recipient: null }, { $or: [{ targetRoles: 'all' }, { targetRoles: user.role }] }] },
  ],
});

const serverError = (res, error) => {
  console.error('Notification route error:', error);
  res.status(500).json({ success: false, message: process.env.NODE_ENV === 'production' ? 'Server error' : error.message });
};

// @desc    Create a new notification (Admin only)
// @route   POST /api/notifications
// @access  Private/Admin
router.post('/', protect, admin, async (req, res) => {
  const { title, message, type, targetRoles, link } = req.body;

  if (typeof title !== 'string' || !title.trim() || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ success: false, message: 'Title and message are required' });
  }
  if (type !== undefined && !TYPES.includes(type)) {
    return res.status(400).json({ success: false, message: 'Unknown notification type' });
  }
  const roles = targetRoles === undefined ? ['all'] : targetRoles;
  if (!Array.isArray(roles) || roles.length === 0 || !roles.every(r => ROLES.includes(r))) {
    return res.status(400).json({ success: false, message: 'Unknown target role' });
  }
  if (link !== undefined && link !== '' && !isSafeLink(link)) {
    return res.status(400).json({ success: false, message: 'Links must be a page on this site, e.g. /author' });
  }

  try {
    const notification = await Notification.create({
      title: title.trim().slice(0, 200),
      message: message.trim().slice(0, 2000),
      type: type || 'info',
      targetRoles: roles,
      link: link || undefined,
      createdBy: req.user._id,
    });

    res.status(201).json(notification);
  } catch (error) {
    res.status(400).json({ success: false, message: 'Could not create the notification' });
  }
});

// @desc    Get all notifications for current user
// @route   GET /api/notifications
// @access  Private
router.get('/', protect, async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin';
    let query = Notification.find(visibleTo(req.user)).sort({ createdAt: -1 }).limit(50);
    // Only editors see who triggered a notification (reviewer names stay confidential)
    if (isAdmin) query = query.populate('createdBy', 'name');
    const notifications = await query;

    const notificationsWithReadStatus = notifications.map(notif => ({
      _id: notif._id,
      title: notif.title,
      message: notif.message,
      type: notif.type,
      link: isSafeLink(notif.link) ? notif.link : undefined,
      createdAt: notif.createdAt,
      ...(isAdmin ? { createdBy: notif.createdBy } : {}),
      isRead: notif.readBy.some(id => id.equals(req.user._id)),
    }));

    res.json(notificationsWithReadStatus);
  } catch (error) {
    serverError(res, error);
  }
});

// @desc    Get unread notification count
// @route   GET /api/notifications/unread-count
// @access  Private
router.get('/unread-count', protect, async (req, res) => {
  try {
    const count = await Notification.countDocuments({ ...visibleTo(req.user), readBy: { $ne: req.user._id } });

    res.json({ count });
  } catch (error) {
    serverError(res, error);
  }
});

// @desc    Mark notification as read
// @route   PUT /api/notifications/:id/read
// @access  Private
router.put('/:id/read', protect, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }
    // Only a notification this user can see (other users' notifications look missing)
    const result = await Notification.updateOne(
      { _id: req.params.id, ...visibleTo(req.user) },
      { $addToSet: { readBy: req.user._id } }
    );
    if (result.matchedCount === 0) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }

    res.json({ success: true, message: 'Marked as read' });
  } catch (error) {
    serverError(res, error);
  }
});

// @desc    Mark all notifications as read
// @route   PUT /api/notifications/read-all
// @access  Private
router.put('/read-all', protect, async (req, res) => {
  try {
    await Notification.updateMany(
      { ...visibleTo(req.user), readBy: { $ne: req.user._id } },
      {
        $addToSet: { readBy: req.user._id }
      }
    );

    res.json({ success: true, message: 'All notifications marked as read' });
  } catch (error) {
    serverError(res, error);
  }
});

// @desc    Delete a notification (Admin only)
// @route   DELETE /api/notifications/:id
// @access  Private/Admin
router.delete('/:id', protect, admin, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }
    const notification = await Notification.findById(req.params.id);
    if (!notification) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }
    await notification.deleteOne();
    res.json({ success: true, message: 'Notification deleted' });
  } catch (error) {
    serverError(res, error);
  }
});

// @desc    Get all notifications (Admin view)
// @route   GET /api/notifications/admin
// @access  Private/Admin
router.get('/admin', protect, admin, async (req, res) => {
  try {
    const notifications = await Notification.find({})
      .sort({ createdAt: -1 })
      .limit(500)
      .populate('createdBy', 'name');

    res.json(notifications);
  } catch (error) {
    serverError(res, error);
  }
});

module.exports = router;
