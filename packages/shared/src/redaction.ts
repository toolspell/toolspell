// Adapted from T3 Code (MIT): packages/shared/src/observability.ts (credential redaction).
// Browser-safe: clients redact their spans with it too, so it imports nothing Node-only.
import { WS_TICKET_QUERY_PARAM } from "@toolspell/contracts";
import * as Cause from "effect/Cause";

// Socket tickets, pairing tokens, token exchanges, and DPoP proofs stay valid after the request
// that carried them, in URL queries and fragments, form bodies, or headers.
const URL_CREDENTIALS = new RegExp(
  `(^|[?&#"\\s])(${WS_TICKET_QUERY_PARAM}|token|subject_token|access_token|dpop)=[^&#"\\\\\\s]*`,
  "g",
);
const HEADER_CREDENTIALS = /\b(Bearer|DPoP)\s+[\w.~+/=-]+/gi;

// Attribute keys that name a credential, such as `access_token` or
// `http.request.header.authorization`; their whole string value is one.
const CREDENTIAL_KEY = new RegExp(
  `(^|[._-])(${WS_TICKET_QUERY_PARAM}|token|dpop|authorization|cookie|password|secret|api[_-]?key)$`,
  "i",
);

/** Whether an attribute's key says its value is a credential. */
export const isCredentialKey = (key: string) => CREDENTIAL_KEY.test(key);

/** The text with every credential this server hands out replaced by `<redacted>`. */
export const redactCredentials = (text: string) =>
  text.replace(URL_CREDENTIALS, "$1$2=<redacted>").replace(HEADER_CREDENTIALS, "$1 <redacted>");

/** A cause whose rendering names a credential becomes a defect with the redacted rendering. */
export const redactCauseCredentials = (cause: Cause.Cause<unknown>): Cause.Cause<unknown> => {
  if (cause.reasons.length === 0 || Cause.hasInterruptsOnly(cause)) return cause;
  const pretty = Cause.pretty(cause);
  const redacted = redactCredentials(pretty);
  return redacted === pretty ? cause : Cause.die(new Error(redacted));
};
