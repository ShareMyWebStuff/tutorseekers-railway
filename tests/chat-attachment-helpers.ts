import {Readable} from "node:stream";
import type {ObjectStore} from "../src/lib/chat-rooms/attachments/storage";
import type {Scanner} from "../src/lib/chat-rooms/attachments/scanner";
export const clean:Scanner={async ready(){},async scan(){}};
export function memoryStore(){
  const objects=new Map<string,Buffer>();
  const store:ObjectStore={
    async ready(){},
    async size(id,part){return objects.get(id+part)?.length??null;},
    async put(id,part,source){
      if(objects.has(id+part))throw Error("Already written");
      const chunks:Buffer[]=[];
      if(Buffer.isBuffer(source))chunks.push(source);
      else for await(const chunk of source)chunks.push(chunk);
      objects.set(id+part,Buffer.concat(chunks));
    },
    async get(id,part){
      const bytes=objects.get(id+part);
      if(!bytes)throw Error("Missing file");
      return Readable.from([bytes]);
    },
    async remove(id,part){objects.delete(id+part);},
  };
  return {objects,store};
}
