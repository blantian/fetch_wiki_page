import {createHash} from "node:crypto";
import {Marked, Renderer, type Tokens} from "marked";
import {z} from "zod";
import {zodToJsonSchema} from "zod-to-json-schema";
import {ChromeError, type MainChrome} from "./mainChrome.js";
import {WikiHttpError} from "./httpClient.js";
import {fileName,fileData} from "./wikiOperation.js";

const id = z.string().regex(/^[1-9]\d*$/);
const title = z.string().trim().min(1).max(255);
const markdown = z.string().min(1).max(200000).refine(s=>!!s.trim());
const page = {pageId:id,expectedVersion:z.number().int().positive()};
const pagination = {start:z.number().int().min(0).default(0),limit:z.number().int().min(1).max(100).default(25)};
const write = {
  confirm:z.boolean().default(false).describe("默认只预览。用户明确同意写入后才传 true。"),
  spaceKey:z.string().regex(/^[~\w@.+-]+$/).optional().describe("默认当前用户的个人空间"),
  allowTeamSpace:z.boolean().default(false).describe("仅在用户明确授权目标团队空间时启用")
};
const schemas = {
  get_wiki_current_user:z.object({}),
  get_wiki_personal_space:z.object({}),
  list_wiki_spaces:z.object(pagination),
  get_wiki_page_versions:z.object({pageId:id,...pagination}),
  create_wiki_page:z.object({...write,title,markdown,parentId:id.optional()}),
  update_wiki_page:z.object({...write,...page,title:title.optional(),markdown}),
  append_wiki_page:z.object({...write,...page,markdown}),
  upload_wiki_attachment:z.object({...write,...page,filename:fileName,base64:fileData})
};
type Name=keyof typeof schemas;
const descriptions:Record<Name,string>={
  get_wiki_current_user:"查询主 Chrome 的当前 Wiki 用户",
  get_wiki_personal_space:"核对当前账号的个人空间和首页",
  list_wiki_spaces:"分页列出当前账号可见的空间",
  get_wiki_page_versions:"分页查询页面历史版本",
  create_wiki_page:"用 Markdown 创建子页面，默认挂到个人主页，拒绝重名",
  update_wiki_page:"按 expectedVersion 替换整页正文，可改标题。保留原文请用追加",
  append_wiki_page:"按 expectedVersion 追加 Markdown，保留原有页面内容",
  upload_wiki_attachment:"上传新附件，base64 最大 600 KiB 原始文件，不覆盖同名文件"
};
export const wikiTools=(Object.keys(schemas) as Name[]).map(name=>({
  name,description:descriptions[name]+"。使用主 Chrome。写操作默认预览。",
  inputSchema:zodToJsonSchema(("confirm" in schemas[name].shape ? schemas[name].extend({baseUrl:z.string().url()}) : schemas[name]).strict(),{$refStrategy:"none",target:"jsonSchema7"}) as {
    type:"object";properties:Record<string,unknown>;required?:string[]
  }
}));
type Api=Pick<MainChrome,"baseUrl"|"wiki">;
const fail=(message:string):never=>{throw new ChromeError(message);};
const escapeXml=(s:string)=>s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
function safeUrl(href:string) {
  let url:URL;
  try {url=new URL(href);} catch {return fail("请使用完整的 HTTP(S) 链接。");}
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return fail("不支持的链接或图片地址。");
  return escapeXml(url.href);
}
class StorageRenderer extends Renderer {
  html({text}:Tokens.HTML|Tokens.Tag) {return escapeXml(text);}
  link({href,tokens}:Tokens.Link) {
    return '<a href="'+safeUrl(href)+'">'+this.parser.parseInline(tokens)+'</a>';
  }
  image({href}:Tokens.Image) {
    const source=href.startsWith("attachment:")
      ? '<ri:attachment ri:filename="'+escapeXml(fileName.parse(href.slice(11)))+'"/>'
      : '<ri:url ri:value="'+safeUrl(href)+'"/>';
    return "<ac:image>"+source+"</ac:image>";
  }
  code({text}:Tokens.Code) {
    return '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA['+
      text.replaceAll("]]>","]]]]><![CDATA[>") + "]]></ac:plain-text-body></ac:structured-macro>";
  }
  br(){return "<br/>";}
  hr(){return "<hr/>";}
  checkbox({checked}:Tokens.Checkbox){return checked?"☑ ":"☐ ";}
}
export function storage(input:string) {
  const parser=new Marked().setOptions({renderer:new StorageRenderer(),gfm:true});
  return parser.parse(input,{async:false}).trim();
}

