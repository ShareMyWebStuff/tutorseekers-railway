import { test } from "node:test";
import { qualifyRoomSearch } from "../chat-search-performance";
test("actual production search and context SQL remain indexed and bounded over a representative busy room",{timeout:180000},async t=>{t.diagnostic(JSON.stringify(await qualifyRoomSearch()));});
