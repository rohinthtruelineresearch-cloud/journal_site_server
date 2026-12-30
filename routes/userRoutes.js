const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const passport = require('passport');
const User = require('../models/User');
const { protect, admin } = require('../middleware/authMiddleware');
const sendEmail = require('../utils/sendEmail');
const { isAllowedOrigin } = require('../config/allowedOrigins');
const {
  isValidEmail, normalizeEmail, isValidObjectId, passwordProblem, cleanString,
} = require('../utils/validation');

// Login sessions last 7 days (token and cookie must match)
const TOKEN_LIFETIME_DAYS = 7;

const generateToken = (id) => jwt.sign({ id: String(id) }, process.env.JWT_SECRET, {
  expiresIn: `${TOKEN_LIFETIME_DAYS}d`,
  algorithm: 'HS256',
});

const cookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: process.env.NODE_ENV === 'production' ? 'None' : 'Lax',
  maxAge: TOKEN_LIFETIME_DAYS * 24 * 60 * 60 * 1000,
  path: '/'
};

// Links in emails (password reset) and Google sign-in redirects point at the website
const frontendUrl = () => (
  process.env.FRONTEND_URL
  || (process.env.NODE_ENV === 'production' ? 'https://www.jaieid.com' : 'http://localhost:3000')
).replace(/\/+$/, '');

const serverError = (res, error, label) => {
  console.error(`${label}:`, error);
  res.status(500).json({
    success: false,
    message: process.env.NODE_ENV === 'production' ? 'Server error' : error.message,
  });
};

// Existing accounts may have been stored with capital letters, so match both forms
const findByEmail = (email) => {
  const raw = typeof email === 'string' ? email.trim() : '';
  const lower = raw.toLowerCase();
  if (!raw) return null;
  return User.findOne({ email: { $in: [...new Set([raw, lower])] } });
};

const PROFILE_FIELDS = [
  'orcid', 'workplace', 'jobType', 'title', 'firstName', 'middleName', 'lastName', 'facebook',
  'twitter', 'affiliation', 'address1', 'address2', 'zipCode', 'city', 'country', 'expertise', 'biography',
];
const profileJson = (user) => ({
  _id: user._id,
  name: user.name,
  email: user.email,
  role: user.role,
  ...Object.fromEntries(PROFILE_FIELDS.map(f => [f, user[f]])),
});

// @desc    Register a new user
// @route   POST /api/users/register
// @access  Public
// New accounts are always authors: the role cannot be chosen here.
router.post('/register', async (req, res) => {
  const name = cleanString(req.body && req.body.name, 200);
  const email = normalizeEmail(req.body && req.body.email);
  const { password } = req.body || {};

  if (!name) return res.status(400).json({ success: false, message: 'Please enter your name' });
  if (!isValidEmail(email)) return res.status(400).json({ success: false, message: 'Please enter a valid email address' });
  const problem = passwordProblem(password, name);
  if (problem) return res.status(400).json({ success: false, message: problem });

  try {
    if (await findByEmail(email)) {
      return res.status(400).json({ success: false, message: 'User already exists' });
    }

    const user = await User.create({ name, email, password });
    const token = generateToken(user._id);
    res.cookie('jwt', token, cookieOptions);

    res.status(201).json({
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      token,
    });
  } catch (error) {
    if (error && error.code === 11000) return res.status(400).json({ success: false, message: 'User already exists' });
    serverError(res, error, 'Register error');
  }
});

// @desc    Auth user & get token
// @route   POST /api/users/login
// @access  Public
router.post('/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    return res.status(400).json({ success: false, message: 'Please enter your email and password' });
  }

  try {
    const user = await findByEmail(email);

    // Google-only accounts have no password
    if (user && user.password && (await user.matchPassword(password))) {
      const token = generateToken(user._id);
      res.cookie('jwt', token, cookieOptions);

      res.json({
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        token,
      });
    } else {
      res.status(401).json({ success: false, message: 'Invalid email or password' });
    }
  } catch (error) {
    serverError(res, error, 'Login error');
  }
});

// @desc    Logout user / clear cookie
// @route   POST /api/users/logout
// @access  Public
router.post('/logout', (req, res) => {
  // Clear the cookie with every combination of options it may have been set with
  res.cookie('jwt', '', { ...cookieOptions, maxAge: 0, expires: new Date(0) });
  res.cookie('jwt', '', { httpOnly: true, secure: true, sameSite: 'None', expires: new Date(0), path: '/' });
  res.cookie('jwt', '', { httpOnly: true, secure: false, sameSite: 'Lax', expires: new Date(0), path: '/' });
  res.clearCookie('jwt', { path: '/api/users' });
  res.clearCookie('jwt', { path: '/api' });
  res.clearCookie('jwt');

  res.setHeader('Clear-Site-Data', '"cookies", "storage"');
  res.status(200).json({ success: true, message: 'Logged out successfully' });
});

