/** An answer other than 200 that ends a request, also when it is given in another thread. */
export class Refused extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) {
    super(String(body.error));
    this.name = 'Refused';
  }
}
