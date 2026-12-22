import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {expect,it,vi} from "vitest";

function worker() {
  const listeners:Record<string,Function>={};
  const event=(name:string)=>({addListener(fn:Function){listeners[name]=fn;}});
  const store:Record<string,number>={};
  const tab={id:3,url:"http://example.test/index.action"};
  const reply=vi.fn();
  const fetch=vi.fn();
  const create=vi.fn();
  const chrome={
    action:{onClicked:event("click"),setBadgeText:vi.fn()},
    storage:{session:{set:(v:object)=>Object.assign(store,v),get:()=>store,remove:(key:string)=>delete store[key]}},
    tabs:{get:async()=>tab,create},
    runtime:{onInstalled:event("install"),onStartup:event("startup"),
      connectNative:()=>({onMessage:event("message"),onDisconnect:event("disconnect"),postMessage:reply})},
    scripting:{executeScript:async({func,args}:any)=>[{result:await func(...args)}]}
  };
  const base="http://example.test";
  runInNewContext(readFileSync("chrome-extension/worker.js","utf8"),{
    chrome,fetch,URL,Blob,FormData,atob,location:{origin:base},AbortSignal,btoa
  });
  listeners.install();
  return {tab,fetch,reply,create,grant:()=>listeners.click(tab),
    call:(op:string,url?:string,operation?:unknown)=>listeners.message({id:1,base,op,url,operation})};
}

it("requires an explicit tab and returns only a boolean identity verdict",async()=>{
  const w=worker();
  await w.call("status");
  expect(w.fetch).not.toHaveBeenCalled();
  await w.grant();
  w.fetch.mockResolvedValueOnce(Response.json({username:"private",type:"known"}));
  await w.call("status");
  expect(w.reply).toHaveBeenLastCalledWith({id:1,state:"authenticated"});
  expect(w.fetch).toHaveBeenCalledWith("http://example.test/rest/api/user/current",
    expect.objectContaining({mode:"same-origin",credentials:"same-origin",redirect:"manual"}));
  w.tab.url="https://another.test";
  await w.call("status");
  expect(w.fetch).toHaveBeenCalledTimes(1);
  expect(w.reply).toHaveBeenLastCalledWith({id:1,state:"grant"});
});

it("detects anonymous access, deduplicates login tabs and disconnects",async()=>{
  const w=worker();
  await w.grant();
  w.fetch.mockResolvedValueOnce(Response.json({type:"anonymous"}));
  await w.call("status");
  expect(w.reply).toHaveBeenLastCalledWith({id:1,state:"anonymous"});
  await w.call("login");
  await w.call("login");
  expect(w.create).toHaveBeenCalledTimes(1);
  expect(w.create).toHaveBeenCalledWith({url:"http://example.test/login.action"});
  await w.call("logout");
  await w.call("status");
  expect(w.reply).toHaveBeenLastCalledWith({id:1,state:"grant"});
});

it("never follows content redirects or exports response headers",async()=>{
  const w=worker();
  await w.grant();
  await w.call("read","http://other.test/");
  expect(w.fetch).not.toHaveBeenCalled();
  w.fetch.mockResolvedValueOnce({type:"opaqueredirect"});
  await w.call("read",w.tab.url);
  expect(w.reply).toHaveBeenLastCalledWith({id:1,state:"redirect"});
  w.fetch.mockResolvedValueOnce(new Response("ok",{headers:{"Set-Cookie":"secret"}}));
  await w.call("read",w.tab.url);
  expect(w.reply).toHaveBeenLastCalledWith({id:1,state:"ok",type:"text/plain",data:"b2s="});
});

it("uses same-origin JSON writes only on content endpoints and never follows redirects",async()=>{
  const w=worker();
  await w.grant();
  const op={method:"POST",body:{type:"page",space:{key:"~me"},title:"Example"}};
  await w.call("wiki","http://example.test/rest/api/content",op);
  expect(w.fetch).toHaveBeenCalledWith("http://example.test/rest/api/content",
    expect.objectContaining({method:"POST",redirect:"manual",credentials:"same-origin",body:JSON.stringify(op.body)}));
  await w.call("wiki","http://example.test/rest/api/user/current",op);
  await w.call("wiki","http://example.test/rest/api/content",{method:"DELETE"});
  await w.call("wiki","https://other.test/rest/api/content",op);
  expect(w.fetch).toHaveBeenCalledTimes(1);
});