// @desc    Auth with Google
// @route   GET /api/users/auth/google
// @access  Public
router.get('/auth/google', (req, res, next) => {
  // "from" is where to send the user back to; only our own sites are accepted
  const from = typeof req.query.from === 'string' && isAllowedOrigin(req.query.from)
    ? new URL(req.query.from).origin
    : undefined;
  passport.authenticate('google', { scope: ['profile', 'email'], state: from, session: false })(req, res, next);
});

// @desc    Update user profile
// @route   PUT /api/users/profile
// @access  Private
router.put('/profile', protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    const body = req.body || {};

    if (typeof body.name === 'string' && body.name.trim()) user.name = body.name.trim().slice(0, 200);

    // Changing the email: it must be valid and not belong to another account
    if (typeof body.email === 'string' && body.email.trim() && normalizeEmail(body.email) !== normalizeEmail(user.email)) {
      const email = normalizeEmail(body.email);
      if (!isValidEmail(email)) return res.status(400).json({ success: false, message: 'Please enter a valid email address' });
      const existing = await findByEmail(email);
      if (existing && !existing._id.equals(user._id)) {
        return res.status(400).json({ success: false, message: 'This email is already used by another account' });
      }
      user.email = email;
    }

    // Changing the password: the current one is required (when the account has one)
    if (body.password) {
      if (user.password && !(typeof body.currentPassword === 'string' && await user.matchPassword(body.currentPassword))) {
        return res.status(400).json({ success: false, message: 'Your current password is incorrect' });
      }
      const problem = passwordProblem(body.password, user.name);
      if (problem) return res.status(400).json({ success: false, message: problem });
      user.password = body.password;
    }

    // Profile details only; the role can never be changed here
    for (const field of PROFILE_FIELDS) {
      if (typeof body[field] === 'string' && body[field].trim()) {
        user[field] = body[field].trim().slice(0, field === 'biography' ? 5000 : 300);
      }
    }

    const updatedUser = await user.save();
    res.json({ ...profileJson(updatedUser), token: generateToken(updatedUser._id) });
  } catch (error) {
    serverError(res, error, 'Profile update error');
  }
});

// @desc    Get user profile
// @route   GET /api/users/profile
// @access  Private
router.get('/profile', protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    res.set('ETag', false); // Disable ETag to prevent 304
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.json(profileJson(user));
  } catch (error) {
    serverError(res, error, 'Profile error');
  }
});

// @desc    Get all users (with optional role filter)
// @route   GET /api/users
// @access  Private/Admin
router.get('/', protect, admin, async (req, res) => {
  try {
    const { role } = req.query;
    const query = {};
    if (role !== undefined) {
      if (!User.schema.path('role').enumValues.includes(role)) {
        return res.status(400).json({ success: false, message: 'Unknown role' });
      }
      query.role = role;
    }
    const users = await User.find(query)
      .select('-password -resetPasswordToken -resetPasswordExpire -oauthCode -oauthCodeExpire -googleId');
    res.json(users);
  } catch (error) {
    serverError(res, error, 'List users error');
  }
});

// @desc    Google auth callback
// @route   GET /api/users/auth/google/callback
// @access  Public
router.get(
  '/auth/google/callback',
  (req, res, next) => passport.authenticate('google', {
    session: false,
    failureRedirect: `${frontendUrl()}/login?error=google`,
  })(req, res, next),
  async (req, res) => {
    try {
      res.cookie('jwt', generateToken(req.user._id), cookieOptions);

      // Only send users back to our own sites (prevents token theft via a crafted "from" link)
      const stateUrl = req.query.state;
      const targetUrl = isAllowedOrigin(stateUrl) ? new URL(stateUrl).origin : new URL(frontendUrl()).origin;

      // Hand over a single-use 60-second code instead of the token itself;
      // the frontend exchanges it via POST /api/users/auth/exchange.
      const user = await User.findById(req.user._id);
      const code = user.getOAuthCode();
      await user.save({ validateBeforeSave: false });

      res.redirect(`${targetUrl}/login?success=true&code=${encodeURIComponent(code)}`);
    } catch (error) {
      console.error('Google callback error:', error.message);
      res.redirect(`${frontendUrl()}/login?error=google`);
    }
  }
);

// @desc    Exchange a one-time Google sign-in code for a login token
// @route   POST /api/users/auth/exchange
// @access  Public (requires a valid, unused, unexpired code)
router.post('/auth/exchange', async (req, res) => {
  try {
    const { code } = req.body || {};
    if (!code || typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) {
      return res.status(400).json({ success: false, message: 'Sign-in code missing or invalid' });
    }

    const hashed = crypto.createHash('sha256').update(code).digest('hex');
    // Atomically find and clear the code so it can only be used once
    const user = await User.findOneAndUpdate(
      { oauthCode: hashed, oauthCodeExpire: { $gt: Date.now() } },
      { $unset: { oauthCode: 1, oauthCodeExpire: 1 } },
      { new: true }
    );

    if (!user) {
      return res.status(400).json({ success: false, message: 'Sign-in link expired or already used. Please sign in again.' });
    }

    const token = generateToken(user._id);
    res.cookie('jwt', token, cookieOptions);
    res.json({
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      token,
    });
  } catch (error) {
    serverError(res, error, 'Code exchange error');
  }
});

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const RESET_REPLY = 'If an account exists for this email, a password reset link has been sent.';

