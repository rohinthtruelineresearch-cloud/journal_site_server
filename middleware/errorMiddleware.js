// Last error handler. Uncaught route errors arrive here; production responses never
// include stack traces or internal error messages for server errors.
const errorHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);

  let statusCode = err.statusCode || err.status || (res.statusCode >= 400 ? res.statusCode : 500);
  let message = typeof err === 'string' ? err : err.message;

  // Upload problems (multer) are the client's fault
  if (err && err.name === 'MulterError') {
    statusCode = 400;
    message = err.code === 'LIMIT_FILE_SIZE' ? 'The file is too large'
      : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE' ? 'Unexpected or too many files'
        : 'Could not read the upload';
  } else if (err && err.type === 'entity.too.large') {
    statusCode = 413;
    message = 'Request is too large';
  } else if (err && (err.type === 'entity.parse.failed' || err.name === 'CastError')) {
    statusCode = 400;
    message = 'Malformed request';
  }

  if (statusCode < 400 || statusCode > 599) statusCode = 500;
  const isProduction = process.env.NODE_ENV === 'production';
  if (statusCode >= 500) {
    console.error(err);
    if (isProduction) message = 'Server error';
  }

  res.status(statusCode).json({
    success: false,
    message: message || 'Server error',
    ...(isProduction ? {} : { stack: err && err.stack }),
  });
};

module.exports = { errorHandler };
