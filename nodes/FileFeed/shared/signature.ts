import { createHmac, timingSafeEqual } from 'crypto';

/**
 * FileFeed signs the exact bytes of the request body: hex HMAC SHA-256,
 * keyed with the secret of the webhook, in the header X-FileFeed-Signature.
 */
export function isValidSignature(rawBody: Buffer, given: unknown, secret: unknown): boolean {
	if (typeof secret !== 'string' || secret === '') return false;
	if (typeof given !== 'string' || given === '') return false;
	const expected = Buffer.from(createHmac('sha256', secret).update(rawBody).digest('hex'));
	const received = Buffer.from(given.trim().toLowerCase());
	return received.length === expected.length && timingSafeEqual(received, expected);
}
