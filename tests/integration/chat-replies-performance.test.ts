import {test} from "node:test";
import {qualifyRoomReplies} from "../chat-replies-performance";
test("production quoted-message projection stays bounded over 10000 messages and long reply chains",{timeout:180000},async t=>{t.diagnostic(JSON.stringify(await qualifyRoomReplies()));});
