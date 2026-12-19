import assert from "node:assert/strict";
import { test } from "node:test";
import { roomReadAccessSql, unblockedRoomIdentitySql } from "../shared/server/room-read-access-sql";

test("precomputed canonical block relations reject unsafe internal SQL configuration", () => {
  assert.doesNotThrow(() => unblockedRoomIdentitySql("NULL::uuid", "$1::uuid", "current_blocks"));
  for (const relation of ["", "blocks; DROP TABLE user_block", "other.blocks", 'blocks"', "blocks alias"]) {
    assert.throws(() => unblockedRoomIdentitySql('message."senderIdentityId"', "$1::uuid", relation));
    assert.throws(() => roomReadAccessSql({ room: "r", member: "m", user: "u", profile: "p", owner: "o", ownerProfile: "op", identity: 'm."identityId"', blockedIdentities: relation }));
  }
});
