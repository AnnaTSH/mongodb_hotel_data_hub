import { ZodError } from 'zod';

/** An error with an HTTP status and a stable machine-readable code (SPEC 7 error shape). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const badRequest = (message: string): ApiError =>
  new ApiError(400, 'validation_error', message);
export const notFound = (message: string): ApiError => new ApiError(404, 'not_found', message);

/** Turn a ZodError into one readable 400 message: `field: problem; field: problem`. */
export function fromZod(err: ZodError): ApiError {
  const msg = err.issues
    .map((i) => `${i.path.length ? i.path.join('.') : 'query'}: ${i.message}`)
    .join('; ');
  return badRequest(msg);
}
