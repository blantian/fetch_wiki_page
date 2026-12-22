import {validateOperation,type WikiOperation} from "./wikiOperation.js";
import {createConnection} from "node:net";
import {homedir} from "node:os";
import {join} from "node:path";
import {type AuthSnapshot} from "./auth/models.js";
import {WikiHttpError} from "./httpClient.js";
import {inSite} from "./wikiUrl.js";

export const bridgeDir = join(homedir(),".confluence-wiki-mcp");
export const bridgeSocket = join(bridgeDir,"chrome.sock");
export type Request = {base:string;op:"status"|"login"|"read"|"logout"|"wiki";url?:string;operation?:WikiOperation};
type Reply = {state:string;data?:string;type?:string;status?:number};
export class ChromeError extends Error {}

export function allowedRead(base:string,value:string) {
  const url = new URL(value);
  if (!inSite(url,base)) return false;
  const path = url.pathname.slice(new URL(base).pathname.replace(/\/$/,"").length);
  if (!/^\/(?:index\.action|pages\/viewpage\.action|rest\/api\/content\/(?:search|\d+(?:\/child\/(?:comment|attachment))?)|(?:display|spaces|download\/(?:attachments|thumbnails))\/.+)?$/.test(path)) return false;
  return [...url.searchParams.keys()].every(key=>/^(pageId|expand|limit|start|cql|version|modificationDate|cacheVersion|api|preview|width|height|title|spaceKey|src)$/.test(key));
}

export function sendChrome(request:Request):Promise<Reply> {
  return new Promise((resolve,reject)=>{
    const socket=createConnection(bridgeSocket);
    let data="";
    const fail=()=>{socket.destroy(); reject(new ChromeError("主 Chrome 未连接，请安装扩展并在 Wiki 标签页点击 Confluence MCP。"));};
    socket.setTimeout(25000,fail);
    socket.on("error",fail);
    socket.on("connect",()=>socket.write(JSON.stringify(request)+"\n"));
    socket.setEncoding("utf8");
    socket.on("data",chunk=>{data+=chunk;if(data.length>24000000) fail();});
    socket.on("end",()=>{try {resolve(JSON.parse(data));} catch {fail();}});
  });
}

export class MainChrome {
  private state:AuthSnapshot["status"]="missing";
  constructor(private base:string,private rpc=sendChrome) {}
  statusNow():AuthSnapshot {
    return {status:this.state,source:"main_chrome",authenticated:this.state==="authenticated",cookieNames:[]};
  }
  async status() {return this.check(false);}
  async startLogin() {return this.check(true);}
  private async check(login:boolean) {
    this.state="missing";
    let {state}=await this.rpc({base:this.base,op:"status"});
    if(login && (state==="anonymous" || state==="grant")) {
      ({state}=await this.rpc({base:this.base,op:"login"}));
    }
    if(state==="grant") throw new ChromeError("请在主 Chrome 的 Wiki 标签页点击 Confluence MCP 授权，再重试。");
    if(state==="forbidden") throw new ChromeError("当前用户接口拒绝访问，请检查站点权限。");
    if(!["pending","authenticated","anonymous"].includes(state)) throw new ChromeError("主浏览器无法确认登录状态，请检查 Wiki 地址或重新授权标签页。");
    this.state=state==="authenticated"?"authenticated":state==="pending"?"pending":"auth_required";
    return this.statusNow();
  }
  get baseUrl() {return this.base;}
  async wiki(path:string,operation:WikiOperation={method:"GET"}) {
    const url=this.base+path;
    validateOperation(this.base,url,operation);
    const request:Request={base:this.base,op:"wiki",url,operation};
    if (Buffer.byteLength(JSON.stringify(request))>950000) throw new ChromeError("内容超过原生消息大小限制。");
    const reply=await this.rpc(request);
    if(reply.state==="grant") throw new ChromeError("请在当前 Wiki 标签点击 Confluence MCP 重新授权。");
    if(reply.state==="forbidden") throw new WikiHttpError("Forbidden",403);
    if(reply.state==="error") throw new WikiHttpError("Wiki API",reply.status??500);
    if(reply.state!=="ok" || !reply.data || !reply.type?.includes("json"))
      throw new ChromeError("未取得有效 JSON。请检查登录、扩展版本和写入结果，勿盲目重试。");
    return JSON.parse(Buffer.from(reply.data,"base64").toString());
  }
  async getJson<T>(url:string):Promise<T> {
    const {bytes,mediaType}=await this.read(url);
    if(!mediaType?.includes("json")) throw new ChromeError("Wiki 未返回 JSON，请检查登录状态。");
    return JSON.parse(bytes.toString()) as T;
  }
  async getText(url:string) {return (await this.read(url)).bytes.toString();}
  async getBinary(url:string) {return this.read(url);}
  async read(url:string) {
    if(!allowedRead(this.base,url)) throw new ChromeError("仅允许读取当前站点的 Confluence 内容路径。");
    if(!(await this.startLogin()).authenticated) throw new ChromeError("请在主 Chrome 完成登录后重试。");
    const reply=await this.rpc({base:this.base,op:"read",url});
    if(reply.state==="anonymous" || reply.state==="redirect") {
      if(!(await this.startLogin()).authenticated) throw new ChromeError("请在主 Chrome 完成登录后重试。");
      throw new ChromeError("读取被重定向或拒绝，请使用最终页面地址。");
    }
    if(reply.state==="forbidden") throw new WikiHttpError("Forbidden",403);
    if(reply.state==="error") throw new WikiHttpError("Read failed",reply.status??500);
    if(reply.state!=="ok" || typeof reply.data!=="string") throw new ChromeError("主浏览器读取失败，请检查标签授权和文件大小（最大 16 MiB）。");
    return {bytes:Buffer.from(reply.data,"base64"),mediaType:reply.type};
  }
  async logout(confirm=false) {
    if(!confirm) return {status:"confirmation_required"};
    await this.rpc({base:this.base,op:"logout"});
    this.state="missing";
    return {status:"disconnected",message:"已解除此来源的标签授权，未退出 Chrome 网站会话。"};
  }
  async shutdown() {}
}
