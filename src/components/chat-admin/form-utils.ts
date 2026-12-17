import type { AdminRoomConfiguration } from "@/lib/chat-rooms/admin-types";
import { chatRoomLimits } from "@/lib/chat-rooms/validation";
import { roomFormValues as sharedRoomFormValues } from "../chat-rooms/form-utils";

export {
  readRoomMutation as readAdminMutation, significantRoomChanges, utcExpiryFromForm,
  type RoomMutationError as AdminMutationError, type RoomFormField, type RoomFormValues,
} from "../chat-rooms/form-utils";

export function roomFormValues(room?: AdminRoomConfiguration) {
  return sharedRoomFormValues(room, { defaultCapacity: chatRoomLimits.platformDefaultCapacity, expiryPrecision: "minutes" });
}
