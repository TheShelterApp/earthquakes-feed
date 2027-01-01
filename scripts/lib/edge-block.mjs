// Tells a refusal by the zone in front of the state Worker (a security rule of theshelter.app: state/README.md "Edge
// rules") from the Worker's own 403. Dependency-free: the client (src/state-store.ts) and the health feed evaluator
// (scripts/feed-health.mjs, which runs without `npm ci`) share it.

// Cloudflare's block page (the first lines of its error pages, its title, its headings), its plain `error code: 10xx`
// line, and the structured JSON or Markdown it serves to a client that asks for one.
const EDGE_BLOCK_MARKERS = /no-js ie6 oldie|attention required! \| cloudflare|sorry, you have been blocked|cf-error-details|\berror code:\s*10\d\d\b|cloudflare-1xxx-errors|cloudflare_error"?\s*:\s*true/i;

/** The Worker answers 403 as `{"error": "forbidden", "reason"}` only. */
function isWorkerAnswer(body) {
  try {
    return typeof JSON.parse(body)?.error === 'string';
  } catch {
    return false;
  }
}

/** Whether a response is Cloudflare's block of a request that never reached the Worker: a 403 with a marker of
 *  Cloudflare's page that is not the Worker's JSON. A 1027 page (the daily quota) is not one. */
export function isEdgeBlock(status, body) {
  if (status !== 403 || typeof body !== 'string' || isWorkerAnswer(body)) return false;
  return EDGE_BLOCK_MARKERS.test(body) && !/\berror(?: code)?:?\s*1027\b/i.test(body);
}
