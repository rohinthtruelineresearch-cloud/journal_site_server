// Creates an admin account, or resets the password of an existing one and makes it an admin.
//
//   ADMIN_EMAIL=editor@jaeid.com ADMIN_PASSWORD='a strong password' node create_admin.js
//
// Both values are required: there is no default account or password.
const mongoose = require('mongoose');
const dotenv = require('dotenv');

dotenv.config({ path: './.env' });

const User = require('./models/User');
const connectDB = require('./config/db');
const { isValidEmail, normalizeEmail, passwordProblem } = require('./utils/validation');

const createAdmin = async () => {
  const adminEmail = normalizeEmail(process.env.ADMIN_EMAIL);
  const adminPassword = process.env.ADMIN_PASSWORD;

  if (!isValidEmail(adminEmail)) {
    console.error('Set ADMIN_EMAIL to the admin\'s email address.');
    process.exit(1);
  }
  const problem = passwordProblem(adminPassword);
  if (problem) {
    console.error(`ADMIN_PASSWORD is not strong enough: ${problem}.`);
    process.exit(1);
  }

  await connectDB();
  let exitCode = 0;
  try {
    let user = await User.findOne({ email: adminEmail });
    if (user) {
      user.password = adminPassword;
      user.role = 'admin';
      await user.save();
      console.log(`Admin ${adminEmail} already existed: password reset and role set to admin.`);
    } else {
      await User.create({ name: 'Admin User', email: adminEmail, password: adminPassword, role: 'admin' });
      console.log(`Admin user created: ${adminEmail}`);
    }
  } catch (err) {
    console.error(err.message);
    exitCode = 1;
  } finally {
    await mongoose.connection.close();
    process.exit(exitCode);
  }
};

createAdmin();
