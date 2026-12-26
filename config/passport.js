const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const User = require('../models/User');

if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
  console.warn('WARNING: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set; Google sign-in is disabled.');
} else {
  passport.use(
    new GoogleStrategy(
      {
        clientID: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        callbackURL: process.env.GOOGLE_CALLBACK_URL || '/api/users/auth/google/callback',
        proxy: true,
      },
      async (accessToken, refreshToken, profile, done) => {
        try {
          // Only trust an email address that Google says the user has verified,
          // otherwise anyone could take over an account by naming its address.
          const primary = (profile.emails || []).find(e => e && e.value) || null;
          const email = primary ? String(primary.value).trim().toLowerCase() : '';
          const verified = primary && (primary.verified === true || primary.verified === 'true'
            || (profile._json && profile._json.email_verified === true));
          if (!email || !verified) {
            return done(null, false, { message: 'Your Google account has no verified email address' });
          }

          let user = await User.findOne({ googleId: profile.id });
          if (user) return done(null, user);

          // Link Google to an existing account with the same (verified) email
          user = await User.findOne({ email });
          if (user) {
            if (user.googleId && user.googleId !== profile.id) {
              return done(null, false, { message: 'This email is linked to a different Google account' });
            }
            user.googleId = profile.id;
            await user.save({ validateBeforeSave: false });
            return done(null, user);
          }

          // New accounts always start as authors; only an admin can grant other roles
          user = await User.create({
            name: (profile.displayName || email.split('@')[0]).slice(0, 200),
            email,
            googleId: profile.id,
          });
          return done(null, user);
        } catch (error) {
          return done(error, null);
        }
      }
    )
  );
}

// Sessions are not used (session: false); these exist only for passport's API completeness
passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser(async (id, done) => {
  try {
    done(null, await User.findById(id).select('-password'));
  } catch (error) {
    done(error, null);
  }
});
