/** A request about a source that cannot be done, with a text for whoever asked. */
export class SourceRequestError extends Error {
  constructor(readonly statusCode: 400 | 404 | 409, message: string) {
    super(message);
    this.name = 'SourceRequestError';
  }
}
