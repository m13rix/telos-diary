import { crc32, deflateSync } from "node:zlib";

const SIDE = 192;
const ROW_BYTES = SIDE * 3;
export const RGB_BYTES = SIDE * ROW_BYTES;

export function readProfile(db, participant) {
  const photo = db.prepare("SELECT 1 FROM participant_photos WHERE participant_id = ?").get(participant.id);
  return { displayName: participant.name, hasPhoto: !!photo };
}

export function rename(db, participant, displayName) {
  db.prepare("UPDATE participants SET name = ? WHERE id = ?").run(displayName, participant.id);
  return readProfile(db, { ...participant, name: displayName });
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
export function parseName(bytes) {
  try {
    const value = JSON.parse(utf8.decode(bytes));
    if (typeof value?.displayName !== "string") return null;
    const name = value.displayName.trim();
    return name && name.isWellFormed() && [...name].length <= 48 ? name : null;
  } catch {
    return null;
  }
}

export function photoSize(db, participant) {
  return db.prepare("SELECT length(png) AS size FROM participant_photos WHERE participant_id = ?").get(participant.id)?.size;
}

export function readPhoto(db, participant) {
  const row = db.prepare("SELECT png FROM participant_photos WHERE participant_id = ?").get(participant.id);
  return row ? Buffer.from(row.png.buffer, row.png.byteOffset, row.png.byteLength) : null;
}

export function writePhoto(db, participant, rgb) {
  db.prepare("INSERT INTO participant_photos(participant_id, png) VALUES (?, ?) " +
    "ON CONFLICT(participant_id) DO UPDATE SET png = excluded.png").run(participant.id, rgbToPng(rgb));
  return readProfile(db, participant);
}

export function deletePhoto(db, participant) {
  db.prepare("DELETE FROM participant_photos WHERE participant_id = ?").run(participant.id);
  return readProfile(db, participant);
}

function chunk(type, data) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length, 0);
  bytes.write(type, 4, "ascii");
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, 8 + data.length)), 8 + data.length);
  return bytes;
}

// Only the pixel values come from the client. Encode RGB8, no interlace, no ancillary chunks.
function rgbToPng(rgb) {
  if (rgb.length !== RGB_BYTES) throw new RangeError("invalid RGB length");
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIDE, 0);
  ihdr.writeUInt32BE(SIDE, 4);
  ihdr[8] = 8; // depth
  ihdr[9] = 2; // truecolour (RGB)
  const scanlines = Buffer.alloc(SIDE * (ROW_BYTES + 1));
  for (let row = 0; row < SIDE; row++) {
    // Leave the first byte on each row at zero (no filter).
    rgb.copy(scanlines, row * (ROW_BYTES + 1) + 1, row * ROW_BYTES, (row + 1) * ROW_BYTES);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(scanlines, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
