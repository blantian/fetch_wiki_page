import {readFileSync,writeFileSync,mkdirSync,existsSync} from "node:fs";
import {createHash} from "node:crypto";
import {homedir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
const root=fileURLToPath(new URL("../",import.meta.url));
const {key}=JSON.parse(readFileSync(join(root,"chrome-extension/manifest.json")));
const id=createHash("sha256").update(Buffer.from(key,"base64")).digest("hex").slice(0,32)
  .replace(/./g,c=>String.fromCharCode(97+parseInt(c,16)));
const name="cn.illjj.confluence_mcp";
const dir=join(homedir(),"Library/Application Support/Google/Chrome/NativeMessagingHosts");
const host=join(root,"dist/chromeHost.js");
if(!existsSync(host)) throw Error("Run npm run build first");
mkdirSync(dir,{recursive:true});
const path=join(dir,name);
const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
writeFileSync(path,"#!/bin/sh\nexec "+quote(process.execPath)+" "+quote(host)+"\n",{mode:0o700});
writeFileSync(path+".json",JSON.stringify({name,description:"Confluence MCP",path,type:"stdio",
  allowed_origins:["chrome-extension://"+id+"/"]},null,2),{mode:0o600});
console.log(id,join(root,"chrome-extension"));
