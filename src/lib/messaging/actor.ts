import { MessagingError, type MessagingActorIdentity } from "./types";
import { validateUserId } from "./validation";

declare const actorBrand: unique symbol;
export type TrustedMessagingActor = Readonly<{ [actorBrand]: true }>;
const identities = new WeakMap<TrustedMessagingActor, MessagingActorIdentity>();

// Only the server boundary resolves the actor. An opaque handle cannot be
// serialized as authority, fabricated from a user ID, or reused after revocation
// without the repository's fresh database session check.
export function createMessagingActorResolver(getSession: (headers: Headers) => Promise<{ user: { id: string }; session: { id: string } } | null>) {
  return async (headers: Headers): Promise<TrustedMessagingActor> => {
    let session: Awaited<ReturnType<typeof getSession>>;
    try { session = await getSession(headers); }
    catch { throw new MessagingError("UNAVAILABLE"); }
    if (!session?.user.id || !session.session.id) throw new MessagingError("AUTHENTICATION_REQUIRED");
    const identity = Object.freeze({ userId: validateUserId(session.user.id), sessionId: validateUserId(session.session.id) });
    const actor = Object.freeze({}) as TrustedMessagingActor;
    identities.set(actor, identity);
    return actor;
  };
}

export function getMessagingActorIdentity(actor: TrustedMessagingActor): MessagingActorIdentity {
  const identity = actor && typeof actor === "object" ? identities.get(actor) : undefined;
  if (!identity) throw new MessagingError("AUTHENTICATION_REQUIRED");
  return identity;
}
