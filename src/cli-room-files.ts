import { constants, existsSync, openAsBlob, statSync } from "node:fs";
import { copyFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { KnotError, KnotRoomsClient } from "./index.js";

/** The last part of a name from the server, with anything that could mean a folder or a device removed. */
export function safeLocalName(name: string): string {
  const last = name.split(/[/\\]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const clean = last.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f<>:"|?*]/g, "").replace(/^[.\s]+|[.\s]+$/g, "");
  return clean.slice(0, 200) || "room-file";
}

/** Saves next to its final place first, so a failed save never leaves half a file. */
export async function saveNewFile(target: string, data: Blob, replace: boolean): Promise<void> {
  const taken = () => new Error(`${target} already exists. Pass --out <path> to choose another name, or --force to replace it.`);
  if (!replace && existsSync(target)) throw taken();
  const holding = await mkdtemp(join(dirname(target), ".knot-download-"));
  try {
    const part = join(holding, "file");
    await writeFile(part, data.stream() as unknown as AsyncIterable<Uint8Array>);
    if (replace) await rename(part, target);
    else {
      await copyFile(part, target, constants.COPYFILE_EXCL).catch((err: NodeJS.ErrnoException) => {
        throw err.code === "EEXIST" ? taken() : err;
      });
    }
  } finally {
    await rm(holding, { recursive: true, force: true });
  }
}

const ATTACH_USAGE = "Usage: knot-ai room attach|upload <roomId> <path...> [--endpoint <url>] [--token <token>] [--invite <kri_...>]";
const FILES_USAGE = "Usage: knot-ai room files <roomId> [--endpoint <url>] [--token <token>] [--invite <kri_...>]";
const DELETE_FILE_USAGE = "Usage: knot-ai room delete-file <fileId> [--endpoint <url>] [--token <token>] [--invite <kri_...>]";
const DOWNLOAD_USAGE = "Usage: knot-ai room download <fileId> [--out <path>] [--jpeg] [--force] [--endpoint <url>] [--token <token>] [--invite <kri_...>]";

/** Runs `room attach`, `room upload`, `room files`, `room delete-file`, or `room download`. Prints JSON, and returns the exit code. */
export async function runRoomFileCommand(
  action: "attach" | "upload" | "files" | "delete-file" | "download",
  positional: string[],
  flags: Record<string, string>,
): Promise<number> {
  // `--jpeg <fileId>` and `--force <fileId>` read the next word as their value, so put it back.
  const words = [...positional];
  for (const flag of ["jpeg", "force"]) {
    if (flags[flag] !== undefined && flags[flag] !== "true") words.push(flags[flag]!);
  }
  const isUpload = action === "attach" || action === "upload";
  const usage = isUpload
    ? ATTACH_USAGE
    : action === "files"
      ? FILES_USAGE
      : action === "delete-file"
        ? DELETE_FILE_USAGE
        : DOWNLOAD_USAGE;
  const [first, ...rest] = words;
  if (!first || (isUpload && rest.length === 0)) {
    console.error(usage);
    return 1;
  }
  const token = flags.token ?? process.env.KNOT_TOKEN ?? process.env.KNOT_API_TOKEN ?? "";
  if (!token) {
    console.error("Missing auth token. Pass --token <token> or set KNOT_TOKEN.");
    return 1;
  }
  const invite = flags.invite ?? process.env.KNOT_ROOM_INVITE;
  const guest = invite ? { invite_token: invite } : {};
  try {
    const rooms = new KnotRoomsClient({ token, endpoint: flags.endpoint ?? flags.url });
    if (isUpload) {
      const resolvedPaths = rest.map((raw) => {
        const resolved = resolve(raw);
        if (!existsSync(resolved) || !statSync(resolved).isFile()) throw new Error(`${raw} is not a file.`);
        return resolved;
      });
      const uploaded = [];
      for (const filePath of resolvedPaths) {
        uploaded.push(await rooms.attach(first, { name: basename(filePath), data: await openAsBlob(filePath) }, guest));
      }
      if (uploaded.length === 1) {
        console.log(JSON.stringify(uploaded[0], null, 2));
      } else {
        console.log(JSON.stringify({ room_id: first, uploaded: uploaded.length, files: uploaded }, null, 2));
      }
      return 0;
    }
    if (action === "files") {
      const result = await rooms.listFiles(first, guest);
      console.log(JSON.stringify({ room_id: first, total: result.total, files: result.files }, null, 2));
      return 0;
    }
    if (action === "delete-file") {
      await rooms.deleteFile(first, guest);
      console.log(JSON.stringify({ file_id: first, deleted: true }, null, 2));
      return 0;
    }
    const out = flags.out && flags.out !== "true" ? resolve(flags.out) : process.cwd();
    const intoFolder = existsSync(out) && statSync(out).isDirectory();
    const file = await rooms.download(first, { ...guest, variant: flags.jpeg ? "jpeg" : "original" });
    const target = intoFolder ? join(out, safeLocalName(file.name)) : out;
    await saveNewFile(target, file.data, Boolean(flags.force));
    console.log(JSON.stringify({ id: file.id, saved_to: target, type: file.type, size_bytes: file.size_bytes }, null, 2));
    return 0;
  } catch (err) {
    console.error(
      JSON.stringify(
        err instanceof KnotError
          ? { error: err.code, message: err.message, ...(err.nextStep ? { next_step: err.nextStep } : {}) }
          : { error: "failed", message: err instanceof Error ? err.message : String(err) },
        null, 2,
      ),
    );
    return 1;
  }
}
