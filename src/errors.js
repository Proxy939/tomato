export class AppError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function notFound(resource = 'Resource') {
  return new AppError(404, 'NOT_FOUND', `${resource} not found`);
}

export function asyncHandler(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

export function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);
  const status = error.status || (error.name === 'ZodError' ? 400 : 500);
  const body = {
    error: {
      code: error.code || (error.name === 'ZodError' ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR'),
      message: error.name === 'ZodError' ? 'Request validation failed' : (error.message || 'Internal server error')
    }
  };
  if (error.name === 'ZodError') body.error.details = error.issues;
  else if (error.details !== undefined) body.error.details = error.details;
  if (status >= 500) console.error(error);
  res.status(status).json(body);
}
