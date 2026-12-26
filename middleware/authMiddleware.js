const jwt = require('jsonwebtoken');
const User = require('../models/User');

// The login token comes from "Authorization: Bearer <token>" or the httpOnly "jwt" cookie
const getToken = (req) => {
  const header = req.headers.authorization;
  if (typeof header === 'string' && /^Bearer\s+/i.test(header)) {
    const token = header.replace(/^Bearer\s+/i, '').trim();
    // The frontend sends "Bearer null" / "Bearer undefined" when it has no token
    if (token && token !== 'null' && token !== 'undefined') return token;
  }
  if (req.cookies && typeof req.cookies.jwt === 'string' && req.cookies.jwt) return req.cookies.jwt;
  return null;
};

// Returns the signed-in user for a token, or null
const userFromToken = async (token) => {
  if (!token || !process.env.JWT_SECRET) return null;
  const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  if (!decoded || typeof decoded.id !== 'string') return null;
  return User.findById(decoded.id).select('-password -resetPasswordToken -resetPasswordExpire -oauthCode -oauthCodeExpire');
};

const protect = async (req, res, next) => {
  const token = getToken(req);
  if (!token) {
    return res.status(401).json({ success: false, message: 'Not authorized, no token' });
  }
  try {
    const user = await userFromToken(token);
    // A valid token for an account that was deleted must not pass
    if (!user) {
      return res.status(401).json({ success: false, message: 'Not authorized, account not found' });
    }
    req.user = user;
    return next();
  } catch (error) {
    return res.status(401).json({ success: false, message: 'Not authorized, token failed' });
  }
};

// For public routes that return more data to logged-in users.
// Sets req.user when a valid token is present; never rejects the request.
const optionalAuth = async (req, res, next) => {
  req.user = null;
  const token = getToken(req);
  if (token) {
    try {
      req.user = await userFromToken(token);
    } catch {
      req.user = null; // Invalid/expired token: treat as a visitor
    }
  }
  next();
};

// Rejections are 401 (not 403): the frontend and scripts/ci-smoke-test.js rely on that
const admin = (req, res, next) => {
  if (req.user && req.user.role === 'admin') return next();
  return res.status(401).json({ success: false, message: 'Not authorized as an admin' });
};

module.exports = { protect, admin, optionalAuth };
