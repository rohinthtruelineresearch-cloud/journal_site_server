// Colleges, universities and other affiliations offered in the submission form's searchable
// lists. Users can add a missing one; admins can verify, rename or remove entries.
const mongoose = require('mongoose');

const INSTITUTION_TYPES = ['college', 'university', 'affiliation', 'other'];
const MAX_NAME_LENGTH = 200;

// Tidy spacing for display, and a case/space/punctuation-insensitive key for duplicates
const cleanName = (name) => String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH);
const normalizeName = (name) => cleanName(name)
  .toLowerCase()
  .normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[.,'"`’()\-_/&]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const institutionSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: MAX_NAME_LENGTH },
  normalizedName: { type: String, required: true, unique: true },
  type: { type: String, enum: INSTITUTION_TYPES, default: 'other' },
  verified: { type: Boolean, default: false },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  // How many submissions used this name (busier entries are listed first)
  usageCount: { type: Number, default: 0 },
}, { timestamps: true });

institutionSchema.index({ type: 1, usageCount: -1 });

institutionSchema.pre('validate', function () {
  this.name = cleanName(this.name);
  this.normalizedName = normalizeName(this.name);
});

/**
 * Find an institution by name (ignoring case, spacing and punctuation) or create it.
 * Returns the document, or null if the name is too short to be useful.
 * @param {string} name
 * @param {object} options { type, createdBy, countUse }
 */
institutionSchema.statics.upsertByName = async function (name, { type = 'other', createdBy, countUse = false } = {}) {
  const display = cleanName(name);
  const key = normalizeName(display);
  if (key.length < 2) return null;
  const safeType = INSTITUTION_TYPES.includes(type) ? type : 'other';
  try {
    return await this.findOneAndUpdate(
      { normalizedName: key },
      {
        $setOnInsert: { name: display, normalizedName: key, type: safeType, createdBy, verified: false },
        ...(countUse ? { $inc: { usageCount: 1 } } : {}),
      },
      { upsert: true, new: true, runValidators: false }
    );
  } catch (err) {
    // Two requests created the same name at once: the other one won
    if (err && err.code === 11000) return this.findOne({ normalizedName: key });
    throw err;
  }
};

const Institution = mongoose.model('Institution', institutionSchema);

module.exports = Institution;
module.exports.INSTITUTION_TYPES = INSTITUTION_TYPES;
module.exports.normalizeName = normalizeName;
module.exports.cleanName = cleanName;
