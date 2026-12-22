import {expect,it,vi} from "vitest";
import {MainChrome, allowedRead} from "../src/mainChrome.js";
const base="http://wiki.example.test";
it("reuses signed-in tab without launching login", async()=>{
 const rpc=vi.fn(async()=>({state:"authenticated"}));
 const session=new MainChrome(base,rpc);
 expect((await session.startLogin()).authenticated).toBe(true);
 expect(rpc.mock.calls).toEqual([[{base,op:"status"}]]);
});
it("starts one login on anonymous status and resumes after sign-in",async()=>{
 const rpc=vi.fn().mockResolvedValueOnce({state:"anonymous"}).mockResolvedValueOnce({state:"pending"}).mockResolvedValue({state:"authenticated"});
 const session=new MainChrome(base,rpc);
 expect((await session.startLogin()).status).toBe("pending");
 expect((await session.status()).authenticated).toBe(true);
 expect(rpc.mock.calls.map(([req])=>req.op)).toEqual(["status","login","status"]);
});
it("rejects non-content endpoints before dispatch",()=>{
 for(const path of ["/logout.action","/admin/","/rest/api/user/current","/download/../admin","/pages/viewpage.action?token=x","/display/%2f../admin"]) expect(allowedRead(base,base+path)).toBe(false);
 expect(allowedRead(base,base+"/index.action#all-updates")).toBe(true);
 expect(allowedRead(base,base+"/rest/api/content/123?expand=body.view")).toBe(true);
});