function rows(data:any):any[] {
  return Array.isArray(data?.results)?data.results:fail("列表响应无效，已停止操作。");
}
async function current(api:Api) {
  const u=await api.wiki("/rest/api/user/current?expand=personalSpace");
  if(u.type==="anonymous" || !(u.username||u.accountId||u.userKey)) return fail("请先登录 Wiki。");
  return {username:u.username,displayName:u.displayName,accountId:u.accountId,
    personalKey:u.personalSpace?.key || (u.username ? "~"+u.username : undefined)};
}
function spaceInfo(s:any) {
  return {key:s.key,name:s.name,type:s.type,homepageId:s.homepage?.id,homepageTitle:s.homepage?.title};
}
async function target(api:Api,key?:string,team=false) {
  const me=await current(api);
  const selected=key??me.personalKey;
  if(!selected || !/^[~\w@.+-]+$/.test(selected)) return fail("无法识别个人空间。");
  const own=selected===me.personalKey;
  if(!own && (!team || selected.startsWith("~"))) return fail("未授权目标空间。");
  const s=await api.wiki("/rest/api/space/"+encodeURIComponent(selected)+"?expand=homepage");
  if(s.key!==selected || s.type!==(own?"personal":"global")) return fail("目标空间归属不匹配。");
  return spaceInfo(s);
}
async function versions(api:Api, args:z.infer<typeof schemas.get_wiki_page_versions>) {
  const suffix="/content/"+args.pageId+"/version?start="+args.start+"&limit="+args.limit;
  let result;
  try {result=await api.wiki("/rest/api"+suffix);}
  catch(e) {
    if(!(e instanceof WikiHttpError) || e.status!==404) throw e;
    result=await api.wiki("/rest/experimental"+suffix);
  }
  return {start:args.start,versions:rows(result).map(v=>({
    number:v.number,when:v.when,author:v.by?.displayName,message:v.message
  }))};
}
async function pageIn(api:Api,pageId:string,key:string,withBody=false) {
  const data=await api.wiki("/rest/api/content/"+pageId+"?expand=space,version"+(withBody?",body.storage":""));
  if(data.type!=="page" || data.id!==pageId || data.space?.key!==key) return fail("页面与授权空间不一致。");
  return data;
}
async function noConflict(api:Api,key:string,pageTitle:string) {
  const result=await api.wiki("/rest/api/content?type=page&spaceKey="+encodeURIComponent(key)+"&title="+encodeURIComponent(pageTitle));
  if(rows(result).length) fail("该空间存在同名页面，请检查原页面后再操作。");
}

export async function runWikiTool(api:Api,name:string,raw:object) {
  if(name==="get_wiki_current_user"){schemas.get_wiki_current_user.strict().parse(raw);return current(api);}
  if(name==="get_wiki_personal_space"){schemas.get_wiki_personal_space.strict().parse(raw);return target(api);}
  if(name==="list_wiki_spaces") {
    const {start,limit}=schemas.list_wiki_spaces.strict().parse(raw);
    return {start,spaces:rows(await api.wiki("/rest/api/space?start="+start+"&limit="+limit)).map(spaceInfo)};
  }
  if(name==="get_wiki_page_versions")return versions(api,schemas.get_wiki_page_versions.strict().parse(raw));
  if(!Object.hasOwn(schemas,name))return fail("工具不存在。");
  const args=schemas[name as Exclude<Name,"get_wiki_current_user"|"get_wiki_personal_space"|"list_wiki_spaces"|"get_wiki_page_versions">].strict().parse(raw);
  const space=await target(api,args.spaceKey,args.allowTeamSpace);
  const scope={baseUrl:api.baseUrl,spaceKey:space.key,action:name};
  const preview=!args.confirm;
  const path="/rest/api/content";
  const result=(p:any)=>({...scope,pageId:id.parse(p.id),title:p.title,version:p.version?.number,
    url:api.baseUrl+"/pages/viewpage.action?pageId="+p.id});
  if(!("pageId" in args)) {
    const parentId=id.parse(args.parentId??space.homepageId);
    if(args.parentId)await pageIn(api,parentId,space.key);
    await noConflict(api,space.key,args.title);
    const value=storage(args.markdown);
    if(preview)return {...scope,preview,parentId,title:args.title,storage:value};
    return result(await api.wiki(path,{method:"POST",body:{type:"page",title:args.title,space:{key:space.key},
      ancestors:[{id:parentId}],body:{storage:{value,representation:"storage"}}}}));
  }
  const old=await pageIn(api,args.pageId,space.key,name==="append_wiki_page");
  if(old.version?.number!==args.expectedVersion) return fail("版本已改变，请重新读取页面并确认修改。");
  const uri=path+"/"+args.pageId;
  if("filename" in args) {
    const endpoint=uri+"/child/attachment";
    const matches=await api.wiki(endpoint+"?filename="+encodeURIComponent(args.filename));
    if(rows(matches).length) return fail("已有同名附件，已停止上传。");
    const bytes=Buffer.from(args.base64,"base64");
    const info={...scope,pageId:args.pageId,filename:args.filename,bytes:bytes.length,
      sha256:createHash("sha256").update(bytes).digest("hex")};
    if(preview)return {...info,preview};
    const uploaded=rows(await api.wiki(endpoint,{method:"POST",file:{name:args.filename,content:args.base64}}))[0];
    if(!uploaded?.id)return fail("未确认上传结果，请重新读取附件列表。");
    return {...info,attachmentId:uploaded.id};
  }
  const pageTitle=("title" in args && args.title)||old.title;
  if(pageTitle!==old.title)await noConflict(api,space.key,pageTitle);
  let value=storage(args.markdown);
  if(name==="append_wiki_page"){
    if(typeof old.body?.storage?.value!=="string")return fail("无法读取原文，取消追加。");
    value=old.body.storage.value+"\n"+value;
  }
  const number=args.expectedVersion+1;
  if(preview)return {...scope,preview,pageId:old.id,title:pageTitle,nextVersion:number,storage:value};
  return result(await api.wiki(uri,{method:"PUT",body:{type:"page",id:old.id,title:pageTitle,
    version:{number},body:{storage:{value,representation:"storage"}}}}));
}
