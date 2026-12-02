function sendError(res, status, code, message) {
  if (res.headersSent) return;
  res.status(status).json({ error: { code, message } });
}

module.exports = { sendError };