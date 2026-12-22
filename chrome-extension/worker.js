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
async function inTab(base, url, op) {
  if (location.origin !== new URL(base).origin) return {state:"grant"};
  const response = await fetch(url, {
    credentials:"same-origin", mode:"same-origin", redirect:"manual",
    cache:"no-store", referrerPolicy:"no-referrer", signal:AbortSignal.timeout(15000)
  });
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

async function handle({base,op,url}) {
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
  else if (op !== "read" || new URL(url).origin !== origin) return {state:"denied"};
  const [{result}] = await chrome.scripting.executeScript({
    target:{tabId},world:"ISOLATED",func:inTab,args:[base,url,op]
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
