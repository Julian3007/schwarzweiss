/** An answer with a status and a short code; the code is all the client sees (never provider text or paths). */
export class HttpError extends Error {
  constructor(status, code, headers = {}) { super(code); this.status = status; this.headers = headers; }
}
