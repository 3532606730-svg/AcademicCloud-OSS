import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiClient } from '../workstation-api-client';
import { LanguageProvider } from '../i18n-react';
import { DocumentTable } from './DocumentTable';
import { PrototypeReader } from './PrototypeReader';
import { initialDocuments } from './data';
import type { PrototypeDocument } from './types';
import './workbench.css';
import './typography.css';

const api = new ApiClient();
type FontScheme = 'system' | 'inter' | 'source';
type OpenDocument = { id: string; title: string; url: string; size: number };
type ListContext = 'library' | 'research';
type ListFields = { selected: string[]; selectedActiveId: string | null; collection: string; query: string; tag: string; tagQuery: string };
type ListSnapshot = ListFields & { scrollTop: number };
type Persisted = ListFields & { active: string; context: ListContext; lists: Partial<Record<ListContext, ListSnapshot>>; research: string[]; favorites: string[]; pages: Record<string, number>; open: string[]; font: FontScheme; left: number; right: number };
const defaults: Persisted = { selected: ['synthetic-ui-001'], selectedActiveId: 'synthetic-ui-001', active: 'library', context: 'library', collection: '全部文献', query: '', tag: '', tagQuery: '', lists: {}, research: ['synthetic-ui-001','synthetic-ui-003','synthetic-ui-007','synthetic-ui-013'], favorites: ['synthetic-ui-001','synthetic-ui-003'], pages: {}, open: [], font: 'system', left: 236, right: 324 };
function defaultList(context: ListContext): ListSnapshot { return { collection: context==='library'?'全部文献':'我的研究', query:'', selected:[], selectedActiveId:null, tag:'', tagQuery:'', scrollTop:0 }; }
function listFields(snapshot: ListSnapshot): ListFields { return { collection:snapshot.collection, query:snapshot.query, selected:snapshot.selected, selectedActiveId:snapshot.selectedActiveId, tag:snapshot.tag, tagQuery:snapshot.tagQuery }; }
function restore(): Persisted {
 try {
  const saved = JSON.parse(localStorage.getItem('ac-zotero-prototype-v1') ?? '{}') as Partial<Persisted>;
  return { ...defaults, ...saved, selectedActiveId: saved.selectedActiveId === undefined ? (saved.selected ?? defaults.selected).at(-1) ?? null : saved.selectedActiveId };
 } catch { return defaults; }
}
function Glyph({ name }: { name: 'library' | 'folder' | 'file' | 'note' | 'tag' | 'search' | 'research' | 'star' | 'trash' }) {
 const shapes = { library: <><path d="m3 7 9-5 9 5M4 9h16M5 21V10m5 11V10m4 11V10m5 11V10M3 22h18"/></>, folder: <path d="M2 6h8l2 2h10v13H2zM2 6V4h8l2 2"/>, file:<><path d="M5 2h9l5 5v15H5zM14 2v6h5M8 12h8M8 16h8"/></>, note:<path d="M4 2h16v14l-6 6H4zM14 22v-6h6M7 7h10M7 11h10"/>,tag:<><path d="m3 3 9 0 10 10-9 9L3 12z"/><circle cx="8" cy="8" r="1"/></>,search:<><circle cx="10" cy="10" r="7"/><path d="m15 15 7 7"/></>,research:<><path d="M3 3h8v18H3zM14 3h7v18h-7zM5 7h4M16 7h3"/></>,star:<path d="m12 2 3 7 7 1-5 5 1 7-6-4-6 4 1-7-5-5 7-1z"/>,trash:<path d="M4 6h16M9 6V3h6v3M6 6l1 16h10l1-16M10 10v8m4-8v8"/> };
 return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">{shapes[name]}</svg>;
}
function ScriptText({ doc, children }: { doc: PrototypeDocument; children: string }) { return <bdi lang={doc.language} dir={doc.script === 'arabic' ? 'rtl' : 'auto'} className="script-text" data-script={doc.script}>{children}</bdi>; }
function restoreDocuments(): PrototypeDocument[] {
 try {
  const saved = JSON.parse(localStorage.getItem('ac-zotero-documents') ?? 'null') as PrototypeDocument[] | null;
  if(!saved)return initialDocuments;
  // Update only the exact earlier synthetic typo; keep any user-edited title/fields.
  return saved.map(doc=>doc.id==='synthetic-ui-007'&&doc.title==='ᠮᠣᠩᠭᠣᠯ ᠤᠨ ᠲᠡᠦᠬᠡ'
   ? {...doc,title:initialDocuments.find(d=>d.id===doc.id)!.title} : doc);
 } catch { return initialDocuments; }
}
export function App() {
 const [state, setState] = useState(restore);
 const [documents, setDocuments] = useState<PrototypeDocument[]>(restoreDocuments);
 const [opened, setOpened] = useState<OpenDocument[]>([]);
 const [drawer, setDrawer] = useState<'navigation'|'inspector'|null>(null);
 const [inspector, setInspector] = useState(true);
 const [expanded, setExpanded] = useState(['我的研究','帝国与制度','文献与版本']);
 const [section, setSection] = useState('信息');
 const [menu, setMenu] = useState<{id:string;x:number;y:number}|null>(null);
 const [notice, setNotice] = useState('');
 const [loading, setLoading] = useState(false);
 const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 900px)').matches);
 const scroll = useRef<HTMLDivElement>(null);
 const scrollPositions = useRef<Record<string,number>>({});
 const pendingListScroll = useRef<{ kind: 'context' | 'collection'; context: ListContext; collection?: string } | null>({kind:'context',context:state.context});
 const stateRef = useRef(state);
 stateRef.current = state;
 const openedDocuments = useRef(new Map<string, OpenDocument>());
 const pendingOpens = useRef(new Map<string, Promise<OpenDocument | null>>());
 const menuElement = useRef<HTMLDivElement>(null);
 const menuReturnFocus = useRef<HTMLElement | null>(null);
 const patch = (value: Partial<Persisted>) => setState(s=>({...s,...value}));
 const tag = state.tag, tagQuery = state.tagQuery;
 const setTag = (value: string) => patch({tag:value});
 const setTagQuery = (value: string) => patch({tagQuery:value});
 useEffect(()=>{localStorage.setItem('ac-zotero-prototype-v1',JSON.stringify(state));},[state]);
 useEffect(()=>{localStorage.setItem('ac-zotero-documents',JSON.stringify(documents));},[documents]);
 useEffect(()=>{
  const media = matchMedia('(max-width: 900px)');
  const change = (event: MediaQueryListEvent) => setNarrow(event.matches);
  media.addEventListener('change', change);
  return () => media.removeEventListener('change', change);
 },[]);
 useEffect(()=>{const key=(e:KeyboardEvent)=>{if(e.key==='Escape'&&!e.defaultPrevented){if(menuElement.current)closeMenu();else setDrawer(null);} };window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);},[]);
 useEffect(()=>{if(menu)menuElement.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();},[menu]);
 async function openDocument(id:string, activate = true): Promise<boolean> {
  let document = openedDocuments.current.get(id);
  if (!document) {
   let pending = pendingOpens.current.get(id);
   if (!pending) {
    setLoading(true);setNotice('正在打开原文…');
    pending = Promise.resolve().then(async () => {
     try {
      if(!['127.0.0.1','localhost'].includes(location.hostname))throw new Error('原型仅允许本机合成数据');
      const doc = documents.find(d=>d.id===id); if(!doc)throw new Error('合成资料已不存在');
      try { await api.getSession(); } catch { await api.login('synthetic-owner','synthetic-only-password'); }
      const holdings = await api.listLibraryHoldings('canonical-library');
      const holding = holdings.find(h=>h.file.id===id); if(!holding)throw new Error('合成测试服务未包含此资料');
      const authorization = await api.createLibraryDownload('canonical-library',id,'inline');
      const loaded = {id,title:doc.title,url:authorization.url,size:holding.file.sizeBytes};
      openedDocuments.current.set(id, loaded);
      setOpened(s=>s.some(d=>d.id===id)?s:[...s,loaded]);
      setState(s=>({...s,open:[...new Set([...s.open,id])]}));
      setNotice('');
      return loaded;
     } catch(error) {setNotice(error instanceof Error ? error.message : '本机测试服务未连接');return null;}
     finally {pendingOpens.current.delete(id);setLoading(pendingOpens.current.size>0);}
    });
    pendingOpens.current.set(id, pending);
   }
   document = await pending ?? undefined;
  }
  if(document&&activate)activateDocumentTab(id);
  return Boolean(document);
 }
 // Restore through normal authorization rather than persisting signed URLs.
 const restoredTabs = useRef(false);
 useEffect(()=>{
  if(restoredTabs.current)return;
  restoredTabs.current=true;
  const ids=state.open.slice(0,6), active=state.active;
  void (async()=>{
   const failed = new Set<string>();
   for(const id of ids)if(!await openDocument(id,false))failed.add(id);
   setState(s=>({...s,open:s.open.filter(id=>!failed.has(id)),active:s.active===active&&!['library','research'].includes(s.active)&&!openedDocuments.current.has(s.active)?s.context:s.active}));
  })();
 },[]);
 const visible = useMemo(()=>documents.filter(d=> (state.context!=='research'||state.research.includes(d.id)) && (state.collection!=='收藏'||state.favorites.includes(d.id)) && (['全部文献','我的研究','收藏','待处理'].includes(state.collection)||d.collection===state.collection||(state.collection==='版本与校勘'&&d.tags.includes('版本研究'))) && (state.collection!=='待处理'||d.type==='待确认') && (!tag||d.tags.includes(tag)) && (!state.query||`${d.title} ${d.authors} ${d.year} ${d.tags.join(' ')}`.toLocaleLowerCase().includes(state.query.toLocaleLowerCase()))),[documents,state.context,state.collection,state.research,state.favorites,state.query,tag]);
 const visibleIds = useMemo(()=>new Set(visible.map(d=>d.id)),[visible]);
 const selectedIds = state.selected.filter(id=>visibleIds.has(id));
 const selectedActiveId = state.selectedActiveId&&visibleIds.has(state.selectedActiveId)?state.selectedActiveId:selectedIds.at(-1)??null;
 const selected = visible.find(d=>d.id===(selectedIds.includes(selectedActiveId??'')?selectedActiveId:selectedIds.at(-1)));
 useEffect(()=>{
  setState(s=>{
   const ids=s.selected.filter(id=>visibleIds.has(id));
   const active=s.selectedActiveId&&visibleIds.has(s.selectedActiveId)?s.selectedActiveId:ids.at(-1)??null;
   return ids.length===s.selected.length&&active===s.selectedActiveId?s:{...s,selected:ids,selectedActiveId:active};
  });
 },[visibleIds]);
 function listScroller() { return scroll.current?.querySelector<HTMLDivElement>('.zp-table > .zp-table-scroll'); }
 function rememberList() {
  const current=stateRef.current;
  if(current.active!=='library'&&current.active!=='research')return;
  const scroller=listScroller(), key=`${current.context}/${current.collection}`;
  const previous=current.lists[current.context];
  const scrollTop=scroller&&scroller.clientHeight>0?scroller.scrollTop:previous?.scrollTop??scrollPositions.current[key]??0;
  if(scroller&&scroller.clientHeight>0)scrollPositions.current[key]=scrollTop;
  const snapshot:ListSnapshot={selected:[...current.selected],selectedActiveId:current.selectedActiveId,collection:current.collection,query:current.query,tag:current.tag,tagQuery:current.tagQuery,scrollTop};
  setState(s=>({...s,lists:{...s.lists,[current.context]:snapshot}}));
 }
 function activateDocumentTab(id:string) { rememberList();patch({active:id});setDrawer(null); }
 function activateListContext(context:ListContext) {
  rememberList();
  pendingListScroll.current={kind:'context',context};
  setState(s=>({...s,...listFields(s.lists[context]??defaultList(context)),context,active:context}));
  setDrawer(null);
 }
 function closeDocumentTab(id:string) {
  openedDocuments.current.delete(id);
  setOpened(s=>s.filter(d=>d.id!==id));
  if(stateRef.current.active===id)activateListContext(stateRef.current.context);
  setState(s=>({...s,open:s.open.filter(openId=>openId!==id)}));
 }
 function chooseCollection(collection:string,context:ListContext='research') {
  rememberList();
  pendingListScroll.current={kind:'collection',context,collection};
  setState(s=>({...s,...listFields(s.lists[context]??defaultList(context)),context,collection,active:context,query:'',tag:''}));
  setDrawer(null);
 }
 useLayoutEffect(()=>{
  const pending=pendingListScroll.current, scroller=listScroller();
  if(!pending||state.active!==pending.context||!scroller||scroller.clientHeight===0)return;
  scroller.scrollTop=pending.kind==='context'?state.lists[pending.context]?.scrollTop??0:scrollPositions.current[`${pending.context}/${pending.collection}`]??0;
  pendingListScroll.current=null;
 },[state]);
 function showInspector() { setInspector(true);setDrawer(narrow?'inspector':null); }
 function closeMenu(returnFocus = true) {
  setMenu(null);
  if(returnFocus)requestAnimationFrame(()=>{if(menuReturnFocus.current?.isConnected)menuReturnFocus.current.focus({preventScroll:true});});
 }
 function openMenu(id:string,x:number,y:number) {
  menuReturnFocus.current=Array.from(scroll.current?.querySelectorAll<HTMLElement>('[data-document-id]')??[]).find(row=>row.dataset.documentId===id)??null;
  patch({selectedActiveId:id});setMenu({id,x,y});
 }
 function menuKeyDown(event:ReactKeyboardEvent<HTMLDivElement>) {
  if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeMenu();return;}
  if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
  event.preventDefault();
  const items=Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
  const current=items.indexOf(document.activeElement as HTMLButtonElement);
  const next=event.key==='Home'?0:event.key==='End'?items.length-1:(current+(event.key==='ArrowDown'?1:-1)+items.length)%items.length;
  items[next]?.focus();
 }
 function toggle(name:string) { setExpanded(s=>s.includes(name)?s.filter(n=>n!==name):[...s,name]); }
 function resize(side:'left'|'right', e:ReactPointerEvent<HTMLDivElement>) {
  e.preventDefault();const start=e.clientX, initial=state[side];const move=(event:PointerEvent)=>patch({[side]:Math.max(side==='left'?190:270,Math.min(side==='left'?360:520,initial+(event.clientX-start)*(side==='left'?1:-1)))}); const end=()=>{window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',end);};window.addEventListener('pointermove',move);window.addEventListener('pointerup',end);
 }
 function addResearch(ids:string[]) {patch({research:[...new Set([...state.research,...ids])]});setNotice(`已加入我的研究（${ids.length} 项）`);setMenu(null);}
 function update(field:keyof PrototypeDocument,value:string) {if(!selected)return;setDocuments(s=>s.map(d=>d.id===selected.id?{...d,[field]:value}:d));setNotice('已保存合成记录');}
 function treeItem(label:string,icon:'library'|'research'|'star'|'folder'|'file'|'trash',level=0,context:ListContext='research',expandable=false) {return <div className={`zp-tree-row ${state.collection===label&&state.context===context?'current':''}`} style={{paddingInlineStart:8+level*19}} role="treeitem" aria-selected={state.collection===label&&state.context===context} aria-expanded={expandable?expanded.includes(label):undefined} key={label}>
  {expandable?<button className="zp-disclosure" aria-label={`${expanded.includes(label)?'折叠':'展开'}${label}`} onClick={()=>toggle(label)}>{expanded.includes(label)?'⌄':'›'}</button>:<span className="zp-disclosure-space"/>}<button className="zp-tree-label" onClick={()=>chooseCollection(label,context)} onContextMenu={e=>{e.preventDefault();setNotice(`${label}：合成集合，可用下方文献右键菜单添加研究资料`);}}><Glyph name={icon}/><span>{label}</span>{label==='全部文献'&&<small>{documents.length}</small>}</button></div>;}
 return <div className="zotero-prototype" data-font={state.font} style={{'--zp-left':`${state.left}px`,'--zp-right':`${state.right}px`} as CSSProperties}>
  <header className="zp-tabs" aria-label="工作标签页"><span className="zp-brand" title="AcademicCloud">AC</span><div className="zp-tab-list" role="tablist">
   {(['library','research'] as const).map((id,i)=><button key={id} role="tab" aria-selected={state.active===id} className={state.active===id?'active':''} onClick={()=>activateListContext(id)}><Glyph name={i?'research':'library'}/><span>{i?'我的研究':'资料库'}</span></button>)}
   {opened.map(d=><div className={`zp-document-tab ${state.active===d.id?'active':''}`} key={d.id}><button role="tab" aria-selected={state.active===d.id} onClick={()=>activateDocumentTab(d.id)}><Glyph name="file"/><span>{d.title}</span></button><button className="zp-close-tab" aria-label={`关闭${d.title}`} onClick={()=>closeDocumentTab(d.id)}>×</button></div>)}
  </div><span className="zp-product-name">AcademicCloud</span></header>
  <div className={`zp-workspace ${['library','research'].includes(state.active)||!opened.some(d=>d.id===state.active)?'':'zp-hidden'}`}>
   {drawer&&<button className="zp-backdrop" aria-label="关闭面板" onClick={()=>setDrawer(null)}/>}
   <aside className={`zp-navigation ${drawer==='navigation'?'open':''}`} aria-label="集合与导航"><div className="zp-nav-tools"><button title="展开研究集合" aria-label="展开研究集合" onClick={()=>setExpanded(['我的研究','帝国与制度','文献与版本'])}><Glyph name="folder"/>＋</button><button className="zp-mobile-close" onClick={()=>setDrawer(null)}>完成</button><span>集合</span></div>
    <div className="zp-tree" role="tree" aria-label="文献集合">
     {treeItem('全部文献','library',0,'library')}{treeItem('待处理','file',1,'library')}
     <div className="zp-tree-divider"/>{treeItem('我的研究','research',0,'research',true)}
     {expanded.includes('我的研究')&&<>{treeItem('帝国与制度','folder',1,'research',true)}{expanded.includes('帝国与制度')&&<>{treeItem('多语种史料','folder',2)}{treeItem('文献与版本','folder',2,'research',true)}{expanded.includes('文献与版本')&&treeItem('版本与校勘','folder',3)}</>}{treeItem('收藏','star',1)}</>}
    </div>
    <section className="zp-tags"><div>标签 <span>{tag&&<button onClick={()=>setTag('')}>清除</button>}</span></div><div className="zp-tag-cloud">{['制度史','多语种史料','文献学','版本研究','欧亚史','档案'].filter(t=>t.includes(tagQuery)).map(t=><button key={t} aria-pressed={tag===t} onClick={()=>setTag(tag===t?'':t)}>{t}</button>)}</div><input aria-label="筛选标签" placeholder="筛选标签" value={tagQuery} onChange={e=>setTagQuery(e.target.value)}/></section>
   </aside><div className="zp-splitter zp-left-splitter" role="separator" aria-label="调整导航宽度" aria-orientation="vertical" tabIndex={0} onPointerDown={e=>resize('left',e)} onKeyDown={e=>{if(e.key==='ArrowRight'||e.key==='ArrowLeft'){e.preventDefault();patch({left:Math.max(190,Math.min(360,state.left+(e.key==='ArrowRight'?10:-10)))});}}}/>
   <main className="zp-catalogue"><div className="zp-catalogue-toolbar"><button className="zp-mobile-navigation" aria-label="打开集合导航" onClick={()=>setDrawer('navigation')}>☰</button><div className="zp-primary-tools"><button title="加入我的研究" aria-label="加入我的研究" disabled={!selectedIds.length} onClick={()=>addResearch(selectedIds)}><Glyph name="research"/>＋</button><button title="打开原文" aria-label="打开选中文献" disabled={!selected||loading} onClick={()=>selected&&void openDocument(selected.id)}><Glyph name="file"/>↗</button><span className="zp-tool-divider"/><button title="收藏所选资料" aria-label="收藏所选资料" disabled={!selectedIds.length} onClick={()=>{patch({favorites:[...new Set([...state.favorites,...selectedIds])]});setNotice('已收藏');}}><Glyph name="star"/></button></div><label className="zp-search"><Glyph name="search"/><input type="search" aria-label="搜索文献" placeholder="所有字段与标签" value={state.query} onChange={e=>patch({query:e.target.value})}/></label><button className="zp-inspector-toggle" aria-label={(narrow?drawer==='inspector':inspector)?'隐藏文献详情':'显示文献详情'} aria-expanded={narrow?drawer==='inspector':inspector} onClick={()=>{if(narrow)setDrawer(s=>s==='inspector'?null:'inspector');else setInspector(s=>!s);}}>▤</button></div>
    <div ref={scroll} className="zp-table-scroll"><DocumentTable documents={visible} selectedIds={selectedIds} activeId={selectedActiveId} onSelect={(ids,activeId)=>patch({selected:ids,selectedActiveId:activeId})} onOpen={id=>void openDocument(id)} onContextMenu={openMenu}/></div>
    <div className="zp-list-status"><span>{selectedIds.length>1?`已选择 ${selectedIds.length} 项`:`${visible.length} 条文献`}</span>{selectedIds.length>1&&<button onClick={()=>addResearch(selectedIds)}>加入我的研究</button>}<span>{tag||state.collection}</span></div>
   </main>
   {(inspector||drawer==='inspector')&&<><div className="zp-splitter zp-right-splitter" role="separator" aria-label="调整详情宽度" aria-orientation="vertical" tabIndex={0} onPointerDown={e=>resize('right',e)} onKeyDown={e=>{if(e.key==='ArrowRight'||e.key==='ArrowLeft'){e.preventDefault();patch({right:Math.max(270,Math.min(520,state.right+(e.key==='ArrowLeft'?10:-10)))});}}}/><aside className={`zp-inspector ${drawer==='inspector'?'open':''}`} aria-label="文献详情">
    <div className="zp-inspector-heading"><strong>{selected?<ScriptText doc={selected}>{selected.title}</ScriptText>:'未选择文献'}</strong><button className="zp-mobile-close" onClick={()=>setDrawer(null)}>完成</button></div>
    <div className="zp-inspector-tabs" role="tablist">{['信息','笔记','附件','引文'].map(s=><button role="tab" aria-selected={section===s} key={s} onClick={()=>setSection(s)}>{s}</button>)}</div>
    <div className="zp-inspector-content">{selected&&<>{section==='信息'?<><div className="zp-field zp-type-field"><label>文献类型</label><select aria-label="文献类型" value={selected.type} onChange={e=>update('type',e.target.value)}>{[...new Set(initialDocuments.map(d=>d.type))].map(t=><option key={t}>{t}</option>)}</select></div>{([['title','题名'],['authors','作者'],['year','年份'],['publisher','出版者'],['language','语言']] as const).map(([field,label])=><div className="zp-field" key={field}><label htmlFor={`meta-${field}`}>{label}</label>{field==='title'||(field==='authors'&&selected.script==='mongolian')?<textarea id={`meta-${field}`} lang={selected.language} dir={selected.script==='arabic'?'rtl':'auto'} data-script={selected.script} value={selected[field]} onChange={e=>update(field,e.target.value)} rows={3}/>:<input id={`meta-${field}`} lang={field==='authors'?selected.language:undefined} value={selected[field]} onChange={e=>update(field,e.target.value)}/>}</div>)}<div className="zp-field"><label>馆藏目录</label><span>AcademicCloud 共享资料库</span></div><div className="zp-field"><label>版本</label><span>原件 · PDF · 16 页</span></div><details open><summary><Glyph name="note"/>摘要</summary><textarea aria-label="摘要" rows={5} value={selected.abstract} onChange={e=>update('abstract',e.target.value)}/></details><details open><summary><Glyph name="tag"/>关键词</summary><div className="zp-inspector-tags">{selected.tags.map(t=><button key={t} onClick={()=>setTag(t)}>{t}</button>)}</div></details><details open><summary><Glyph name="file"/>1 个附件</summary><button className="zp-attachment" onClick={()=>void openDocument(selected.id)}><Glyph name="file"/><span>原始全文 PDF<small>16 页 · 点击阅读</small></span><span>↗</span></button></details></>:section==='附件'?<><button className="zp-attachment" onClick={()=>void openDocument(selected.id)}><Glyph name="file"/><span>原始全文 PDF<small>原件版本 1 · 16 页</small></span></button><p>原件、衍生版本与本地原件关联将在确认设计后整合。</p></>:section==='引文'?<><p className="zp-citation">{selected.authors}：《{selected.title}》，{selected.publisher}，{selected.year||'年份待考'}。</p><button onClick={()=>{void navigator.clipboard.writeText(`${selected.authors}：《${selected.title}》，${selected.year}。`).then(()=>setNotice('已复制合成引文'),()=>setNotice('浏览器未允许复制'));}}>复制引文</button></>:<><p>个人笔记仅属于当前研究空间。</p><button onClick={()=>void openDocument(selected.id)}>打开原文与页码笔记</button></>}</>}</div>
   </aside></>}
  </div>
  {opened.map(d=><div key={d.id} className={`zp-reader-workspace ${state.active===d.id?'':'zp-hidden'}`}><PrototypeReader document={d} page={state.pages[d.id]??1} onPageChange={page=>setState(s=>({...s,pages:{...s.pages,[d.id]:page}}))}/></div>)}
  <footer className="zp-statusbar"><span className="zp-demo-label">设计原型 · 36 条合成资料</span><output aria-live="polite">{notice}</output><label>排版<select aria-label="排版方案" value={state.font} onChange={e=>patch({font:e.target.value as FontScheme})}><option value="system">A · 系统 UI</option><option value="inter">B · Inter + Noto</option><option value="source">C · Source Sans 3 + Noto</option></select></label></footer>
  {menu&&<><button className="zp-menu-backdrop" aria-label="关闭快捷菜单" onClick={()=>closeMenu()}/><div ref={menuElement} className="zp-context-menu" role="menu" aria-label="文献快捷菜单" onKeyDown={menuKeyDown} style={{left:Math.max(0,Math.min(menu.x,innerWidth-220)),top:Math.max(0,Math.min(menu.y,innerHeight-190))}}><button role="menuitem" onClick={()=>{void openDocument(menu.id);closeMenu(false);}}>打开原文 <kbd>Enter</kbd></button><button role="menuitem" onClick={()=>{addResearch([menu.id]);closeMenu();}}>加入我的研究</button><button role="menuitem" onClick={()=>{patch({favorites:[...new Set([...state.favorites,menu.id])]});closeMenu();setNotice('已收藏');}}>收藏</button><button role="menuitem" onClick={()=>{patch({selected:[menu.id],selectedActiveId:menu.id});setSection('信息');showInspector();closeMenu();}}>编辑文献信息</button></div></>}
 </div>;
}
const container = document.getElementById('root');
if(container)createRoot(container).render(<LanguageProvider><App/></LanguageProvider>);
