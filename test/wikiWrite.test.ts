import {expect,it,vi} from "vitest";
import {runWikiTool,storage} from "../src/wikiWrite.js";
import {validateOperation} from "../src/wikiOperation.js";
const baseUrl="https://wiki.test";
const params={pageId:"42",expectedVersion:3,markdown:"## Added"};
function setup(space="~me") {
 const wiki=vi.fn(async(path:string,op?:any):Promise<any>=>{
   if(op) return {id:"42",version:{number:4},title:"Title"};
   if(path.includes("user/current"))return {type:"known",username:"me"};
   if(path.includes("/space/"))return {key:"~me",type:"personal",homepage:{id:"1"}};
   if(path.includes("filename="))return {results:[{id:"x"}]};
   if(path.includes("spaceKey="))return {results:[]};
   return {id:"42",type:"page",title:"Title",space:{key:space},version:{number:3},body:{storage:{value:"<p>Old</p>"}}};
 });
 return {wiki,run:(name:string,args:object)=>runWikiTool({baseUrl,wiki},name,args)};
}
it("previews without changing a page and preserves storage on append",async()=>{
 const {run,wiki}=setup();
 await run("append_wiki_page",params);
 expect(wiki.mock.calls.every(([,op])=>!op)).toBe(true);
 await run("append_wiki_page",{...params,confirm:true});
 const op=wiki.mock.calls.at(-1)![1];
 expect(op.body.version.number).toBe(4);
 expect(op.body.body.storage.value).toContain("<p>Old</p>");
 expect(op.body.body.storage.value).toContain("<h2>Added</h2>");
});
it("rejects stale versions, foreign pages and duplicate files",async()=>{
 await expect(setup().run("update_wiki_page",{...params,expectedVersion:2,confirm:true})).rejects.toThrow(/版本/);
 await expect(setup("TEAM").run("append_wiki_page",{...params,confirm:true})).rejects.toThrow(/空间/);
 await expect(setup().run("upload_wiki_attachment",{pageId:"42",expectedVersion:3,filename:"a.png",base64:"YWJj",confirm:true})).rejects.toThrow(/同名/);
});
it("defaults to the personal homepage and requires explicit team authorization",async()=>{
 const {run,wiki}=setup();
 const args={title:"New",markdown:"test",confirm:true};
 await run("create_wiki_page",args);
 expect(wiki.mock.calls.at(-1)![1].body).toMatchObject({space:{key:"~me"},ancestors:[{id:"1"}]});
 await expect(run("create_wiki_page",{...args,spaceKey:"TEAM"})).rejects.toThrow(/空间/);
});
it("renders storage without active HTML, unsafe URLs or raw macros",()=>{
 const xml=storage("# Title\n\n|A|B|\n|---|---|\n|a|b|\n\n![图](attachment:a.png)\n\n<script>x</script>");
 expect(xml).toContain("<table>");
 expect(xml).toContain('ri:filename="a.png"');
 expect(xml).not.toContain("<script>");
 expect(()=>storage("[x](javascript:alert)")).toThrow();
});
it("never accepts delete, cross-site writes or arbitrary routes",()=>{
 for(const url of ["https://evil.test/rest/api/content",baseUrl+"/admin",baseUrl+"/rest/api/user/current"])
   expect(()=>validateOperation(baseUrl,url,{method:"POST",body:{type:"page",body:{}}})).toThrow();
 expect(()=>validateOperation(baseUrl,baseUrl+"/rest/api/content/42",{method:"DELETE"})).toThrow();
});

it("rejects foreign personal spaces even with team opt-in and checks parent membership", async()=>{
  const {run,wiki}=setup("TEAM");
  const args={title:"New",markdown:"Text",confirm:true};
  await expect(run("create_wiki_page",{...args,spaceKey:"~other",allowTeamSpace:true})).rejects.toThrow(/空间/);
  await expect(run("create_wiki_page",{...args,parentId:"42"})).rejects.toThrow(/空间/);
  expect(wiki.mock.calls.every(([,op])=>!op)).toBe(true);
});

it("prevents duplicate page creation and suppresses writes when storage is unavailable",async()=>{
  const {run,wiki}=setup();
  wiki.mockImplementation(async path=>{
    if(path.includes("user/current"))return {username:"me"};
    if(path.includes("space/"))return {key:"~me",type:"personal",homepage:{id:"1"}};
    if(path.includes("spaceKey="))return {results:[{id:"100"}]};
    return {id:"42",space:{key:"~me"},type:"page",version:{number:3}};
  });
  await expect(run("create_wiki_page",{title:"New",markdown:"body",confirm:true})).rejects.toThrow(/同名/);
  await expect(run("append_wiki_page",{...params,confirm:true})).rejects.toThrow(/原文/);
  expect(wiki.mock.calls.every(([,op])=>!op)).toBe(true);
});
