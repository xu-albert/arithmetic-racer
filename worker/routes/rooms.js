import { allocateRoomId } from "../../server/room-id.js";
import { issueAdmissionPass } from "../../server/admission-pass.js";
import { allowRequest, clientIpBucket } from "../rate-limit.js";
import { logError, KINDS } from "../logger.js";

const RATE_LIMIT_WINDOW_S = 60;

export async function handleCreateRoom(request, env) {
  if (!(await allowRequest(env.ROOM_CREATE_IP_LIMIT, clientIpBucket(request), "ROOM_CREATE_IP_LIMIT"))) {
    return Response.json({ error: "rate_limited" }, {
      status: 429,
      headers: { "retry-after": String(RATE_LIMIT_WINDOW_S) },
    });
  }
  const allocated = await allocateRoomId(env, {
    onError: (e, id) => logError(KINDS.ROOM_CLAIM_FAILED, e, { roomId: id }),
  });
  if (allocated == null) return Response.json({ error: "no room name available" }, { status: 503 });
  const { roomId, incarnation } = allocated;
  try {
    const admissionPass = await issueAdmissionPass(env, roomId, "private", { incarnation });
    return Response.json({ roomId, admissionPass });
  } catch (e) {
    logError(KINDS.ROOM_CLAIM_FAILED, e, { roomId, phase: "admission_pass" });
    return Response.json({ error: "admission_unavailable" }, { status: 503 });
  }
}
