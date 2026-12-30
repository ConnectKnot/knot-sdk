import { KnotError } from "./index.js";

export type RoomFileType = "image/jpeg" | "image/png" | "image/heic" | "video/mp4" | "video/quicktime" | "application/pdf";

export interface RoomFile {
  id: string;
  name: string;
  mimeType: RoomFileType;
  kind: "photo" | "video" | "pdf";
  sizeBytes: number;
  width: number | null;
  height: number | null;
  /** True for photos. Pass variant "jpeg" to download that copy. */
  hasJpegCopy: boolean;
  addedBy: string;
  summary: string | null;
  canDelete: boolean;
  createdAt: string;
}

/** A browser File works as it is. Elsewhere, pass the name with the bytes. */
export type RoomFileInput = (Blob & { name: string }) | { name: string; data: Blob | ArrayBuffer | Uint8Array; type?: string };

export interface RoomFileOptions {
  /** A kri_ invite token, for guests from another account. */
  invite_token?: string;
  signal?: AbortSignal;
}

export interface DownloadedRoomFile {
  id: string;
  /** The name it was added with. Never use it as a path without checking it. */
  name: string;
  type: string;
  size_bytes: number;
  data: Blob;
}

export interface RoomFileDeleteResult {
  deleted: boolean;
}

const TYPES: Record<string, RoomFileType> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", heic: "image/heic", heif: "image/heic",
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", pdf: "application/pdf",
};

/** Checking a long video can take a while, so the whole finish step gets this long. */
const FINISH_MS = 5 * 60_000;
const TRANSFER_MS = 30 * 60_000;

export interface RoomFileTransport {
  api<T>(path: string, body: object, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
  fetch: typeof fetch;
}

/** File links hold their own permission, so no Knot token is ever sent to them. */
function checkLink(raw: string): string {
  const url = new URL(raw);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) {
    throw new KnotError(0, "invalid_response", "Knot returned a file link that is not secure.");
  }
  return raw;
}

const within = (ms: number, signal?: AbortSignal) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
}

export async function attachRoomFile(knot: RoomFileTransport, roomId: string, file: RoomFileInput, options: RoomFileOptions = {}): Promise<RoomFile> {
  const blob = file instanceof Blob ? file : file.data instanceof Blob ? file.data : new Blob([file.data as ArrayBuffer]);
  const type = (file.type || blob.type || TYPES[file.name.split(".").pop()?.toLowerCase() ?? ""]) ?? "";
  const { signal } = options;
  const guest = options.invite_token ? { invite_token: options.invite_token } : {};
  const started = await knot.api<{ file_id: string; upload: { url: string; headers: Record<string, string> } }>(
    `/api/rooms/${encodeURIComponent(roomId)}/files`,
    { name: file.name, mime_type: type, size_bytes: blob.size, ...guest },
    { signal },
  );
  const filePath = `/api/room-files/${encodeURIComponent(started.file_id)}`;
  try {
    let sent: Response;
    try {
      sent = await knot.fetch(checkLink(started.upload.url), {
        method: "PUT", redirect: "error", credentials: "omit", headers: started.upload.headers, body: blob, signal: within(TRANSFER_MS, signal),
      });
    } catch (err) {
      if (signal?.aborted || err instanceof KnotError) throw err;
      throw new KnotError(0, "ROOM_FILE_UPLOAD_FAILED", "The file could not be uploaded.", undefined, undefined, undefined, "Check your connection, then attach the file again.");
    }
    if (!sent.ok) {
      throw new KnotError(sent.status, "ROOM_FILE_UPLOAD_FAILED", `File storage refused the upload (HTTP ${sent.status}).`, undefined, undefined, undefined, "Attach the file again.");
    }
    const deadline = Date.now() + FINISH_MS;
    for (;;) {
      try {
        return (await knot.api<{ file: RoomFile }>(`${filePath}/complete`, guest, { timeoutMs: FINISH_MS, signal })).file;
      } catch (err) {
        // Finishing twice is safe: Knot checks a file once and answers with the same file.
        const again = err instanceof KnotError && ["ROOM_FILE_CHECKING", "ROOM_FILE_BUSY", "transport_error"].includes(err.code);
        if (!again || signal?.aborted || Date.now() > deadline) throw err;
        await pause((err.retryAfter ?? 3) * 1000, signal);
      }
    }
  } catch (err) {
    // Leaves nothing behind. Knot also removes unfinished uploads itself.
    await knot.api(`${filePath}/delete`, guest).catch(() => {});
    throw err;
  }
}

export async function downloadRoomFile(
  knot: RoomFileTransport,
  fileId: string,
  options: RoomFileOptions & { variant?: "original" | "jpeg" } = {},
): Promise<DownloadedRoomFile> {
  const link = await knot.api<{ file_id: string; name: string; mime_type: string; size_bytes: number; url: string }>(
    `/api/room-files/${encodeURIComponent(fileId)}/link`,
    { variant: options.variant ?? "original", ...(options.invite_token ? { invite_token: options.invite_token } : {}) },
    { signal: options.signal },
  );
  let got: Response;
  let data: Blob;
  try {
    got = await knot.fetch(checkLink(link.url), { redirect: "error", credentials: "omit", signal: within(TRANSFER_MS, options.signal) });
    data = await got.blob();
  } catch (err) {
    if (options.signal?.aborted || err instanceof KnotError) throw err;
    throw new KnotError(0, "ROOM_FILE_DOWNLOAD_FAILED", "The file could not be downloaded.", undefined, undefined, undefined, "Check your connection, then try again.");
  }
  if (!got.ok || data.size !== link.size_bytes) {
    throw new KnotError(got.status, "ROOM_FILE_DOWNLOAD_FAILED", "File storage did not return the whole file.", undefined, undefined, undefined, "Download it again.");
  }
  return { id: link.file_id, name: link.name, type: link.mime_type, size_bytes: link.size_bytes, data };
}

export async function deleteRoomFile(
  knot: RoomFileTransport,
  fileId: string,
  options: RoomFileOptions = {},
): Promise<RoomFileDeleteResult> {
  return knot.api<RoomFileDeleteResult>(
    `/api/room-files/${encodeURIComponent(fileId)}/delete`,
    options.invite_token ? { invite_token: options.invite_token } : {},
    { signal: options.signal },
  );
}
