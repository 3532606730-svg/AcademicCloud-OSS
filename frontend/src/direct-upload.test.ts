import { afterEach, expect, it, vi } from "vitest";

import type { MultipartPartAuthorization, UploadAuthorization } from "./api.ts";
import { uploadDirectly, uploadPartDirectly } from "./direct-upload.ts";

const AUTHORIZATION: UploadAuthorization = {
  method: "POST",
  url: "https://storage.invalid",
  fields: {
    key: "objects/aa/example",
    policy: "signed-policy",
    "x-oss-forbid-overwrite": "true",
  },
  expiresAt: "2026-08-13T00:00:00.000Z",
};

const PART_AUTHORIZATION: MultipartPartAuthorization = {
  method: "PUT",
  url: "https://storage.invalid/object?uploadId=opaque&partNumber=2",
  headers: {
    "Content-Length": "6",
    "Content-MD5": "K7Il8LqaWJMHV6ho7VfZow==",
  },
  expiresAt: "2026-08-13T00:00:00.000Z",
};

class FakeXhr extends EventTarget {
  readonly upload = new EventTarget();
  status = 0;
  timeout = 0;
  readonly open = vi.fn();
  readonly setRequestHeader = vi.fn();
  readonly send = vi.fn();
  readonly abort = vi.fn(() => this.dispatchEvent(new Event("abort")));
}

afterEach(() => {
  vi.useRealTimers();
});

function progress(loaded: number, total: number): ProgressEvent {
  return new ProgressEvent("progress", { lengthComputable: true, loaded, total });
}

it.each(["POST", "PUT"])("cleans up a synchronous %s send failure and ignores late progress", async method => {
  vi.useFakeTimers();
  const xhr = new FakeXhr();
  xhr.send.mockImplementation(() => { throw new Error("send failed"); });
  const controller = new AbortController();
  const options = {
    xhrFactory: () => xhr as unknown as XMLHttpRequest,
    signal: controller.signal,
    onProgress: vi.fn(),
  };
  const file = new File(["source"], "source.pdf");
  await expect(method === "POST" ? uploadDirectly(AUTHORIZATION, file, options)
    : uploadPartDirectly(PART_AUTHORIZATION, file, options)).rejects.toThrow("send failed");
  xhr.upload.dispatchEvent(progress(1, 6));
  controller.abort();
  expect(options.onProgress).not.toHaveBeenCalled();
  expect(xhr.abort).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
