/**
 * Who is standing in a space. In memory, several devices at once.
 * A device that stops sending drops out after a few seconds.
 */

const TTL_MS = 12000;
const rooms = new Map();

function roomOf(space) {
  let room = rooms.get(space);
  if (!room) {
    room = new Map();
    rooms.set(space, room);
  }
  return room;
}

export function joinSpace({ space, id, x, z, yaw, pitch, name }, now = Date.now()) {
  const where = String(space || '').trim();
  const who = String(id || '').trim();
  if (!where || !who) return [];
  const room = roomOf(where);
  room.set(who, {
    id: who,
    x: Number(x) || 0,
    z: Number(z) || 0,
    yaw: Number(yaw) || 0,
    pitch: Number(pitch) || 0,
    name: String(name || '').slice(0, 48),
    ts: now,
  });
  const others = [];
  for (const [pid, person] of room) {
    if (now - person.ts > TTL_MS) {
      room.delete(pid);
      continue;
    }
    if (pid === who) continue;
    others.push({
      id: person.id,
      x: person.x,
      z: person.z,
      yaw: person.yaw,
      pitch: person.pitch,
      name: person.name,
    });
  }
  return others;
}

export function resetPresence() {
  rooms.clear();
}
