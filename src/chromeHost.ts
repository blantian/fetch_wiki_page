import {validateOperation} from "./wikiOperation.js";
import {createServer,createConnection,type Socket} from "node:net";
import {mkdirSync,lstatSync,unlinkSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {bridgeDir,bridgeSocket,allowedRead,type Request} from "./mainChrome.js";
import {SiteRegistry} from "./sites.js";

process.umask(0o077);
mkdirSync(bridgeDir,{recursive:true,mode:0o700});
const dir=lstatSync(bridgeDir);
if(!dir.isDirectory() || dir.uid!==process.getuid?.() || (dir.mode&0o077)) process.exit(1);
const sites=new SiteRegistry();
const waiting=new Map<string,Socket>();
const server=createServer(socket=>{
  const id=randomUUID();
  let line="";
  socket.setTimeout(22000,()=>socket.destroy());
  socket.on("error",()=>socket.destroy());
  socket.on("close",()=>waiting.delete(id));
  socket.setEncoding("utf8");
  socket.on("data",chunk=>{
    line+=chunk;
    if(line.length>950000 || waiting.has(id)) return socket.destroy();
    if(!line.endsWith("\n")) return;
    try {
      const {base,op,url,operation}=JSON.parse(line) as Request;
      if(!base || sites.select(base)!==base || !["status","read","wiki","login","logout"].includes(op)) throw Error();
      if(op==="read" && (!url || !allowedRead(base,url) || sites.select(base,url)!==base)) throw Error();
      if(!sites.owns(base,new URL(base+"/rest/api/user/current"))) throw Error();
      if(op==="wiki" && (!url || sites.select(base,url)!==base)) throw Error();
      const api=op==="wiki" ? validateOperation(base,url!,operation) : undefined;
      waiting.set(id,socket);
      const body=Buffer.from(JSON.stringify({id,base,op,url:op==="read"||api?url:undefined,operation:api}));
      if(body.length>1000000) throw Error();
      const header=Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      process.stdout.write(Buffer.concat([header,body]));
    } catch {socket.end('{"state":"denied"}');}
  });
});

let chunks:Buffer[]=[];
let size=0;
let expected=0;
process.stdin.on("data",(chunk:Buffer)=>{
  while(chunk.length) {
    const count=Math.min(chunk.length,(expected||4)-size);
    chunks.push(chunk.subarray(0,count));
    size+=count;
    chunk=chunk.subarray(count);
    if(size!==(expected||4)) continue;
    const frame=Buffer.concat(chunks);
    chunks=[];size=0;
    if(!expected) {
      expected=frame.readUInt32LE();
      if(!expected || expected>24000000) process.exit(1);
    } else {
      expected=0;
      const {id,state,data,type,status}=JSON.parse(frame.toString());
      waiting.get(id)?.end(JSON.stringify({state,data,type,status}));
      waiting.delete(id);
    }
  }
});
process.stdin.on("end",()=>{server.close();process.exit(0);});
server.once("error",error=>{
  if((error as NodeJS.ErrnoException).code!=="EADDRINUSE") process.exit(1);
  const previous=createConnection(bridgeSocket);
  previous.once("connect",()=>process.exit(1));
  previous.once("error",err=>{
    if((err as NodeJS.ErrnoException).code!=="ECONNREFUSED" || !lstatSync(bridgeSocket).isSocket()) process.exit(1);
    unlinkSync(bridgeSocket);
    server.listen(bridgeSocket);
  });
});
server.listen(bridgeSocket);
