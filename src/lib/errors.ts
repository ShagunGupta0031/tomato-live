import { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';

// Throw this anywhere to send a clean error to the client.
export class AppError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

// Runs when no route matched.
export const notFound: RequestHandler = (req, _res, next) => {
  next(new AppError(404, 'NOT_FOUND', `No route for ${req.method} ${req.path}`));
};

// Every error leaves the app in the same shape: { error: { code, message } }
export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  const send = (status: number, code: string, message: string) => {
    res.status(status).json({ error: { code, message } });
  };
  if (err instanceof AppError) return send(err.status, err.code, err.message);
  if (err instanceof ZodError) {
    const message = err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    return send(400, 'VALIDATION_ERROR', message);
  }
  if (err?.type === 'entity.parse.failed') return send(400, 'INVALID_JSON', 'Body is not valid JSON');
  if (err?.code === '22P02') return send(400, 'VALIDATION_ERROR', 'Invalid id');
  console.error(err);
  send(500, 'INTERNAL_ERROR', 'Something went wrong');
};
