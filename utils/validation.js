// Small shared input checks used by the routes.
const mongoose = require('mongoose');

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-zA-Z]{2,}$/;
const PASSWORD_SYMBOL_RE = /[!@#$%^&*(),.?":{}|<>_\-+=~`'[\]\\/;]/;

const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
const isValidEmail = (v) => typeof v === 'string' && v.length <= 254 && EMAIL_RE.test(v.trim());
const normalizeEmail = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const isValidObjectId = (v) => typeof v === 'string' && mongoose.Types.ObjectId.isValid(v) && /^[a-f\d]{24}$/i.test(v);
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const cleanString = (v, max = 1000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const digitsOnly = (v) => String(v ?? '').replace(/\D/g, '');

// Same rules as the registration and reset-password pages.
// Returns an error message, or '' when the password is acceptable.
const passwordProblem = (password, name) => {
  if (typeof password !== 'string') return 'Password is required';
  if (password.length < 8) return 'Password must be at least 8 characters long';
  if (password.length > 128) return 'Password must be at most 128 characters long';
  if (!/[A-Z]/.test(password)) return 'Password must contain at least one uppercase letter';
  if (!/[a-z]/.test(password)) return 'Password must contain at least one lowercase letter';
  if (!/[0-9]/.test(password)) return 'Password must contain at least one number';
  if (!PASSWORD_SYMBOL_RE.test(password)) return 'Password must contain at least one symbol';
  if (typeof name === 'string' && name && password.toLowerCase() === name.trim().toLowerCase()) {
    return 'Password cannot be the same as your name';
  }
  return '';
};

// Compare two ids (ObjectId, populated document or string) safely
const sameId = (a, b) => {
  if (!a || !b) return false;
  const idA = a._id || a;
  const idB = b._id || b;
  return String(idA) === String(idB);
};

module.exports = {
  isNonEmptyString,
  isValidEmail,
  normalizeEmail,
  isValidObjectId,
  escapeRegex,
  cleanString,
  digitsOnly,
  passwordProblem,
  sameId,
};
