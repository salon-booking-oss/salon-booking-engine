'use strict';

class BookingError extends Error {
  constructor(code, details) {
    super(typeof details === 'string' ? code + ': ' + details : code);
    this.name = 'BookingError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const fail = (code, details) => { throw new BookingError(code, details); };

module.exports = { BookingError, fail };
