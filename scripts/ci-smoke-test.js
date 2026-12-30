// CI smoke test: boots the API against a throwaway MongoDB and checks key endpoints,
// including the access rules (public vs. private article data, admin-only routes).
//
// Run:  MONGO_URI=mongodb://localhost:27017/journal_ci npm run test:smoke
// Never point MONGO_URI at the production database: this creates test users/articles.
const { spawn } = require('child_process');
const path = require('path');
const { PDFDocument } = require('pdf-lib');

const PORT = process.env.PORT || '5055';
const BASE = `http://localhost:${PORT}`;
const uri = process.env.MONGO_URI || '';

if (!uri || /mongodb\.net|mongodb\+srv/i.test(uri)) {
  console.error('Refusing to run: set MONGO_URI to a throwaway local database (not Atlas/production).');
  process.exit(1);
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};

const api = async (route, { method = 'GET', token, json, form } = {}) => {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (json) headers['Content-Type'] = 'application/json';
  const body = json ? JSON.stringify(json) : form;
  const res = await fetch(BASE + route, { method, headers, body });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
};

const startServer = () => new Promise((resolve, reject) => {
  const server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    // SMTP blanked so the test server never sends real email (even when .env has SMTP set):
    // dotenv does not replace variables that are already set, so emails use the mock sender
    env: { ...process.env, PORT, STALE_CHECK_ENABLED: 'false', SMTP_EMAIL: '', SMTP_PASSWORD: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let listening = false;
  let dbReady = false;
  const timer = setTimeout(() => reject(new Error(`Server did not start within 60s.\n${output}`)), 60000);
  const onData = (chunk) => {
    output += chunk;
    if (/Server running/.test(output)) listening = true;
    if (/MongoDB Connected/.test(output)) dbReady = true;
    if (listening && dbReady) { clearTimeout(timer); resolve(server); }
  };
  server.stdout.on('data', onData);
  server.stderr.on('data', onData);
  server.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Server exited early (code ${code}).\n${output}`)); });
});

(async () => {
  let server;
  try {
    server = await startServer();
    check('server boots and connects to MongoDB', true);

    let r = await api('/');
    check('GET / responds', r.status === 200 && /API is running/.test(r.data));
    r = await api('/api/issues');
    check('GET /api/issues is public', r.status === 200 && Array.isArray(r.data));
    r = await api('/api/articles');
    check('GET /api/articles is public', r.status === 200 && Array.isArray(r.data));

    // Admin-only routes reject anonymous users
    for (const route of ['/api/articles/stats', '/api/articles/attention', '/api/users', '/api/inquiries']) {
      r = await api(route);
      check(`${route} requires login`, r.status === 401, `status ${r.status}`);
    }

    // Register + login
    const email = `ci-${Date.now()}@example.com`;
    const password = 'CiSmoke#2026a';
    r = await api('/api/users/register', { method: 'POST', json: { name: 'CI Author', email, password } });
    check('register', r.status === 201, `status ${r.status}`);
    r = await api('/api/users/register', { method: 'POST', json: { name: 'CI Weak', email: `weak-${email}`, password: 'short' } });
    check('weak passwords are rejected', r.status === 400);
    r = await api('/api/users/login', { method: 'POST', json: { email, password } });
    const token = r.data && r.data.token;
    check('login returns a token', r.status === 200 && !!token);
    r = await api('/api/users/login', { method: 'POST', json: { email, password: 'wrong-Password1!' } });
    check('wrong password is rejected', r.status === 401);
    r = await api('/api/users/profile', { token });
    check('profile with token', r.status === 200 && r.data.email === email);
    r = await api('/api/articles/stats', { token });
    check('authors cannot use admin routes', r.status === 401);
    r = await api('/api/issues/publish', { method: 'POST', token, json: { volume: 99, issue: 1, title: 'CI should not create this' } });
    check('authors cannot publish an issue', r.status === 401, `status ${r.status}`);
    r = await api('/api/issues/next-number/1', { token });
    check('authors cannot read the next issue number', r.status === 401, `status ${r.status}`);

    // Submit an article as multipart (like the submit page) with a manuscript file
    const pdfBytes = Buffer.from('%PDF-1.4\n% CI smoke test manuscript\n%%EOF\n');
    const reviewer = (n, overrides = {}) => ({
      name: `Reviewer ${n}`, email: `reviewer${n}@university-${n}.edu`, phone: `+91 98765 4321${n}`,
      designation: 'Professor', department: 'Computer Science', college: '',
      university: n === 1 ? 'CI Smoke University' : '', institution: n === 1 ? '' : `Institute ${n}`,
      expertise: 'Machine learning', country: 'India', ...overrides,
    });
    const submission = (overrides = {}, file = { bytes: pdfBytes, name: 'ci manuscript.pdf' }) => {
      const fields = {
        title: 'CI smoke test article',
        abstract: 'Created by the CI smoke test.',
        keywords: JSON.stringify(['testing', 'automation']),
        authors: JSON.stringify([{ firstName: 'CI', lastName: 'Author', email, institution: 'CI Smoke College' }]),
        suggestedReviewers: JSON.stringify([reviewer(1), reviewer(2)]),
        opposedReviewers: JSON.stringify([]),
        coverLetterText: 'Dear Editor,\nPlease consider this CI paper.',
        wantsReviewerRole: 'true',
        ...overrides,
      };
      const f = new FormData();
      for (const [k, v] of Object.entries(fields)) f.append(k, v);
      f.append('manuscript', new Blob([file.bytes], { type: 'application/pdf' }), file.name);
      return f;
    };

    // The server repeats the submit page's checks
    r = await api('/api/articles', { method: 'POST', token, form: submission({ suggestedReviewers: JSON.stringify([reviewer(1)]) }) });
    check('submission needs at least 2 suggested reviewers', r.status === 400, `status ${r.status}`);
    r = await api('/api/articles', { method: 'POST', token, form: submission({ suggestedReviewers: JSON.stringify([reviewer(1), reviewer(2, { phone: '12-34' })]) }) });
    check('reviewer phone numbers must be 7-15 digits', r.status === 400, `status ${r.status}`);
    r = await api('/api/articles', { method: 'POST', token, form: submission({ suggestedReviewers: JSON.stringify([reviewer(1), reviewer(2, { name: 'Reviewer 1' })]) }) });
    check('suggested reviewers must be different people', r.status === 400, `status ${r.status}`);
    r = await api('/api/articles', { method: 'POST', token, form: submission({ suggestedReviewers: JSON.stringify([reviewer(1), reviewer(2, { email })]) }) });
    check('an author cannot be a suggested reviewer', r.status === 400, `status ${r.status}`);
    r = await api('/api/articles', { method: 'POST', token, form: submission({}, { bytes: Buffer.from('<html><script>alert(1)</script></html>'), name: 'fake.pdf' }) });
    check('a renamed non-PDF file is rejected', r.status === 400, `status ${r.status}`);

    r = await api('/api/articles', { method: 'POST', token, form: submission() });
    const submitted = r;
    const articleId = r.data && r.data._id;
    check('submit article', r.status === 201 && /^JAIEID-\d{4}-\d{4}/.test(r.data.manuscriptId || ''), r.data.manuscriptId || JSON.stringify(r.data));
    check('typed cover letter is saved', r.status === 201 && /Please consider this CI paper/.test(r.data.coverLetterText || ''));
    r = await api('/api/users/profile', { token });
    check('volunteering to review does not change the account role', r.status === 200 && r.data.role === 'author', r.data.role);
    r = await api('/api/institutions?q=ci%20smoke&limit=20');
    const names = Array.isArray(r.data) ? r.data.map(i => i.name) : [];
    check('submitted institutions are saved for the search list', names.includes('CI Smoke University') && names.includes('CI Smoke College'), names.join(', '));

    // The manuscript is stored on the server's disk and served back from /uploads
    const fileUrl = submitted.data && submitted.data.manuscriptUrl;
    check('manuscript saved to server storage', typeof fileUrl === 'string' && fileUrl.startsWith(`${BASE}/uploads/manuscripts/`), fileUrl);
    if (fileUrl) {
      const fileRes = await fetch(fileUrl);
      const body = Buffer.from(await fileRes.arrayBuffer());
      check('stored manuscript can be downloaded', fileRes.status === 200 && body.equals(pdfBytes), `status ${fileRes.status}`);
    }
    const legacy = await fetch(`${BASE}/uploads/dummy.pdf`);
    check('older files in the repository uploads folder still served', legacy.status === 200, `status ${legacy.status}`);
    const traversal = await fetch(`${BASE}/uploads/..%2fserver.js`);
    check('uploads folder does not expose other files', traversal.status === 404 || traversal.status === 403, `status ${traversal.status}`);
    r = await api(`/api/articles/${articleId}`);
    check('unpublished article hidden from the public', r.status === 404, `status ${r.status}`);
    r = await api('/api/articles');
    check('public list excludes unpublished articles', !r.data.some(a => a._id === articleId));
    r = await api(`/api/articles/${articleId}`, { token });
    check('author can see their own submission', r.status === 200 && r.data.authors[0].email === email);
    r = await api('/api/articles/my-articles', { token });
    check('my-articles lists it', r.status === 200 && r.data.length === 1);
    r = await api(`/api/articles/${articleId}/revise`, { method: 'PUT', token, form: new FormData() });
    check('revision refused when none requested', r.status === 400);
    const proofForm = new FormData();
    proofForm.append('items', JSON.stringify([{ instruction: 'CI' }]));
    r = await api(`/api/articles/${articleId}/proof`, { method: 'POST', token, form: proofForm });
    check('authors cannot send a proof', r.status === 401, `status ${r.status}`);
    r = await api(`/api/articles/${articleId}/proof`, { method: 'PUT', token, form: new FormData() });
    check('proof return refused when no proof was sent', r.status === 400, `status ${r.status}`);

    // PDF proof on the submit page: signed-in users only
    const previewPdf = await PDFDocument.create();
    previewPdf.addPage().drawText('CI manuscript');
    const previewBytes = await previewPdf.save();
    const previewForm = () => {
      const f = new FormData();
      f.append('manuscript', new Blob([previewBytes], { type: 'application/pdf' }), 'manuscript.pdf');
      f.append('coverLetterText', 'Typed cover letter');
      return f;
    };
    r = await api('/api/merge-preview', { method: 'POST', form: previewForm() });
    check('merge preview requires login', r.status === 401, `status ${r.status}`);
    const preview = await fetch(`${BASE}/api/merge-preview`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: previewForm() });
    const previewBody = Buffer.from(await preview.arrayBuffer());
    check('merge preview builds a PDF with the typed cover letter', preview.status === 200 && previewBody.subarray(0, 5).toString() === '%PDF-', `status ${preview.status}`);

    // Password reset never reveals whether an account exists, and needs a valid link
    r = await api('/api/users/forgotpassword', { method: 'POST', json: { email: `nobody-${Date.now()}@example.com` } });
    check('forgot password does not reveal unknown emails', r.status === 200, `status ${r.status}`);
    r = await api(`/api/users/resetpassword/${'0'.repeat(40)}`, { method: 'PUT', json: { password: 'NewPass#2026a' } });
    check('invalid reset link is rejected', r.status === 400, `status ${r.status}`);

    // Google sign-in code exchange rejects bad codes
    r = await api('/api/users/auth/exchange', { method: 'POST', json: { code: 'not-a-real-code' } });
    check('invalid sign-in code rejected', r.status === 400);
  } catch (err) {
    check('unexpected error', false, err.message);
  } finally {
    if (server) server.kill();
    const failed = results.filter(ok => !ok).length;
    console.log(`\n${results.length - failed}/${results.length} smoke checks passed`);
    process.exit(failed ? 1 : 0);
  }
})();
