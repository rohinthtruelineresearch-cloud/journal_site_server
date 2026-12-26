// Dumps the database with mongodump into backups/backup-<date>/.
//
//   node scripts/backup_db.js
//
// The connection string (which contains the password) is written to a temporary config
// file readable only by this user (mode 0600) and passed with --config, so it never
// appears in the process list or shell history. mongodump is run without a shell
// (execFile), so nothing in MONGO_URI can be interpreted as a command.
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(__dirname, '../.env') });

const mongoUri = process.env.MONGO_URI;
if (!mongoUri) {
  console.error('MONGO_URI is not defined in .env');
  process.exit(1);
}
if (/[\r\n]/.test(mongoUri)) {
  console.error('MONGO_URI must be a single line');
  process.exit(1);
}

const backupDir = path.join(__dirname, '../backups');
fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });

const date = new Date().toISOString().replace(/[:.]/g, '-');
const backupPath = path.join(backupDir, `backup-${date}`);

// YAML double-quoted string: escape backslashes and quotes
const yamlQuote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const configPath = path.join(os.tmpdir(), `mongodump-${crypto.randomBytes(8).toString('hex')}.yaml`);
fs.writeFileSync(configPath, `uri: ${yamlQuote(mongoUri)}\n`, { mode: 0o600, flag: 'wx' });

const cleanup = () => {
  try { fs.unlinkSync(configPath); } catch { /* already gone */ }
};
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });

console.log(`Starting backup to ${backupPath}...`);

execFile('mongodump', ['--config', configPath, '--out', backupPath], { windowsHide: true }, (error, stdout, stderr) => {
  cleanup();
  if (error) {
    // mongodump never prints the password, but keep the output short anyway
    console.error(`Backup failed: ${error.code === 'ENOENT' ? 'mongodump is not installed or not on PATH' : error.message.split('\n')[0]}`);
    process.exit(1);
  }
  if (stderr) console.log(stderr.trim());
  console.log(`Backup completed successfully at ${backupPath}`);
});
