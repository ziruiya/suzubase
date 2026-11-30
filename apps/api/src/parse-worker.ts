import { parentPort } from 'node:worker_threads';
import { extractOoxml, extractPdf, parseFailed, type ParseOutcome } from './attachment-parse';

/**
 * Parse worker entry (R5-05 rework, GPT P1-02/P1-03): runs exactly one
 * untrusted document parse per worker instance, inside a thread the
 * parent can hard-terminate on timeout and whose heap is capped by
 * resourceLimits. Protocol: one message { kind, data } in, one
 * ParseOutcome message out; the parent owns all lifecycle decisions.
 */
interface ParseRequest {
  kind: 'pdf' | 'ooxml';
  data: Uint8Array;
}

parentPort?.on('message', async (request: ParseRequest) => {
  let outcome: ParseOutcome;
  try {
    const data = Buffer.from(request.data);
    outcome = request.kind === 'pdf' ? await extractPdf(data) : extractOoxml(data);
  } catch {
    outcome = parseFailed('parse_error');
  }
  parentPort?.postMessage(outcome);
});
