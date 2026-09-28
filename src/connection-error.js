/** Transport failures eligible for a new session, never accounting/RPC errors. */
export class ConnectionError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'ConnectionError';
    this.connectionFailure = true;
    this.retryable = false; // The supervisor owns the reconnect budget.
  }
}
