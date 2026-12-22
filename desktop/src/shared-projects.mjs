import { requestAccountJson } from "./cloud-account.mjs";

// Only this workstation surface can request the account's online collaboration records.
const identifier="[A-Za-z0-9_-]{1,128}";
const root="/api/shared-projects";
const annotationQuery="/"+identifier+"/annotations\\?readerId="+identifier+"&sourceId="+identifier+
  "&revision=[1-9][0-9]{0,15}&physicalPage=[1-9][0-9]{0,6}(?:&before="+identifier+")?";
const locatorQuery="/"+identifier+"/annotations/"+identifier+"/locator\\?readerId="+identifier+"&sourceId="+identifier+
  "&revision=[1-9][0-9]{0,15}&physicalPage=[1-9][0-9]{0,6}";
const passagePath="/"+identifier+"/passage";
const passageQuery="\\?readerId="+identifier+"&sourceId="+identifier+"&revision=[1-9][0-9]{0,15}";
const passageDirectory="/"+identifier+"/passages"+passageQuery+"(?:&selected="+identifier+")?(?:&after="+identifier+")?(?:&before="+identifier+")?";
const quotationPath="/"+identifier+"/quotations";
const quotationMessages=quotationPath+"/"+identifier+"/messages";
const quotationMessagePost=new RegExp("^"+root+quotationMessages+"(?:/"+identifier+"/withdraw)?$","u");
const quotationQuery=quotationPath+"(?:"+passageQuery+"(?:&before="+identifier+")?|/"+identifier+passageQuery+")";
const taskPath="/"+identifier+"/tasks";
const taskQuery=taskPath+"(?:"+passageQuery+"(?:&before="+identifier+")?|/"+identifier+"/status"+passageQuery+")";
const msPath="/"+identifier+"/manuscripts";
const reviewQuery="(?:\\?formatChanges=1(?:&moveChanges=1)?)?";
const editionRead="/"+identifier+"(?:/(?:access|revisions|contributions|suggestions"+reviewQuery+"|diff\\?from=[1-9][0-9]{0,9}&to=[1-9][0-9]{0,9}))?";
const editionWrite="/"+identifier+"/(?:save|restore|review-copy"+reviewQuery+"|revoke|suggestions(?:/"+identifier+"/resolve"+reviewQuery+")?)";
const msGetPath=msPath+"(?:"+editionRead+")?";
const msPostPath=msPath+"(?:"+editionWrite+")?";
const directMs="/api/shared-manuscripts";
const directMsPaths={
  GET:new RegExp("^"+directMs+"(?:\\?after="+identifier+"|/owned/"+identifier+"|"+editionRead+")?$","u"),
  POST:new RegExp("^"+directMs+"(?:/owned/"+identifier+"/(?:invite|members/"+identifier+"/revoke)|"+editionWrite+")$","u"),
};
const pagePeersQuery="/page-peers\\?fileId="+identifier+"&sourceId="+identifier+"(?:&after="+identifier+"\\."+identifier+")?";
const projectListQuery="\\?(?:scope=participating(?:&after="+identifier+")?|after="+identifier+")";
const paths={
  GET:new RegExp("^"+root+"(?:"+projectListQuery+"|"+pagePeersQuery+"|/(?:owned/)?"+identifier+"|"+annotationQuery+"|"+locatorQuery+"|"+quotationQuery+"|"+quotationMessages+passageQuery+"(?:&before="+identifier+")?|"+taskQuery+"|"+passageDirectory+"|"+passagePath+passageQuery+"(?:&before="+identifier+")?|"+passagePath+"/"+identifier+"/versions/"+identifier+passageQuery+"|"+msGetPath+")?$","u"),
  PUT:new RegExp("^"+root+"/owned/"+identifier+"$","u"),
  POST:new RegExp("^"+root+"(?:"+msPostPath+"|/"+identifier+"/(?:revoke|tasks(?:/"+identifier+"/(?:claim|complete))?|quotations(?:/"+identifier+"/withdraw)?|passage(?:/"+identifier+"/(?:edit|restore|withdraw|suggestions(?:/"+identifier+"/review)?))?|annotations(?:/"+identifier+"/withdraw)?))$","u"),
};
const isWholeManuscriptRoute=new RegExp("^"+root+msPath+"(?:/|$)","u");
const directRoot="/api/member-discussions",cursor="(?:\\?before="+identifier+")?";
const membership="\\?membership="+identifier;
const groupRoot=root+"/"+identifier+"/discussion";
const groupPaths={
  GET:new RegExp("^"+groupRoot+"$","u"),
  POST:new RegExp("^"+groupRoot+"(?:/(?:invite|accept|decline|remove|close))?$","u"),
};
const discussionPaths={
  GET:new RegExp("^"+directRoot+"(?:"+cursor+"|/"+identifier+"/messages(?:"+cursor+"|"+membership+"(?:&before="+identifier+")?|/"+identifier+"(?:"+membership+"|/holding)))$","u"),
  POST:new RegExp("^"+directRoot+"(?:/read|/library-holdings|/"+identifier+"/(?:messages(?:/"+identifier+"/withdraw)?|close))?$","u"),
};
const failure=(statusCode,error)=>({statusCode,body:{error}});
export async function requestSharedProject({request,authority,origin,fetchImpl,cookieHeader,current,readQuotation,signal}) {
  const recipientLookup=request?.method==="GET" && typeof request.path==="string" && request.path.startsWith(root+"/recipients?query=")
    && !request.path.includes("&") && !request.path.includes("#") && new URLSearchParams(request.path.slice(request.path.indexOf("?")+1)).get("query")?.length<=254;
  const directEdition=Object.hasOwn(directMsPaths,request?.method) && directMsPaths[request.method].test(request.path);
  const matches=directEdition || recipientLookup || (Object.hasOwn(paths,request?.method) && paths[request.method].test(request.path)) ||
    (Object.hasOwn(groupPaths,request?.method) && groupPaths[request.method].test(request.path)) ||
    (Object.hasOwn(discussionPaths,request?.method) && discussionPaths[request.method].test(request.path));
  const quotePost=request?.method==="POST" && quotationMessagePost.test(request.path);
  if ((!matches && !quotePost) || Object.keys(request).some(k=>!["method","path","body","expectedAccountId"].includes(k)) ||
      request.expectedAccountId!==authority.accountId) return failure(404,"not_found");
  if (authority.state!=="online") return failure(503,"service_unreachable");
  let path=request.path, data=request.body;
  if (path===directRoot+"/read") {
    if (!data || !["thread","page","quotation","manuscript","invitation"].includes(data.kind) ||
        typeof data.id!=="string" || !new RegExp("^"+identifier+"$","u").test(data.id) ||
        typeof data.scope!=="string" || !/^[a-f0-9]{64}$/u.test(data.scope) ||
        !Number.isSafeInteger(data.position) || data.position<1) return failure(400,"invalid_input");
    const {kind,id,scope,position}=data;
    data={kind,id,scope,position};
  }
  if (quotePost) {
    // Project from primitives here, before the online request. A renderer must
    // never forward private evidence fields through a discussion endpoint.
    if (!data || typeof data.readerId!=="string" || typeof data.sourceId!=="string" || !Number.isSafeInteger(data.revision))
      return failure(400,"invalid_input");
    const {readerId,sourceId,revision,body,requestId,parentId}=data;
    if (path.endsWith("/withdraw")) data={readerId,sourceId,revision};
    else {
      if (typeof body!=="string" || typeof requestId!=="string" || (parentId!==undefined && typeof parentId!=="string"))
        return failure(400,"invalid_input");
      data={readerId,sourceId,revision,body,requestId,...(parentId!==undefined && {parentId})};
    }
  }
  if(request.method==="POST" && path.endsWith("/quotations")) {
    const valid=new RegExp("^"+identifier+"$","u");
    if(!readQuotation || !data || data.confirmed!==true || typeof data.projectId!=="string" || !valid.test(data.projectId) ||
      !["cardId","projectSourceId","readerId","sourceId","requestId"].every(key=>typeof data[key]==="string" && valid.test(data[key])) ||
      typeof data.quotation!=="string" || !data.quotation.trim() || data.quotation.length>4000) return failure(400,"invalid_input");
    const card=await readQuotation(data.projectId,data.cardId);
    if(!await current() || !card)return failure(404,"not_found");
    if(card.projectId!==data.projectId || card.cardId!==data.cardId || card.projectSourceId!==data.projectSourceId ||
      card.sourceId!==data.sourceId || card.cardRevision!==data.cardRevision || card.physicalPage!==data.physicalPage ||
      card.quotation!==data.quotation) return failure(409,"confirmation_changed");
    path+="/confirmation";
    data={readerId:data.readerId,sourceId:card.sourceId,revision:data.revision,physicalPage:card.physicalPage,
      projectId:card.projectId,projectSourceId:card.projectSourceId,quotation:card.quotation,confirmed:true,requestId:data.requestId};
  }
  const body=data===undefined ? undefined : JSON.stringify(data);
  const wholeMs=directEdition || isWholeManuscriptRoute.test(path);
  const maxBodyBytes=wholeMs && (path.endsWith("/save") || path.endsWith("/invite") || path.endsWith("/manuscripts")) ? 9*1024*1024 : 32*1024;
  const maxResponseBytes=wholeMs ? 12*1024*1024 : 256*1024;
  if (request.method==="GET" ? body!==undefined : !body || Buffer.byteLength(body)>maxBodyBytes) return failure(400,"invalid_input");
  return requestAccountJson({path, method:request.method, body, origin, authority, fetchImpl, cookieHeader, current,
    maxResponseBytes,signal});
}
