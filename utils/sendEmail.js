const nodemailer = require('nodemailer');

const sendEmail = async (options) => {
  // Check if SMTP credentials are provided
  if (!process.env.SMTP_EMAIL || !process.env.SMTP_PASSWORD) {
    console.log('========================================');
    console.log('           MOCK EMAIL SEND              ');
    console.log('========================================');
    console.log(`To: ${options.email || '(none)'}${options.cc ? ` | Cc: ${options.cc}` : ''}${options.bcc ? ` | Bcc: ${options.bcc}` : ''}`);
    console.log(`Subject: ${options.subject}`);
    // Messages can contain one-time links (password resets): only print them in development
    if (process.env.NODE_ENV === 'development') console.log(`Message: \n${options.message}`);
    console.log('========================================');
    console.log('NOTE: Real email was not sent because SMTP credentials are missing.');
    console.log('      This is expected behavior in development.');
    return; // Simulate success
  }

  const port = Number(process.env.SMTP_PORT) || 587;
  // TLS certificates are always verified (no rejectUnauthorized: false). Port 465 uses
  // TLS from the start; other ports must upgrade with STARTTLS before sending.
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    auth: {
      user: process.env.SMTP_EMAIL,
      pass: process.env.SMTP_PASSWORD,
    },
  });

  const message = {
    from: `${process.env.FROM_NAME || 'JAIEID Editorial Office'} <${process.env.FROM_EMAIL || process.env.SMTP_EMAIL}>`,
    to: options.email,
    cc: options.cc,
    bcc: options.bcc,
    subject: options.subject,
    text: options.message,
    html: options.html
  };

  const info = await transporter.sendMail(message);

  console.log('Message sent: %s', info.messageId);
};

module.exports = sendEmail;
