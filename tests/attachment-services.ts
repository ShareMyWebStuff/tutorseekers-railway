import assert from "node:assert/strict";
import {storageSettings,scannerSettings} from "../src/lib/chat-rooms/attachments/config";
import {s3Storage} from "../src/lib/chat-rooms/attachments/storage";
import {clamScanner} from "../src/lib/chat-rooms/attachments/scanner";

export function isolatedServices(){
  const storage=storageSettings(),scanner=scannerSettings();
  assert.equal(process.env.CHAT_ATTACHMENT_INTEGRATION,"isolated");
  assert.match(storage.options.endpoint,/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  assert.equal(storage.options.forcePathStyle,true);
  assert.equal(scanner.host,"127.0.0.1");
  return {store:s3Storage(storage),scanner:clamScanner(scanner),storage};
}

// Standard harmless scanner test fixture shared by the adapter and browser tests.
export function eicarSample() {
  return Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$"+"EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*");
}
