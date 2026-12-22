export function sendError(res, status, code, message) {
  res.status(status).json({ code, message, requestId: res.locals.requestId });
}
