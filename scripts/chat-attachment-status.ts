import {attachmentStatus,exitCode} from "../src/lib/chat-rooms/attachments/monitor";

void attachmentStatus().then(report=>{
  process.exitCode=exitCode(report.status);
  process.stdout.write(JSON.stringify(report)+"\n");
});
