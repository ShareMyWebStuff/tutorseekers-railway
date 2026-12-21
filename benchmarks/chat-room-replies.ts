import {qualifyRoomReplies} from "../tests/chat-replies-performance";
qualifyRoomReplies().then(result=>console.log(JSON.stringify(result,null,2))).catch(()=>{console.error("Reply qualification failed; inspect the isolated native integration test. No credentials or message content were logged.");process.exitCode=1;});
