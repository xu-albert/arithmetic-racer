// LobbyRouter — one DO instance per difficulty (named via idFromName).
// Holds the "currently open public room" pointer. Atomic single-writer.
//
// Lifecycle:
//   - Worker route calls pick(difficulty) → returns existing currentRoomId
//     or mints a new prefixed one ('e-...', 'm-...', 'h-...'). The prefix
//     lets PublicRaceRoom derive difficulty from its own DO name instead
//     of trusting the client's hello — closes the difficulty-hijack vector.
//   - PublicRaceRoom calls release(roomId) whenever it stops being the room
//     to send joiners to (full, started or emptied), and retries a failed
//     call — see releaseLobby() in public-room.js. Idempotent if
//     currentRoomId no longer matches.

import { DurableObject } from "cloudflare:workers";
import { generateRoomId } from "./room-id.js";

const DIFFICULTY_PREFIX = { easy: "e", medium: "m", hard: "h" };

export const DIFFICULTY_BY_PREFIX = { e: "easy", m: "medium", h: "hard" };

/**
 * Parse a public room name like "m-swift-koala-wombat" and return the
 * difficulty string, or null if the prefix is unrecognized.
 */
export function difficultyFromRoomName(name) {
  if (typeof name !== "string" || name.length < 2 || name[1] !== "-") return null;
  return DIFFICULTY_BY_PREFIX[name[0]] ?? null;
}

export class LobbyRouter extends DurableObject {
  async pick(difficulty) {
    const prefix = DIFFICULTY_PREFIX[difficulty];
    if (!prefix) throw new Error(`LobbyRouter.pick: unknown difficulty ${difficulty}`);
    let currentRoomId = await this.ctx.storage.get("currentRoomId");
    let currentIncarnation;
    if (!currentRoomId) {
      currentRoomId = `${prefix}-${generateRoomId()}`;
      currentIncarnation = crypto.randomUUID();
      await this.ctx.storage.put({ currentRoomId, currentIncarnation });
    } else {
      // A room picked before incarnation nonces shipped has no stored nonce;
      // returning null keeps passes minted for it compatible until release().
      currentIncarnation = (await this.ctx.storage.get("currentIncarnation")) ?? null;
    }
    return { roomId: currentRoomId, incarnation: currentIncarnation };
  }

  async release(roomId) {
    const current = await this.ctx.storage.get("currentRoomId");
    if (current === roomId) {
      await this.ctx.storage.delete(["currentRoomId", "currentIncarnation"]);
    }
  }
}
