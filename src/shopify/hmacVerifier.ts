import crypto from 'node:crypto';

export class HmacVerifier {
  constructor(private readonly clientSecret: string) {}

  public isValid(rawBody: Buffer | string, hmacHeader: string | undefined): boolean {
    if (!rawBody || rawBody.length === 0 || !hmacHeader) {
      return false;
    }

    const bodyBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
    const expected = crypto
      .createHmac('sha256', this.clientSecret)
      .update(bodyBuffer)
      .digest('base64');

    const expectedBuf = Buffer.from(expected, 'utf8');
    const actualBuf = Buffer.from(hmacHeader, 'utf8');

    if (expectedBuf.length !== actualBuf.length) {
      return false;
    }

    return crypto.timingSafeEqual(expectedBuf, actualBuf);
  }

  public sign(rawBody: Buffer | string): string {
    const bodyBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
    return crypto
      .createHmac('sha256', this.clientSecret)
      .update(bodyBuffer)
      .digest('base64');
  }
}
