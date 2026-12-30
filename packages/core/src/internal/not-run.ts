/**
 * What proves that a failed request did no work, so nothing is billed for it and
 * its budget hold closes at zero (2.6.2). One rule for a model call, an embedding
 * call and a batch; any other failure may have been billed and keeps its hold.
 * Edge-safe.
 */

/**
 * Statuses that say the request was not run: refused as it stands, or turned away
 * by a provider that is out of capacity (503, 529). A 500, 502 or 504 can come
 * after the model already ran.
 */
export const NOT_RUN: ReadonlySet<number> = new Set([400, 401, 403, 404, 413, 422, 429, 503, 529]);

/** Error codes of a connection that was never made (Node and undici): DNS, connect, certificate. */
const NOT_CONNECTED =
  /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL|UND_ERR_CONNECT_TIMEOUT|CERT_\w+|ERR_TLS_CERT_\w+|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_(?:GET|VERIFY)_\w+)$/;

/**
 * True when what `fetch` rejected with says the request never reached the provider.
 * `fetch` rejects with a bare `fetch failed` whose `cause` is the socket's error; a
 * host with several addresses collects one error for each. An error that names
 * neither the system call nor a known code may have come after the request was sent.
 */
export function neverConnected(error: unknown, nested = false): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, syscall, errors, cause } = error as Record<string, unknown>;
  if (typeof syscall === 'string') return syscall === 'connect' || syscall === 'getaddrinfo';
  if (typeof code === 'string' && NOT_CONNECTED.test(code)) return true;
  if (Array.isArray(errors) && errors.length > 0)
    return errors.every((each) => neverConnected(each, true));
  return !nested && neverConnected(cause, true);
}
