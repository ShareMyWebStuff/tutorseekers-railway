import { ChatRoomError } from "./types";

/** Only raised after cursor integrity/scope validation and current queue authority.
 * Missing, newly invisible and changed anchors deliberately share one outcome. */
export class StaleModerationCursorError extends ChatRoomError {
  constructor() { super("INVALID_INPUT"); }
}
