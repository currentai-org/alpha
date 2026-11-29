// AWS Signature Version 4 for a single S3 request, on node:crypto alone. The job needs exactly one
// call, PutObject, and an SDK would carry every other S3 operation into an image whose credential
// may only write. `backup.test.mjs` checks this against the AWS CLI's own signer (botocore) on a
// captured request, so a mistake here shows up as a mismatched header rather than as a 403 in prod.
import { createHash, createHmac } from "node:crypto";

export function sha256Hex(data) {
	return createHash("sha256").update(data).digest("hex");
}

function hmac(key, data) {
	return createHmac("sha256", key).update(data).digest();
}

/** RFC 3986 encoding of one path segment, as S3 expects in the canonical URI. */
function encodeSegment(segment) {
	return encodeURIComponent(segment).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
	);
}

/** An object key as a URL path: each segment encoded, the slashes kept. */
export function encodeKey(key) {
	return key.split("/").map(encodeSegment).join("/");
}

/**
 * Signs a request and returns its Authorization header value.
 *
 * `path` is the already-encoded URL path; S3 signs it as sent, without the second encoding pass other
 * services apply. `headers` names every header to sign, `host` included, and its keys must already be
 * lower case. The query string is always empty here.
 */
export function authorization({
	method,
	path,
	headers,
	payloadHash,
	amzDate,
	region,
	service = "s3",
	accessKeyId,
	secretAccessKey,
}) {
	const names = Object.keys(headers).sort();
	const canonicalHeaders = names
		.map((n) => `${n}:${String(headers[n]).trim().replace(/\s+/g, " ")}\n`)
		.join("");
	const signedHeaders = names.join(";");
	const canonicalRequest = [method, path, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");

	const day = amzDate.slice(0, 8);
	const scope = `${day}/${region}/${service}/aws4_request`;
	const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");

	const kDate = hmac(`AWS4${secretAccessKey}`, day);
	const kSigning = hmac(hmac(hmac(kDate, region), service), "aws4_request");
	const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

	return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

/** `20260930T071500Z` for a Date. */
export function amzDateOf(date) {
	return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}
