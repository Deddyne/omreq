// An explicit lab wrapper. Importing the package never registers a subscriber.
import { channel } from 'node:diagnostics_channel';
import { isOmreqError } from '../../packages/omreq/dist/index.mjs';

export const requestChannel = channel('omreq:request');

export async function observedRequest(client, url, options = {}) {
  if (
    !requestChannel.hasSubscribers ||
    (options.diagnostics !== undefined && options.diagnostics !== true)
  )
    return client.request(url, options);
  let response;
  try {
    response = await client.request(url, { ...options, diagnostics: true });
  } catch (error) {
    // Publish only a native snapshot and a fixed outcome. Never forward the
    // error, its cause, a callback argument, a URL or a request identifier.
    if (isOmreqError(error) && error.diagnostics)
      requestChannel.publish(Object.freeze({ outcome: 'error', diagnostics: error.diagnostics }));
    throw error;
  }
  requestChannel.publish(Object.freeze({ outcome: 'response', diagnostics: response.diagnostics }));
  return response;
}
