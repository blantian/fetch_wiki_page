import {it,expect} from 'vitest';
import {normalizeSite,inSite,restLink} from '../src/wikiUrl.js';
import {SiteRegistry} from '../src/sites.js';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
it('isolates origins and deployment paths',()=>{
 const base=normalizeSite('https://EXAMPLE.org:8443/team/');
 expect(base).toBe('https://example.org:8443/team');
 expect(restLink('/pages/a',base)).toBe(base+'/pages/a');
 expect(restLink('/team/pages/a',base)).toBe(base+'/pages/a');
 for(const url of [base+'2',base+'/%2f..%2fsecret',base.replace('8443','80'),base.replace('https','http')]) expect(inSite(new URL(url),base)).toBe(false);
 for(const value of ['file:///a','https://user@host','https://host/?x=a']) expect(()=>normalizeSite(value)).toThrow();
});
it('persists defaults and selects longest registered path',()=>{
 const dir=mkdtempSync(tmpdir()+'/sites-'), r=new SiteRegistry(dir);
 r.add('https://a'); r.add('https://a/wiki'); r.setDefault('https://a');
 const next=new SiteRegistry(dir);
 expect(next.select()).toBe('https://a');
 expect(next.select(undefined,'https://a/wiki/pages/a?pageId=1')).toBe('https://a/wiki');
 expect(()=>next.select('https://a','https://a/wiki/a')).toThrow();
 expect(()=>next.select(undefined,'https://other/pages/a?pageId=1')).toThrow();
});

import {vi} from 'vitest';
import {TokenAuth} from '../src/auth/token.js';
import {ConfluenceClient} from '../src/confluence.js';
import {WikiHttpClient} from '../src/httpClient.js';
import {Response as HttpResponse} from 'undici';

it('isolates concurrent identical page IDs and Cloud account identities',async()=>{
 const probe=vi.spyOn(globalThis,'fetch').mockImplementation(async(url,init)=>{
   const host=new URL(String(url)).hostname;
   expect(init?.headers).toMatchObject({Authorization:'Bearer '+host});
   return Response.json({accountId:'123'});
 });
 try {
   const pages=await Promise.all(['a.example','b.example'].map(async host=>{
     const baseUrl='https://'+host+'/wiki';
     const auth=new TokenAuth(baseUrl,'Bearer '+host);
     const http=new WikiHttpClient(auth,{baseUrl,fetch:async(url,init)=>{
       expect(String(url)).toContain(baseUrl+'/rest/api/content/42?');
       expect(init?.headers).toMatchObject({Authorization:'Bearer '+host});
       expect(init?.headers).not.toHaveProperty('Cookie');
       return HttpResponse.json({id:'42',title:host,body:{view:{value:'<p>body</p>'}}});
     }});
     const result=await new ConfluenceClient(http).fetchWikiPage({pageId:'42'});
     expect(auth.statusNow().authenticated).toBe(true);
     await auth.logout(true);
     await expect(auth.resolveCookie()).rejects.toThrow();
     return result.title;
   }));
   expect(pages).toEqual(['a.example','b.example']);
   expect(probe).toHaveBeenCalledTimes(2);
 } finally {probe.mockRestore()}
});

it('rejects anonymous identity, HTTP tokens and login redirects', async()=>{
 expect(()=>new TokenAuth('http://host','Bearer test')).toThrow();
 const probe=vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json({type:'anonymous',accountId:'x'}));
 try {
   expect((await new TokenAuth('https://host','Basic test').status()).authenticated).toBe(false);
 } finally { probe.mockRestore(); }
 const client=new WikiHttpClient(new TokenAuth('https://host','Basic test'),{
   baseUrl:'http://host', fetch:async()=>new HttpResponse(null,{status:302,headers:{location:'/login.action'}})
 });
 await expect(client.getText('http://host/index.action')).rejects.toThrow('Login required');
});

it('stops a redirect into another registered deployment under the root',async()=>{
 const registry=new SiteRegistry(mkdtempSync(tmpdir()+'/sites-'));
 const baseUrl='https://example.org';
 registry.add(baseUrl);
 registry.add(baseUrl+'/team');
 const request=vi.fn(async()=>new HttpResponse(null,{status:302,headers:{location:'/team/a'}}));
 const client=new WikiHttpClient({
   resolveCookie:async()=>({cookie:'test=1',cookieNames:['test'],source:'managed_browser'}),
   invalidate:()=>{}
 },{baseUrl,owns:url=>registry.owns(baseUrl,url),fetch:request});
 await expect(client.getText(baseUrl+'/page')).rejects.toThrow('rejected');
 expect(request).toHaveBeenCalledTimes(1);
});
