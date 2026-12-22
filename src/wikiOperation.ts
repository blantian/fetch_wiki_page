import {z} from "zod";
import {inSite} from "./wikiUrl.js";

export const fileName = z.string().min(1).max(200).refine(name =>
  !/[\\/:\x00-\x1f]/.test(name) && !/^\.+$/.test(name));
export const fileData = z.string().min(4).max(819200).refine(data =>
  Buffer.from(data,"base64").toString("base64") === data);
const operation = z.discriminatedUnion("method",[
  z.object({method:z.literal("GET")}).strict(),
  z.object({method:z.literal("POST"),body:z.record(z.unknown()).optional(),
    file:z.object({name:fileName,content:fileData}).strict().optional()}).strict(),
  z.object({method:z.literal("PUT"),body:z.record(z.unknown())}).strict()
]);
export type WikiOperation = z.infer<typeof operation>;

export function validateOperation(base:string, url:string, input:unknown) {
  const op=operation.parse(input);
  const target=new URL(url);
  if (!inSite(target,base) || !target.href.startsWith(base+"/rest/") || target.hash) throw Error();
  const path=target.href.slice(base.length).split("?")[0];
  if(op.method==="GET"){
    if(!/^\/rest\/(?:api\/(?:user\/current|space(?:\/[\w~.%@+-]+)?|content(?:\/\d+(?:\/(?:version|history|child\/attachment|restriction\/byOperation))?)?)|experimental\/content\/\d+\/version)$/.test(path)) throw Error();
    if([...target.searchParams.keys()].some(k=>!["expand","start","limit","spaceKey","title","type","filename"].includes(k))) throw Error();
  } else if(target.search) throw Error();
  else if(op.method==="POST" && op.file){
    if(op.body || !/^\/rest\/api\/content\/\d+\/child\/attachment$/.test(path)) throw Error();
  } else {
    if(op.body?.type!=="page" || !op.body.body) throw Error();
    if(op.method==="POST" ? path!=="/rest/api/content" : !/^\/rest\/api\/content\/\d+$/.test(path)) throw Error();
  }
  return op;
}
