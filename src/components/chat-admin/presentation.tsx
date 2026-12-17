import type { ReactNode } from "react";
import { RoomBackLink } from "../chat-rooms/presentation";

export {
  RoomPage as AdminPage,
  RoomDate as AdminDate,
  RoomNotice as AdminNotice,
  StatusBadge, Availability, statusLabels, visibilityLabels, audienceLabels,
  postingLabels, availabilityLabels, controlClass, panelClass, linkClass,
} from "../chat-rooms/presentation";

export function AdminBackLink({ href = "/admin/chat-rooms", children = "Back to chat rooms" }: { href?: string; children?: ReactNode }) {
  return <RoomBackLink href={href}>{children}</RoomBackLink>;
}
