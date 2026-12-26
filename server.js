const express = require('express');
const dotenv = require('dotenv');
dotenv.config(); // Load env vars before other imports

const isProduction = process.env.NODE_ENV === 'production';

// Login tokens are signed with JWT_SECRET: never run production without a strong one
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  if (isProduction) {
    console.error('FATAL: JWT_SECRET must be set to a random value of at least 32 characters in production.');
    process.exit(1);
  }
  console.warn('WARNING: JWT_SECRET is missing or shorter than 32 characters. Set a strong value before deploying.');
}
if (isProduction && !process.env.UPLOAD_DIR) {
  console.warn('WARNING: UPLOAD_DIR is not set. Uploaded files are written inside the app folder and are lost on redeploy; point it at a persistent volume.');
}
if (isProduction && !process.env.PUBLIC_API_URL) {
  console.warn('WARNING: PUBLIC_API_URL is not set. File links are built from the request host, which may be wrong behind a proxy.');
}

const cors = require('cors');
const connectDB = require('./config/db');
const passport = require('passport');
require('./config/passport'); // Passport config
const userRoutes = require('./routes/userRoutes');
const articleRoutes = require('./routes/articleRoutes');
const issueRoutes = require('./routes/issueRoutes');
const mergeRoutes = require('./routes/mergeRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const posterRoutes = require('./routes/posterRoutes');
const inquiryRoutes = require('./routes/inquiryRoutes');
const institutionRoutes = require('./routes/institutionRoutes');
const path = require('path');
const cookieParser = require('cookie-parser');
const morgan = require('morgan');
const { errorHandler } = require('./middleware/errorMiddleware');
const mongoSanitize = require('express-mongo-sanitize');
const compression = require('compression');
const xss = require('xss-clean');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

connectDB();

const app = express();

app.set('trust proxy', 1);
const { allowedOrigins } = require('./config/allowedOrigins');
app.use(cors({
  origin: allowedOrigins,
  credentials: true
}));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use(cookieParser());

if (process.env.NODE_ENV === 'development') {
  app.use(morgan('dev'));
}

// Rate limiting: a general limit for the whole API, and tighter ones for routes that
// are attractive to abuse (password guessing, account/email spam, heavy file work).
const makeLimiter = (windowMinutes, limit, message) => rateLimit({
  windowMs: windowMinutes * 60 * 1000,
  limit,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, message },
});
app.use('/api/', makeLimiter(15, 300, 'Too many requests, please try again later.'));

const authLimiter = makeLimiter(15, 20, 'Too many sign-in attempts, please try again in 15 minutes.');
app.use(['/api/users/login', '/api/users/register', '/api/users/auth/exchange'], authLimiter);
const passwordResetLimiter = makeLimiter(60, 5, 'Too many password reset requests, please try again in an hour.');
app.use(['/api/users/forgotpassword', '/api/users/resetpassword'], passwordResetLimiter);
const inquiryLimiter = makeLimiter(60, 10, 'Too many messages, please try again later.');
app.post('/api/inquiries', inquiryLimiter);
app.use('/api/merge-preview', makeLimiter(15, 30, 'Too many preview requests, please try again later.'));
const submissionLimiter = makeLimiter(60, 20, 'Too many submissions, please try again later.');
app.post('/api/articles', submissionLimiter);
app.post('/api/institutions', makeLimiter(60, 60, 'Too many new institutions, please try again later.'));

app.use(compression());
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  contentSecurityPolicy: false,
}));
app.use(mongoSanitize());
app.use(xss());

app.use(passport.initialize());

app.use('/api/users', userRoutes);
app.use('/api/articles', require('./routes/proofRoutes'));
app.use('/api/articles', articleRoutes);
app.use('/api/issues', issueRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/posters', posterRoutes);
app.use('/api/inquiries', inquiryRoutes);
app.use('/api/institutions', institutionRoutes);
app.use('/api', mergeRoutes);

app.get('/', (req, res) => {
  res.send('API is running...');
});

// Uploaded files: the storage folder (a persistent volume in production) first,
// then the older files that are committed in the repository's uploads folder.
const { UPLOAD_DIR, LEGACY_UPLOAD_DIR } = require('./utils/storage');
const uploadStaticOptions = {
  index: false,
  dotfiles: 'deny',
  maxAge: '7d',
  // Anything that is not a PDF or an image is downloaded, never displayed in the browser
  setHeaders: (res, filePath) => {
    if (!/\.(pdf|png|jpe?g|gif|webp)$/i.test(filePath)) {
      res.setHeader('Content-Disposition', 'attachment');
    }
  },
};
app.use('/uploads', express.static(UPLOAD_DIR, uploadStaticOptions));
if (UPLOAD_DIR !== LEGACY_UPLOAD_DIR) {
  app.use('/uploads', express.static(LEGACY_UPLOAD_DIR, uploadStaticOptions));
}

app.use('/api', (req, res) => res.status(404).json({ success: false, message: 'Not found' }));
app.use(errorHandler);

const PORT = process.env.PORT || 5005; // Default to 5005 matching frontend
app.listen(PORT, () => {
  console.log(`Server running in ${process.env.NODE_ENV} mode on port ${PORT}`);
  require('./utils/staleArticles').startStaleArticleScheduler();
});