// @desc    Forgot Password
// @route   POST /api/users/forgotpassword
// @access  Public
// Always gives the same answer, so the form cannot be used to find out who has an account.
router.post('/forgotpassword', async (req, res) => {
  const email = normalizeEmail(req.body && req.body.email);
  if (!isValidEmail(email)) {
    return res.status(400).json({ success: false, error: 'Please enter a valid email address', message: 'Please enter a valid email address' });
  }

  try {
    const user = await findByEmail(email);
    if (user) {
      const resetToken = user.getResetPasswordToken();
      await user.save({ validateBeforeSave: false });

      const resetUrl = `${frontendUrl()}/reset-password/${encodeURIComponent(resetToken)}`;
      try {
        await sendEmail({
          email: user.email,
          subject: 'Reset your JAIEID password',
          message: `You (or someone else) asked to reset the password for your account.\n\nOpen this link within 10 minutes to choose a new password:\n${resetUrl}\n\nIf you did not ask for this, you can ignore this email; your password will not change.`,
          html: `
            <p>You (or someone else) asked to reset the password for your account.</p>
            <p><a href="${escapeHtml(resetUrl)}" clicktracking="off">Choose a new password</a> (the link works for 10 minutes).</p>
            <p>If you did not ask for this, you can ignore this email; your password will not change.</p>
          `,
        });
      } catch (err) {
        console.error('Password reset email failed:', err.message);
        user.resetPasswordToken = undefined;
        user.resetPasswordExpire = undefined;
        await user.save({ validateBeforeSave: false });
        return res.status(500).json({ success: false, error: 'The email could not be sent. Please try again later.' });
      }
    }
    res.status(200).json({ success: true, data: RESET_REPLY, message: RESET_REPLY });
  } catch (error) {
    serverError(res, error, 'Forgot password error');
  }
});

// @desc    Reset Password
// @route   PUT /api/users/resetpassword/:resetToken
// @access  Public (requires the emailed token)
router.put('/resetpassword/:resetToken', async (req, res) => {
  try {
    const { resetToken } = req.params;
    if (!/^[a-f0-9]{40,128}$/.test(resetToken)) {
      return res.status(400).json({ success: false, error: 'Invalid or expired reset link', message: 'Invalid or expired reset link' });
    }

    const resetPasswordToken = crypto.createHash('sha256').update(resetToken).digest('hex');
    const user = await User.findOne({
      resetPasswordToken,
      resetPasswordExpire: { $gt: Date.now() },
    });
    if (!user) {
      return res.status(400).json({ success: false, error: 'Invalid or expired reset link', message: 'Invalid or expired reset link' });
    }

    const problem = passwordProblem(req.body && req.body.password, user.name);
    if (problem) return res.status(400).json({ success: false, error: problem, message: problem });

    user.password = req.body.password;
    user.resetPasswordToken = undefined;
    user.resetPasswordExpire = undefined;
    // A pending Google sign-in code is useless after a reset; drop it too
    user.oauthCode = undefined;
    user.oauthCodeExpire = undefined;
    await user.save();

    res.status(200).json({ success: true, data: 'Password updated. Please log in with your new password.' });
  } catch (error) {
    serverError(res, error, 'Reset password error');
  }
});

// @desc    Update user role (Admin only)
// @route   PUT /api/users/:id/role
// @access  Private/Admin
router.put('/:id/role', protect, admin, async (req, res) => {
  const { role } = req.body || {};
  if (!User.schema.path('role').enumValues.includes(role)) {
    return res.status(400).json({ success: false, message: 'Unknown role' });
  }
  if (!isValidObjectId(req.params.id)) {
    return res.status(404).json({ success: false, message: 'User not found' });
  }

  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    // Keep at least one admin, and stop admins locking themselves out by mistake
    if (user.role === 'admin' && role !== 'admin') {
      if (user._id.equals(req.user._id)) {
        return res.status(400).json({ success: false, message: 'You cannot remove your own admin role' });
      }
      const admins = await User.countDocuments({ role: 'admin' });
      if (admins <= 1) return res.status(400).json({ success: false, message: 'There must be at least one admin' });
    }

    user.role = role;
    await user.save({ validateBeforeSave: false });
    res.json({ success: true, message: `User role updated to ${role}` });
  } catch (error) {
    serverError(res, error, 'Role update error');
  }
});

module.exports = router;
