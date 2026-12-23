import assert from "node:assert/strict";

// Retain failures independently of stream cleanup so a campaign can finish all
// integrity checks without treating a broken stream as a successful one.
export async function openQualificationStream(
  url,
  headers,
  onEvent,
  onFailure,
  deadlineMs = 5000,
) {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), deadlineMs);
  let response;
  try {
    response = await fetch(url, { headers, signal: controller.signal });
    assert.equal(response.status, 200);
    assert.ok(response.body, "Missing stream body");
  } catch (error) {
    controller.abort();
    onFailure("connect", String(error.cause?.code ?? error.code ?? error.name));
    throw error;
  } finally {
    clearTimeout(deadline);
  }
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  const done = (async () => {
    let text = "";
    try {
      for (;;) {
        const item = await reader.read();
        if (item.done) {
          if (!controller.signal.aborted) onFailure("read", "stream_closed");
          break;
        }
        text += decoder.decode(item.value, { stream: true });
        assert.ok(text.length < 65536, "Stream buffer limit");
        let at;
        while ((at = text.indexOf("\n\n")) >= 0) {
          onEvent(text.slice(0, at));
          text = text.slice(at + 2);
        }
      }
    } catch (error) {
      if (!controller.signal.aborted)
        onFailure(
          "read",
          String(error.cause?.code ?? error.code ?? error.name),
        );
    } finally {
      reader.releaseLock();
    }
  })();
  return { controller, done };
}
