import { qualifyRoomSearch } from "../tests/chat-search-performance";
if(process.argv.slice(2).some(arg=>arg!=="--large"))throw new Error("Use only --large for the optional 100000-message fixture.");
let phase="setup";
void qualifyRoomSearch(process.argv.includes("--large")?100000:10000,value=>{phase=value;}).then(result=>console.log(JSON.stringify(result))).catch((error:unknown)=>{console.error(JSON.stringify({event:"chat_search_qualification_failed",phase,category:error instanceof Error?error.name:"unknown",code:error&&typeof error==="object"&&"code"in error?error.code:null}));process.exitCode=1;});
