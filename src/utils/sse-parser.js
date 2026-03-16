/**
 * SSE Parser Utility
 * Parses SSE frames from a stream of text chunks.
 */

/**
 * Parse SSE data from a text chunk buffer.
 * Handles partial frames across chunk boundaries.
 * @param {string} buffer - Accumulated text buffer
 * @returns {{ events: Array<{type: string, data: string}>, remaining: string }}
 */
function parseSSEBuffer(buffer) {
  const events = [];
  const lines = buffer.split('\n');
  let remaining = '';
  let currentEvent = { type: 'message', data: '' };
  let hasData = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // If this is the last line and doesn't end with \n, it's incomplete
    if (i === lines.length - 1 && !buffer.endsWith('\n')) {
      remaining = line;
      break;
    }

    // Empty line = end of event
    if (line.trim() === '') {
      if (hasData) {
        events.push({ ...currentEvent });
        currentEvent = { type: 'message', data: '' };
        hasData = false;
      }
      continue;
    }

    // SSE comment (keep-alive heartbeat)
    if (line.startsWith(':')) {
      continue;
    }

    // Parse field
    const colonIndex = line.indexOf(':');
    if (colonIndex > 0) {
      const field = line.substring(0, colonIndex);
      // Value starts after colon + optional space
      const value = line.substring(colonIndex + 1).replace(/^ /, '');

      if (field === 'data') {
        currentEvent.data += (hasData && currentEvent.data ? '\n' : '') + value;
        hasData = true;
      } else if (field === 'event') {
        currentEvent.type = value;
      }
    }
  }

  return { events, remaining };
}

/**
 * Check if SSE data indicates end of stream.
 * @param {string} data - SSE data value
 * @returns {boolean}
 */
function isStreamEnd(data) {
  return data.trim() === '[DONE]';
}

module.exports = { parseSSEBuffer, isStreamEnd };
