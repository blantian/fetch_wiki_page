// No host permissions, cookie access or externally connectable messages.
const host = "cn.illjj.confluence_mcp";
let port;
const pending = new Map();
function connect() {
  if (port) return;
  const channel = chrome.runtime.connectNative(host);
  port = channel;
  channel.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    port = undefined;
    chrome.action.setBadgeText({text:"OFF"});
  });
  channel.onMessage.addListener(async request => {
    let result;
    try { result = await handle(request); }
    catch { result = {state:"unavailable"}; }
    if (channel === port) channel.postMessage({id:request.id,...result});
  });
}

chrome.action.onClicked.addListener(async tab => {
  if (tab.incognito || !/^https?:\/\//.test(tab.url || "")) return;
  const origin = new URL(tab.url).origin;
  await chrome.storage.session.set({[origin]:tab.id});
  connect();
  await chrome.action.setBadgeText({tabId:tab.id,text:"ON"});
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);

// Serialized by Chrome into the isolated world of the explicitly granted tab.
async function inTab(base, url, op, operation) {
  if (location.origin !== new URL(base).origin) return {state:"grant"};
  const options = {
    credentials:"same-origin", mode:"same-origin", redirect:"manual",
    cache:"no-store", referrerPolicy:"no-referrer", signal:AbortSignal.timeout(15000)
  };
  if (op === "wiki") {
    options.headers = {Accept:"application/json"};
    options.method = operation.method;
    if (operation.file) {
      const {name,content} = operation.file;
      const form = new FormData();
      form.append("file",new Blob([Uint8Array.from(atob(content), c=>c.charCodeAt(0))]),name);
      options.body = form;
      options.headers["X-Atlassian-Token"] = "no-check";
    } else if (operation.method !== "GET") {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(operation.body);
    }
  }
  const response = await fetch(url, options);
  if (response.type === "opaqueredirect") return {state:op === "status" ? "anonymous" : "redirect"};
  if (response.status === 401) return {state:"anonymous"};
  if (response.status === 403) return {state:"forbidden"};
  if (!response.ok) return {state:"error",status:response.status};
  const type = response.headers.get("content-type") || "";
  if (op === "status") {
    if (!type.includes("json")) return {state:"unavailable"};
    const user = await response.json();
    const identity = user.accountId || user.username || user.userKey;
    if (user.type === "anonymous" || identity === "anonymous") return {state:"anonymous"};
    return {state: typeof identity === "string" && identity.trim() ? "authenticated" : "unavailable"};
  }
  if (Number(response.headers.get("content-length")) > 16777216) return {state:"oversize"};
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > 16777216) return {state:"oversize"};
  let binary = "";
  for (let offset=0; offset<bytes.length; offset+=32768) {
    binary += String.fromCharCode(...bytes.subarray(offset,offset+32768));
  }
  return {state:"ok",data:btoa(binary),type:type.split(";")[0]};
}

function wikiAllowed(base,url,operation) {
  const target = new URL(url);
  if (target.origin !== new URL(base).origin || target.username || target.password ||
      !target.href.startsWith(base+"/rest/")) return false;
  const path = target.href.slice(base.length).split("?")[0];
  if (operation.method === "GET") {
    return !operation.body && !operation.file &&
      /^\/rest\/(?:api\/(?:user\/current|space(?:\/[\w~.%@+-]+)?|content(?:\/\d+(?:\/(?:version|history|child\/attachment|restriction\/byOperation))?)?)|experimental\/content\/\d+\/version)$/.test(path);
  }
  if (target.search || target.hash) return false;
  if (operation.file) return operation.method === "POST" && /^\/rest\/api\/content\/\d+\/child\/attachment$/.test(path);
  if (operation.body?.type !== "page") return false;
  return (operation.method === "POST" && path === "/rest/api/content") ||
    (operation.method === "PUT" && /^\/rest\/api\/content\/\d+$/.test(path));
}

async function handle({base,op,url,operation}) {
  const origin = new URL(base).origin;
  if (!/^https?:\/\//.test(base)) return {state:"grant"};
  const tabId = (await chrome.storage.session.get(origin))[origin];
  if (op === "logout") {
    await chrome.storage.session.remove(origin);
    if (tabId) await chrome.action.setBadgeText({tabId,text:""});
    return {state:"disconnected"};
  }
  if (!tabId) {
    if (op === "login") await openOnce(base,base+"/");
    return {state:"grant"};
  }
  const tab = await chrome.tabs.get(tabId).catch(()=>null);
  if (!tab?.url || new URL(tab.url).origin !== origin || tab.incognito) {
    await chrome.storage.session.remove(origin);
    return {state:"grant"};
  }
  if (op === "login") {
    await openOnce(base,base+"/login.action");
    return {state:"pending"};
  }
  if (op === "status") url = base+"/rest/api/user/current";
  else if (op === "wiki") {
    if (!wikiAllowed(base,url,operation)) return {state:"denied"};
  } else if (op !== "read" || new URL(url).origin !== origin) return {state:"denied"};
  const [{result}] = await chrome.scripting.executeScript({
    target:{tabId},world:"ISOLATED",func:inTab,args:[base,url,op,op === "wiki" ? operation : null]
  });
  if (op === "status" && result?.state === "authenticated") pending.delete(base);
  return result || {state:"unavailable"};
}
async function openOnce(base,url) {
  const last = pending.get(base);
  if (last && Date.now()-last < 60000) return;
  pending.set(base,Date.now());
  await chrome.tabs.create({url});
}
