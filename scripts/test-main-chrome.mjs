// Exercise real stdio + Native Messaging framing with a synthetic Chrome peer.
import {spawn} from "node:child_process";
import {mkdtempSync,existsSync} from "node:fs";
import {setTimeout as delay} from "node:timers/promises";
import assert from "node:assert/strict";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
const HOME=mkdtempSync("/private/tmp/confluence-");
const env={HOME,PATH:process.env.PATH,CONFLUENCE_BROWSER:"main"};
const host=spawn(process.execPath,["dist/chromeHost.js"],{env,stdio:["pipe","pipe","inherit"]});
const client=new Client({name:"local-test",version:"1"});
const baseUrl="http://example.test/wiki";
let buffer=Buffer.alloc(0),loggedIn=false,logins=0;
host.stdout.on("data",chunk=>{
  buffer=Buffer.concat([buffer,chunk]);
  while(buffer.length>=4 && buffer.length>=4+buffer.readUInt32LE()){
    const end=4+buffer.readUInt32LE();
    const {id,op,url,base}=JSON.parse(buffer.subarray(4,end));
    buffer=buffer.subarray(end);
    assert.equal(base,baseUrl);
    let reply={id,state:loggedIn?"authenticated":"anonymous"};
    if(op==="login"){logins++;reply.state="pending";}
    if(op==="read"){
      assert.ok(url.startsWith(base+"/rest/api/content/42?"));
      const body={title:"Test",id:"42",body:{view:{value:"<p>test</p>"}}};
      reply={id,state:"ok",type:"application/json",data:Buffer.from(JSON.stringify(body)).toString("base64")};
    }
    const payload=Buffer.from(JSON.stringify(reply));
    const header=Buffer.alloc(4);
    header.writeUInt32LE(payload.length);
    host.stdin.write(header.subarray(0,2));
    host.stdin.write(Buffer.concat([header.subarray(2),payload]));
  }
});
try{
  for(let i=0;i<100 && !existsSync(HOME+"/.confluence-wiki-mcp/chrome.sock");i++)await delay(20);
  assert.ok(existsSync(HOME+"/.confluence-wiki-mcp/chrome.sock"));
  await client.connect(new StdioClientTransport({command:process.execPath,args:["dist/index.js"],env}));
  async function call(name,args={}) {
    const result=await client.callTool({name,arguments:{baseUrl,...args}});
    assert.ok(!result.isError,result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  assert.equal((await call("wiki_auth_login")).status,"pending");
  loggedIn=true;
  assert.equal((await call("wiki_auth_login")).authenticated,true);
  assert.equal((await call("fetch_wiki_page",{pageId:"42"})).title,"Test");
  assert.equal(logins,1);
  console.log("PASS simulated sign-in, reuse, page fetch, native framing");
} finally {host.stdin.end();await client.close();}
