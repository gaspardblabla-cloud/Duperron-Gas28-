// Swiftalk — FullStack Ultimate v3.5
// New: Swipe-up to send, iOS safe-area composer, subtle Apple-like send animation.
// Keep: strict DM guards, server-side previews, calls dock UI, reactions, 'Nouveaux' tab, robust boot.

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const WebSocket = require('ws');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const sqlite3 = require('sqlite3').verbose();
const cors = require('cors');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: '/ws' });
const PORT = process.env.PORT || 3000;

const UPLOADS = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS)) fs.mkdirSync(UPLOADS, { recursive: true });

// ========== SQLite
const db = new sqlite3.Database(path.join(__dirname, 'swiftalk.db'));
db.serialize(()=>{
  db.run(`CREATE TABLE IF NOT EXISTS users(
    id TEXT PRIMARY KEY,
    pseudo TEXT UNIQUE,
    pass TEXT,
    avatar TEXT,
    status TEXT,
    createdAt INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS threads(
    id TEXT PRIMARY KEY,
    type TEXT, name TEXT, members TEXT, createdAt INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS messages(
    id TEXT PRIMARY KEY,
    threadId TEXT, authorId TEXT, authorPseudo TEXT,
    text TEXT, attachment TEXT,
    createdAt INTEGER, edited INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0,
    reactions TEXT
  )`);
  db.get("SELECT id FROM threads WHERE id='general'", (e,row)=>{
    if(!row) db.run("INSERT INTO threads VALUES (?,?,?,?,?)", ['general','room','Général','[]',Date.now()]);
  });
});

function hash(s){ let h=0; for(let i=0;i<s.length;i++) h=(h*31 + s.charCodeAt(i))>>>0; return h.toString(16); }

app.use(cors());
app.use(express.json({ limit:'30mb' }));
app.use('/uploads', express.static(UPLOADS));

// ========== Upload
const upload = multer({ 
  limits: { fileSize: 50*1024*1024 },
  storage: multer.diskStorage({
    destination: (req,file,cb)=> cb(null, UPLOADS),
    filename: (req,file,cb)=> cb(null, Date.now() + '_' + (file.originalname||'file').replace(/[^a-zA-Z0-9_.-]/g,'_'))
  })
});
app.post('/api/upload', upload.single('file'), (req,res)=>{
  if(!req.file) return res.status(400).json({error:'no file'});
  res.json({ ok:true, url:'/uploads/'+req.file.filename, mime:req.file.mimetype, name:req.file.originalname });
});

// ========== Auth
app.post('/api/register', (req,res)=>{
  const {pseudo,password} = req.body||{};
  if(!pseudo||!password) return res.status(400).json({error:'need pseudo+password'});
  const id = uuidv4();
  db.run("INSERT INTO users VALUES (?,?,?,?,?,?)", [id,pseudo,hash(password),null,'online',Date.now()], (err)=>{
    if(err) return res.status(409).json({error:'exists'});
    res.json({ok:true, user:{id,pseudo,avatar:null,status:'online'}});
  });
});
app.post('/api/login', (req,res)=>{
  const {pseudo,password} = req.body||{};
  db.get("SELECT * FROM users WHERE pseudo=?", [pseudo], (err,row)=>{
    if(!row || row.pass !== hash(password)) return res.status(401).json({error:'invalid'});
    res.json({ok:true, user:{id:row.id,pseudo:row.pseudo,avatar:row.avatar,status:row.status}});
  });
});

// ========== Helpers
function parseMembers(t){ try{ return JSON.parse(t.members||'[]') }catch{ return [] } }
function userCanAccessThread(userId, thread){
  if(thread.type==='dm'){ const m = parseMembers(thread); return m.includes(userId); }
  return true;
}
function listThreadsFor(userId, cb){
  db.all("SELECT id,type,name,members,createdAt FROM threads ORDER BY createdAt DESC", [], (e,rows)=>{
    const allowed = (rows||[]).filter(t=> userCanAccessThread(userId, t));
    let left = allowed.length; if(left===0) return cb([]);
    allowed.forEach(t=>{
      db.get("SELECT text,attachment,createdAt FROM messages WHERE threadId=? AND deleted=0 ORDER BY createdAt DESC LIMIT 1", [t.id], (e2,last)=>{
        t.previewText = last ? (last.text || (last.attachment ? '(pièce jointe)' : '')) : null;
        t.previewAt = last ? last.createdAt : null;
        if(--left===0) cb(allowed);
      });
    });
  });
}

// ========== Threads & Messages
app.post('/api/threads', (req,res)=>{
  const {name, type, members} = req.body||{};
  if(!name) return res.status(400).json({error:'need name'});
  const id = uuidv4();
  db.run("INSERT INTO threads VALUES (?,?,?,?,?)", [id, type||'room', name, JSON.stringify(members||[]), Date.now()], (err)=>{
    if(err) return res.status(500).json({error:'db'});
    res.json({ok:true, thread:{id,name,type: type||'room', members: members||[]} });
  });
});
app.post('/api/threads/dm', (req,res)=>{
  const {meId, otherPseudo} = req.body||{};
  if(!meId || !otherPseudo) return res.status(400).json({error:'need meId+otherPseudo'});
  db.get("SELECT id,pseudo FROM users WHERE pseudo=?", [otherPseudo], (e,u)=>{
    if(!u) return res.status(404).json({error:'user not found'});
    db.all("SELECT * FROM threads WHERE type='dm'", [], (e2,rows)=>{
      const found = (rows||[]).find(t=>{
        const m = parseMembers(t);
        return m.length===2 && ((m[0]===meId && m[1]===u.id) || (m[1]===meId && m[0]===u.id));
      });
      if(found){
        return res.json({ok:true, thread:{id:found.id,name:found.name,type:'dm',members: parseMembers(found)}});
      }
      const id = uuidv4();
      db.run("INSERT INTO threads VALUES (?,?,?,?,?)", [id,'dm', u.pseudo, JSON.stringify([meId, u.id]), Date.now()], (err)=>{
        if(err) return res.status(500).json({error:'db'});
        res.json({ok:true, thread:{id,name:u.pseudo,type:'dm',members:[meId,u.id]}});
      });
    });
  });
});

app.get('/api/search', (req,res)=>{
  const q = String(req.query.q||'').toLowerCase();
  db.all("SELECT * FROM messages WHERE lower(text) LIKE ? AND deleted=0 ORDER BY createdAt DESC LIMIT 200", ['%'+q+'%'], (e,rows)=> res.json({results: rows||[]}) );
});
app.post('/api/msg/edit', (req,res)=>{
  const {msgId, text, userId} = req.body||{};
  db.get("SELECT * FROM messages WHERE id=?", [msgId], (e,row)=>{
    if(!row) return res.status(404).json({error:'not found'});
    if(row.authorId !== userId) return res.status(403).json({error:'not owner'});
    db.run("UPDATE messages SET text=?, edited=1 WHERE id=?", [text, msgId], (err)=> res.json({ok:true}) );
  });
});
app.post('/api/msg/delete', (req,res)=>{
  const {msgId, userId} = req.body||{};
  db.get("SELECT * FROM messages WHERE id=?", [msgId], (e,row)=>{
    if(!row) return res.status(404).json({error:'not found'});
    if(row.authorId !== userId) return res.status(403).json({error:'not owner'});
    db.run("UPDATE messages SET deleted=1 WHERE id=?", [msgId], (err)=> res.json({ok:true}) );
  });
});

// ========== WebSocket realtime
const clients = new Map(); // ws -> {userId,pseudo,threadId}
function send(ws,o){ try{ ws.send(JSON.stringify(o)) }catch(e){} }
function sendThreadsFor(ws, userId){ listThreadsFor(userId, rows=> send(ws,{type:'THREADS',threads:rows})) }
function broadcastThread(threadId, payload){
  for(const [sock, st] of clients.entries()){
    if(st.threadId === threadId && sock.readyState === WebSocket.OPEN){
      send(sock, payload);
    }
  }
}

wss.on('connection', ws => {
  clients.set(ws, {userId:null,pseudo:null,threadId:null});

  ws.on('message', raw => {
    let msg; try{ msg=JSON.parse(raw) }catch{ return }
    const st = clients.get(ws) || {};

    if(msg.type==='AUTH'){
      st.userId = msg.userId||null;
      st.pseudo = msg.pseudo||'•';
      st.threadId = null;
      clients.set(ws, st);
      sendThreadsFor(ws, st.userId);
      return;
    }
    if(msg.type==='GET_THREADS'){
      if(!st.userId) return;
      sendThreadsFor(ws, st.userId);
      return;
    }
    if(msg.type==='JOIN'){
      const threadId = msg.threadId;
      if(!threadId) return;
      db.get("SELECT * FROM threads WHERE id=?", [threadId], (e,t)=>{
        if(!t) return;
        if(!userCanAccessThread(st.userId, t)) return;
        st.threadId = threadId;
        clients.set(ws, st);
        db.all("SELECT * FROM messages WHERE threadId=? AND deleted=0 ORDER BY createdAt ASC", [st.threadId], (e,rows)=> send(ws,{type:'HISTORY',threadId:st.threadId,history:rows||[]}) );
      });
      return;
    }
    if(msg.type==='MESSAGE'){
      const threadId = msg.threadId || st.threadId;
      if(!threadId) return;
      db.get("SELECT * FROM threads WHERE id=?", [threadId], (e,t)=>{
        if(!t) return;
        if(!userCanAccessThread(st.userId, t)) return;
        const m = {
          id: uuidv4(),
          threadId,
          authorId: st.userId,
          authorPseudo: st.pseudo || '•',
          text: String(msg.text||'').slice(0,2000),
          attachment: msg.attachment ? JSON.stringify(msg.attachment) : null,
          createdAt: Date.now(),
          edited: 0,
          deleted: 0,
          reactions: JSON.stringify({})
        };
        if(!m.text && !m.attachment) return;
        db.run("INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?)",
          [m.id,m.threadId,m.authorId,m.authorPseudo,m.text,m.attachment,m.createdAt,m.edited,m.deleted,m.reactions],
          (err)=>{
            if(err) return;
            broadcastThread(m.threadId, {type:'MESSAGE',message:m});
          });
      });
      return;
    }
    if(msg.type==='REACTION'){
      db.get("SELECT * FROM messages WHERE id=?", [msg.msgId], (e,row)=>{
        if(!row) return;
        db.get("SELECT * FROM threads WHERE id=?", [row.threadId], (e2,t)=>{
          if(!t) return;
          if(!userCanAccessThread(st.userId, t)) return;
          let reactions={}; try{ reactions=JSON.parse(row.reactions||'{}') }catch{ reactions={} }
          reactions[msg.reaction] = (reactions[msg.reaction]||0)+1;
          db.run("UPDATE messages SET reactions=? WHERE id=?", [JSON.stringify(reactions), msg.msgId], (err)=>{
            broadcastThread(row.threadId, {type:'REACTION', msgId: msg.msgId, reactions});
          });
        });
      });
      return;
    }
    if(msg.type==='SIGNAL'){
      for(const [sock, st2] of clients.entries()){
        if(st2.userId === msg.to && sock.readyState === WebSocket.OPEN){
          send(sock, {type:'SIGNAL', from: st.userId, data: msg.data});
        }
      }
      return;
    }
  });

  ws.on('close', ()=> clients.delete(ws));
});

// ========== App shell + /app.js
app.get('/', (req,res)=>{
  res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Swiftalk</title><div id="root"></div><script src="/app.js"></script>`);
});

app.get('/app.js', (req,res)=>{
  res.type('application/javascript').send(`(function(){
  // Utilities
  function el(tag, props){ var n=document.createElement(tag); props=props||{}; for(var k in props){ if(k==='class') n.className=props[k]; else if(k==='text') n.textContent=props[k]; else if(k==='html') n.innerHTML=props[k]; else if(k==='style'){ for(var s in props.style){ n.style[s]=props.style[s]; } } else n.setAttribute(k, props[k]); } for(var i=2;i<arguments.length;i++){ var c=arguments[i]; if(c) n.appendChild(c);} return n; }
  function fmt(ts){ var d=new Date(ts); return d.toLocaleTimeString(); }
  function qs(sel,root){ return (root||document).querySelector(sel); }

  // Styles (safe-area, animation, composer grid)
  var css = el('style',{html:
  ':root{--bg:#0b1126;--panel:#0f1634;--panel2:#0b1130;--ink:#eaf0ff;--muted:#95a6d6;--border:rgba(255,255,255,.08);--accent:#5a8bff;--me:#1a73e8;--you:#2b2f53;--red:#ff4d4f}'+
  ':root[data-theme=light]{--bg:#f7f9ff;--panel:#ffffff;--panel2:#eef2ff;--ink:#0b1030;--muted:#556389;--border:rgba(0,0,0,.08);--accent:#235dff;--me:#1a73e8;--you:#eef2ff}'+
  '*{box-sizing:border-box}html,body{height:100%}body{margin:0;background:var(--bg);color:var(--ink);font:15px -apple-system,Segoe UI,Roboto,Helvetica,Arial}'+
  '#app{display:flex;height:100vh;overflow:hidden}'+
  '.sidebar{width:340px;max-width:88vw;background:linear-gradient(180deg,var(--panel),var(--panel2));border-right:1px solid var(--border);display:flex;flex-direction:column}'+
  '.profile{display:flex;gap:10px;align-items:center;padding:12px;border-bottom:1px solid var(--border)}'+
  '.profile .avatar{width:42px;height:42px;border-radius:50%;background:rgba(255,255,255,.08);display:grid;place-items:center;font-weight:800}'+
  '.profile .meta{display:flex;flex-direction:column;font-size:12px;color:var(--muted)}'+
  '.search{padding:10px 12px}'+
  '.search input{width:100%;padding:10px 12px;border:1px solid var(--border);border-radius:12px;background:transparent;color:inherit}'+
  '.tabs{display:flex;gap:8px;padding:10px 12px}'+
  '.tab{padding:8px 10px;border:1px solid var(--border);border-radius:10px;background:rgba(255,255,255,.04);cursor:pointer}'+
  '.tab.active{outline:2px solid var(--accent)}'+
  '.list{list-style:none;margin:0;padding:6px 8px;overflow:auto;flex:1}'+
  '.item{position:relative;display:flex;gap:10px;align-items:center;padding:10px;border-radius:12px;cursor:pointer}'+
  '.item:hover{background:rgba(255,255,255,.04)}'+
  '.item .dot{margin-left:auto;width:9px;height:9px;border-radius:50%;background:var(--red);display:none}'+
  '.menu-actions{padding:10px 12px;border-top:1px solid var(--border);display:grid;gap:8px}'+
  '.btn{padding:10px;border:1px solid var(--border);border-radius:12px;background:rgba(255,255,255,.05);color:var(--ink);cursor:pointer;text-align:left}'+
  '.chat{flex:1;display:flex;flex-direction:column;position:relative}'+
  '.top{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-bottom:1px solid var(--border);background:linear-gradient(180deg,var(--panel),var(--panel2))}'+
  '.actions{display:flex;gap:8px}'+
  '.messages{flex:1;overflow:auto;padding:18px;display:flex;flex-direction:column;gap:10px;scroll-padding-bottom:100px}'+
  '.msg{max-width:72%;padding:10px 14px;border-radius:16px;word-wrap:break-word;position:relative;transform-origin:90% 90%}'+
  '.msg.me{align-self:flex-end;background:var(--me);color:#fff}'+
  '.msg.you{align-self:flex-start;background:var(--you);color:#fff}'+
  '.msg.pop{animation:pop-in .18s ease-out}'+
  '@keyframes pop-in{0%{transform:translateY(8px) scale(.98); opacity:.0} 100%{transform:translateY(0) scale(1); opacity:1}}'+
  '.meta{font-size:11px;opacity:.75;margin-top:6px}'+
  '.reacts{display:flex;gap:6px;margin-top:6px;font-size:14px;flex-wrap:wrap}'+
  '.menu{position:absolute;right:0;top:0;background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:6px;display:none;z-index:5}'+
  '.menu button{display:block;width:100%;text-align:left;padding:6px 10px;border:none;background:transparent;color:inherit;cursor:pointer}'+
  /* Composer with safe-area */+
  '.composer{display:grid;grid-template-columns:auto 1fr auto;gap:10px;align-items:center;padding:10px; padding-bottom:calc(10px + env(safe-area-inset-bottom)); border-top:1px solid var(--border); background:linear-gradient(180deg,var(--panel),var(--panel2)); position:relative}'+
  '.tools{display:flex;gap:8px;align-items:center}'+
  '.input{width:100%;padding:12px 14px;border-radius:20px;border:1px solid var(--border);background:transparent;color:inherit}'+
  '.ghost{background:rgba(255,255,255,.06);border:1px solid var(--border);border-radius:12px;padding:10px 12px;color:var(--ink);cursor:pointer}'+
  '.primary{background:linear-gradient(180deg,#6aa2ff,#4b86ff);color:white;border:none;border-radius:12px;padding:10px 16px;font-weight:900;cursor:pointer}'+
  '@media (max-width: 640px){ .composer{grid-template-columns:1fr auto; grid-template-areas:\"input send\"; } .tools{position:absolute;left:10px;bottom:calc(62px + env(safe-area-inset-bottom)); background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:8px;z-index:3} .input{grid-area:input} .send{grid-area:send} .primary{border-radius:30px;padding:12px 14px} }'+
  '#callDock{position:absolute;right:12px;bottom:calc(72px + env(safe-area-inset-bottom));display:flex;gap:10px;z-index:3}'+
  '#callDock video{max-width:200px;border:1px solid var(--border);border-radius:10px}'
  });
  document.head.appendChild(css);

  // Layout
  var root = document.getElementById('root'); if(!root){ root=document.createElement('div'); root.id='root'; document.body.appendChild(root); }
  var appc = document.createElement('div'); appc.id='app'; root.appendChild(appc);

  // Sidebar
  var sidebar = el('aside',{class:'sidebar'});
  var profile = el('div',{class:'profile'});
  var avatar = el('div',{class:'avatar',id:'avatar'}, el('span',{text:'🙂'}));
  var meta = el('div',{class:'meta'});
  var pseudoEl = el('div',{id:'mePseudo',text:'—'});
  var idEl = el('div',{id:'meId',text:'ID: —'});
  meta.appendChild(pseudoEl); meta.appendChild(idEl);
  profile.appendChild(avatar); profile.appendChild(meta);

  var searchWrap = el('div',{class:'search'});
  var searchInput = el('input',{placeholder:'Rechercher des messages…',id:'searchInput'});
  searchWrap.appendChild(searchInput);

  var tabs = el('div',{class:'tabs'});
  var tabRooms = el('button',{class:'tab',text:'Salons'});
  var tabDMs   = el('button',{class:'tab',text:'DMs'});
  var tabNew   = el('button',{class:'tab',text:'Nouveaux'});
  tabs.appendChild(tabRooms); tabs.appendChild(tabDMs); tabs.appendChild(tabNew);

  var listRooms = el('ul',{class:'list'});
  var listDMs   = el('ul',{class:'list', style:'display:none'});
  var listNew   = el('ul',{class:'list', style:'display:none'});

  var actionsBox = el('div',{class:'menu-actions'});
  var btnNewRoom = el('button',{class:'btn',text:'Nouveau salon'});
  var btnNewDM   = el('button',{class:'btn',text:'Nouveau DM'});
  var btnTheme   = el('button',{class:'btn',text:'Clair/Sombre'});
  var btnLogout  = el('button',{class:'btn',text:'Déconnexion'});
  actionsBox.appendChild(btnNewRoom); actionsBox.appendChild(btnNewDM); actionsBox.appendChild(btnTheme); actionsBox.appendChild(btnLogout);

  sidebar.appendChild(profile); sidebar.appendChild(searchWrap); sidebar.appendChild(tabs); sidebar.appendChild(listRooms); sidebar.appendChild(listDMs); sidebar.appendChild(listNew); sidebar.appendChild(actionsBox);

  // Chat
  var chat = el('main',{class:'chat'});
  var top  = el('div',{class:'top'});
  var title = el('div',{id:'chatTitle',text:'—'});
  var actions = el('div',{class:'actions'});
  var callBtn = el('button',{class:'ghost',text:'📞'});
  var videoBtn= el('button',{class:'ghost',text:'🎥'});
  var hangBtn = el('button',{class:'ghost',text:'⛔'});
  var settingsBtn = el('button',{class:'ghost',text:'⚙'});
  actions.appendChild(callBtn); actions.appendChild(videoBtn); actions.appendChild(hangBtn); actions.appendChild(settingsBtn);
  top.appendChild(title); top.appendChild(actions);

  var messages = el('section',{class:'messages',id:'messages'});
  var callDock = el('div',{id:'callDock'});

  // Composer
  var composer = el('footer',{class:'composer'});
  var tools = el('div',{class:'tools'});
  var attachInput = el('input',{type:'file',accept:'image/*,video/*,audio/*,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document',style:'display:none'});
  var camInput    = el('input',{type:'file',accept:'image/*,video/*',style:'display:none', capture:'environment'});
  var attachBtn   = el('button',{class:'ghost',text:'📎'});
  var camBtn      = el('button',{class:'ghost',text:'📷'});
  var micBtn      = el('button',{class:'ghost',text:'🎤'});
  var emojiBtn    = el('button',{class:'ghost',text:'😃'});
  tools.appendChild(attachInput); tools.appendChild(camInput); tools.appendChild(attachBtn); tools.appendChild(camBtn); tools.appendChild(micBtn); tools.appendChild(emojiBtn);

  var input = el('input',{class:'input',id:'msgInput',placeholder:'Message…'});
  var sendBtn = el('button',{class:'primary send',text:'Envoyer',style:'min-width:92px'});

  composer.appendChild(tools); composer.appendChild(input); composer.appendChild(sendBtn);

  chat.appendChild(top); chat.appendChild(messages); chat.appendChild(callDock); chat.appendChild(composer);

  appc.appendChild(sidebar); appc.appendChild(chat);

  // ----- State
  var user=null, ws=null, current=null, threads={}, unread={}, pc=null, localStream=null;
  var msgIndex = {};

  // Theme
  if(localStorage.getItem('swiftalk.theme')==='light'){ document.documentElement.setAttribute('data-theme','light'); }
  btnTheme.onclick = function(){ var cur=document.documentElement.getAttribute('data-theme'); if(cur==='light'){ document.documentElement.removeAttribute('data-theme'); localStorage.setItem('swiftalk.theme','dark'); } else { document.documentElement.setAttribute('data-theme','light'); localStorage.setItem('swiftalk.theme','light'); } };

  // Tabs
  function showRooms(){ listRooms.style.display='block'; listDMs.style.display='none'; listNew.style.display='none'; tabRooms.classList.add('active'); tabDMs.classList.remove('active'); tabNew.classList.remove('active'); }
  function showDMs(){ listRooms.style.display='none'; listDMs.style.display='block'; listNew.style.display='none'; tabDMs.classList.add('active'); tabRooms.classList.remove('active'); tabNew.classList.remove('active'); }
  function showNew(){ listRooms.style.display='none'; listDMs.style.display='none'; listNew.style.display='block'; tabNew.classList.add('active'); tabRooms.classList.remove('active'); tabDMs.classList.remove('active'); }
  tabRooms.onclick=showRooms; tabDMs.onclick=showDMs; tabNew.onclick=showNew; showRooms();

  // Render helpers
  function itemThread(t){
    var prev = t.previewText || (t.type||'room');
    var li = el('li',{class:'item',id:'thread-'+t.id});
    li.innerHTML = '<div style="width:36px;height:36px;border-radius:10px;background:rgba(255,255,255,.06);display:grid;place-items:center;font-weight:800">'+(t.name?t.name[0].toUpperCase():'#')+'</div><div><div style="font-weight:800">'+(t.name||'Sans nom')+'</div><div style="opacity:.7;font-size:12px">'+prev+'</div></div>';
    var dot = el('div',{class:'dot',id:'dot-'+t.id}); li.appendChild(dot);
    if(unread[t.id]>0) dot.style.display='block';
    li.onclick = function(){ join(t.id); };
    return li;
  }
  function renderThreads(list){
    listRooms.innerHTML=''; listDMs.innerHTML=''; listNew.innerHTML=''; threads={};
    for(var i=0;i<list.length;i++){ threads[list[i].id]=list[i]; }
    list.filter(function(t){ return t.type!=='dm'; }).forEach(function(t){ listRooms.appendChild(itemThread(t)); });
    list.filter(function(t){ return t.type==='dm' && t.previewAt; }).forEach(function(t){ listDMs.appendChild(itemThread(t)); });
    Object.keys(unread).forEach(function(id){ if(unread[id]>0 && threads[id]) listNew.appendChild(itemThread(threads[id])); });
  }

  function ensureReacts(elm, reactions){
    var bar = elm.querySelector('.reacts');
    if(!bar){ bar = el('div',{class:'reacts'}); elm.appendChild(bar); }
    bar.innerHTML='';
    Object.keys(reactions||{}).forEach(function(k){
      var v = reactions[k];
      var chip = el('button',{class:'ghost',text: k+' '+v});
      chip.onclick = function(ev){ ev.stopPropagation(); var mid = elm.id.replace('msg-',''); if(ws) ws.send(JSON.stringify({type:'REACTION', msgId: mid, reaction:k})); };
      bar.appendChild(chip);
    });
    ['❤️','👍','😂','😮'].forEach(function(r){
      var plus = el('button',{class:'ghost',text:r});
      plus.onclick = function(ev){ ev.stopPropagation(); var mid = elm.id.replace('msg-',''); if(ws) ws.send(JSON.stringify({type:'REACTION', msgId: mid, reaction:r})); };
      bar.appendChild(plus);
    });
  }
  function ctxMenuFor(messageEl, m){
    var menu = el('div',{class:'menu'});
    var b1 = el('button',{text:'Éditer'});
    var b2 = el('button',{text:'Supprimer'});
    menu.appendChild(b1); menu.appendChild(b2);
    messageEl.appendChild(menu);
    messageEl.oncontextmenu = function(e){ e.preventDefault(); menu.style.display='block'; };
    messageEl.onclick = function(){ menu.style.display='none'; };
    b1.onclick = async function(){
      var txt = prompt('Nouveau texte ?', m.text||''); if(txt==null) return;
      var r = await fetch('/api/msg/edit',{method:'POST',headers:{'Content-Type':'application/json'},body: JSON.stringify({msgId:m.id,text:txt,userId:user.id})}).then(r=>r.json());
      if(r.ok){ m.text = txt; var body = qs('#msg-'+m.id+' .body'); if(body) body.textContent = txt; var meta = qs('#msg-'+m.id+' .meta'); if(meta) meta.textContent = fmt(m.createdAt)+' • modifié'; }
    };
    b2.onclick = async function(){
      var r = await fetch('/api/msg/delete',{method:'POST',headers:{'Content-Type':'application/json'},body: JSON.stringify({msgId:m.id,userId:user.id})}).then(r=>r.json());
      if(r.ok){ var d = qs('#msg-'+m.id); if(d) d.remove(); }
    };
  }
  function renderMessage(m){
    if(m.deleted) return;
    var d = el('div',{class:'msg '+((user && m.authorId===user.id)?'me pop':'you'), id:'msg-'+m.id});
    var who = el('div',{style:'font-weight:800', text: m.authorPseudo||'•'});
    var body = el('div',{class:'body'}); if(m.text) body.textContent = m.text;
    d.appendChild(who); d.appendChild(body);
    if(m.attachment){
      try{
        var att = (typeof m.attachment==='string') ? JSON.parse(m.attachment) : m.attachment;
        if(att && att.url){
          if(att.mime && att.mime.indexOf('image/')===0){ var img=document.createElement('img'); img.src=att.url; img.style.maxWidth='280px'; d.appendChild(img); }
          else if(att.mime && att.mime.indexOf('video/')===0){ var v=document.createElement('video'); v.src=att.url; v.controls=true; v.style.maxWidth='320px'; d.appendChild(v); }
          else if(att.mime && att.mime.indexOf('audio/')===0){ var a=document.createElement('audio'); a.src=att.url; a.controls=true; d.appendChild(a); }
          else { var link=document.createElement('a'); link.href=att.url; link.target='_blank'; link.textContent=att.name||att.url; d.appendChild(link); }
        }
      }catch(e){}
    }
    var meta = el('div',{class:'meta',text: fmt(m.createdAt) + (m.edited?' • modifié':'')}); d.appendChild(meta);
    try{ ensureReacts(d, JSON.parse(m.reactions||'{}')); }catch(e){}
    if(user && m.authorId===user.id) ctxMenuFor(d, m);
    messages.appendChild(d);
    messages.scrollTop = messages.scrollHeight;
    msgIndex[m.id] = {node: d, data: m};
  }
  function join(id){
    current=id; title.textContent=(threads[id]&&threads[id].name)||id; messages.innerHTML='';
    if(ws) ws.send(JSON.stringify({type:'JOIN', threadId:id}));
    var dot=document.getElementById('dot-'+id); if(dot) dot.style.display='none';
    unread[id]=0; renderThreads(Object.values(threads));
  }

  // Uploads
  async function uploadFile(file){
    var fd=new FormData(); fd.append('file', file);
    var r = await fetch('/api/upload',{method:'POST', body: fd}).then(r=>r.json());
    if(r.ok) return {url:r.url,mime:r.mime,name:r.name};
    return null;
  }
  attachBtn.onclick = function(){ attachInput.click(); };
  camBtn.onclick    = function(){ camInput.click(); };
  attachInput.onchange = async function(){ if(this.files && this.files[0]){ var up=await uploadFile(this.files[0]); if(up && ws && current) ws.send(JSON.stringify({type:'MESSAGE',threadId:current,text:'',attachment:up})); this.value=''; } };
  camInput.onchange    = async function(){ if(this.files && this.files[0]){ var up=await uploadFile(this.files[0]); if(up && ws && current) ws.send(JSON.stringify({type:'MESSAGE',threadId:current,text:'',attachment:up})); this.value=''; } };

  // Vocaux
  var recording=false, mediaRecorder=null, chunks=[];
  micBtn.onclick = async function(){
    try{
      if(!recording){
        var stream = await navigator.mediaDevices.getUserMedia({audio:true});
        mediaRecorder = new MediaRecorder(stream);
        chunks = [];
        mediaRecorder.ondataavailable = function(e){ if(e.data.size) chunks.push(e.data); };
        mediaRecorder.onstop = async function(){
          var blob = new Blob(chunks,{type:'audio/webm'});
          var file = new File([blob],'vocal.webm',{type:'audio/webm'});
          var up = await uploadFile(file);
          if(up && ws && current) ws.send(JSON.stringify({type:'MESSAGE',threadId:current,text:'',attachment:up}));
        };
        mediaRecorder.start(); recording=true; micBtn.textContent='■';
      } else { mediaRecorder.stop(); recording=false; micBtn.textContent='🎤'; }
    }catch(e){ alert('Micro non autorisé'); }
  };

  // Emoji natif
  emojiBtn.onclick = function(){ input.focus(); };

  // Send helpers
  function doSend(){
    var text=input.value.trim();
    if(!text || !ws || !current) return;
    ws.send(JSON.stringify({type:'MESSAGE',threadId:current,text:text}));
    input.value='';
  }
  input.addEventListener('keydown', function(e){ if(e.key==='Enter' && !e.shiftKey){ e.preventDefault(); doSend(); } });
  sendBtn.onclick = doSend;

  // Swipe-up to send (mobile gesture)
  var touchStartY=null, touchStartX=null, gestureArmed=false;
  input.addEventListener('touchstart', function(e){
    if(!e.changedTouches || !e.changedTouches[0]) return;
    touchStartY = e.changedTouches[0].clientY;
    touchStartX = e.changedTouches[0].clientX;
    gestureArmed = input.value.trim().length>0;
  }, {passive:true});
  input.addEventListener('touchmove', function(e){
    // can add visual hint if needed
  }, {passive:true});
  input.addEventListener('touchend', function(e){
    if(!gestureArmed || !e.changedTouches || !e.changedTouches[0]){ touchStartY=null; gestureArmed=false; return; }
    var dy = touchStartY - e.changedTouches[0].clientY;
    var dx = Math.abs(touchStartX - e.changedTouches[0].clientX);
    if(dy > 60 && dx < 80){ // upward swipe
      doSend();
    }
    touchStartY=null; gestureArmed=false;
  });

  // Search overlay
  var searchTimer=null;
  var results = (function(){ var d=document.createElement('div'); d.style.position='absolute'; d.style.left='340px'; d.style.right='0'; d.style.top='60px'; d.style.bottom='60px'; d.style.overflow='auto'; d.style.display='none'; d.style.background='rgba(20,25,45,.96)'; d.style.padding='12px'; d.style.zIndex='4'; chat.appendChild(d); return d; })();
  searchInput.oninput = function(){
    var q = this.value.trim();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async function(){
      if(!q){ results.style.display='none'; return; }
      var r = await fetch('/api/search?q='+encodeURIComponent(q)).then(r=>r.json());
      results.innerHTML=''; (r.results||[]).forEach(function(m){
        var item = el('div',{class:'item'});
        item.innerHTML = '<div><strong>'+ (m.authorPseudo||'•') +'</strong> — '+ (m.text||'(pièce jointe)') +'</div><div class="meta">'+ new Date(m.createdAt).toLocaleString() +' • '+ m.threadId +'</div>';
        item.onclick = function(){ results.style.display='none'; join(m.threadId); };
        results.appendChild(item);
      });
      results.style.display='block';
    }, 140);
  };

  // Calls
  function mountCallVideo(id, stream, muted){
    var v = document.getElementById(id); if(!v){ v = document.createElement('video'); v.id=id; v.autoplay=true; v.playsInline=true; v.muted=!!muted; callDock.appendChild(v); }
    v.srcObject = stream; return v;
  }
  function endCall(){
    if(localStream){ localStream.getTracks().forEach(function(t){ t.stop(); }); localStream=null; }
    if(pc){ try{ pc.getSenders().forEach(function(s){ if(s.track) s.track.stop(); }); pc.close(); }catch(e){} pc=null; }
    callDock.innerHTML='';
  }
  var pc=null;
  async function initPeer(video){
    pc = new RTCPeerConnection();
    pc.onicecandidate = function(e){ if(e.candidate && ws) ws.send(JSON.stringify({type:'SIGNAL', to: window._callTo, data:{candidate:e.candidate}})); };
    pc.ontrack = function(ev){ mountCallVideo('remote', ev.streams[0], false); };
    localStream = await navigator.mediaDevices.getUserMedia({audio:true, video: !!video});
    localStream.getTracks().forEach(function(t){ pc.addTrack(t, localStream); });
    mountCallVideo('self', localStream, true);
  }
  hangBtn.onclick = endCall;
  callBtn.onclick = async function(){
    if(!(threads[current] && threads[current].type==='dm')) return alert('Appels depuis un DM uniquement');
    var otherId = (threads[current].members||[]).find(function(x){ return x!==user.id; });
    if(!otherId) return alert('Destinataire introuvable');
    window._callTo = otherId;
    await initPeer(false);
    var offer = await pc.createOffer(); await pc.setLocalDescription(offer);
    if(ws) ws.send(JSON.stringify({type:'SIGNAL', to: otherId, data:{offer:offer}}));
  };
  videoBtn.onclick = async function(){
    if(!(threads[current] && threads[current].type==='dm')) return alert('Appels depuis un DM uniquement');
    var otherId = (threads[current].members||[]).find(function(x){ return x!==user.id; });
    if(!otherId) return alert('Destinataire introuvable');
    window._callTo = otherId;
    await initPeer(true);
    var offer = await pc.createOffer(); await pc.setLocalDescription(offer);
    if(ws) ws.send(JSON.stringify({type:'SIGNAL', to: otherId, data:{offer:offer}}));
  };

  // Auth + WS
  async function start(){
    var login = confirm('OK = Connexion, Annuler = Création');
    var pseudo = prompt('Pseudo ?'); if(!pseudo) return start();
    var pass = prompt('Mot de passe ?'); if(!pass) return start();
    if(login){
      var r = await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body: JSON.stringify({pseudo: pseudo, password: pass})}).then(r=>r.json());
      if(!r.ok){ alert(r.error||'Erreur'); return start(); } user = r.user;
    } else {
      var r2 = await fetch('/api/register',{method:'POST',headers:{'Content-Type':'application/json'},body: JSON.stringify({pseudo: pseudo, password: pass})}).then(r=>r.json());
      if(!r2.ok){ alert(r2.error||'Erreur'); return start(); } user = r2.user;
    }
    pseudoEl.textContent = user.pseudo; idEl.textContent = 'ID: '+user.id;

    ws = new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws');
    ws.onopen = function(){ ws.send(JSON.stringify({type:'AUTH', userId:user.id, pseudo:user.pseudo})); };
    ws.onmessage = async function(e){
      var msg = JSON.parse(e.data);
      if(msg.type==='THREADS'){
        (msg.threads||[]).forEach(function(t){ try{ t.members = Array.isArray(t.members)?t.members:JSON.parse(t.members||'[]'); }catch(e){ t.members=[]; } });
        renderThreads(msg.threads||[]);
        if(!current){
          var general = (msg.threads||[]).find(function(t){ return t.id==='general'; }) || (msg.threads||[]).find(function(t){ return t.type!=='dm'; });
          if(general) join(general.id);
        }
      }
      if(msg.type==='HISTORY'){ messages.innerHTML=''; (msg.history||[]).forEach(renderMessage); }
      if(msg.type==='MESSAGE'){
        if(threads[msg.message.threadId]){ threads[msg.message.threadId].previewText = msg.message.text || '(pièce jointe)'; }
        if(msg.message.threadId===current) renderMessage(msg.message);
        else { unread[msg.message.threadId]=(unread[msg.message.threadId]||0)+1; var d=document.getElementById('dot-'+msg.message.threadId); if(d) d.style.display='block'; }
        renderThreads(Object.values(threads));
      }
      if(msg.type==='REACTION'){
        var info = msgIndex[msg.msgId]; if(info){
          var node = info.node;
          var bar = node.querySelector('.reacts'); if(!bar){ bar = document.createElement('div'); bar.className='reacts'; node.appendChild(bar); }
          bar.innerHTML='';
          Object.keys(msg.reactions||{}).forEach(function(k){ var chip=document.createElement('button'); chip.className='ghost'; chip.textContent=k+' '+msg.reactions[k]; chip.onclick=function(){ ws && ws.send(JSON.stringify({type:'REACTION', msgId: info.data.id, reaction:k})); }; bar.appendChild(chip); });
          ['❤️','👍','😂','😮'].forEach(function(r){ var plus=document.createElement('button'); plus.className='ghost'; plus.textContent=r; plus.onclick=function(){ ws && ws.send(JSON.stringify({type:'REACTION', msgId: info.data.id, reaction:r})); }; bar.appendChild(plus); });
        }
      }
      if(msg.type==='SIGNAL'){
        if(!pc){ var isVideo = !!(msg.data.offer && msg.data.offer.sdp && msg.data.offer.indexOf('m=video')>=0); await initPeer(isVideo); }
        if(msg.data.offer){ await pc.setRemoteDescription(new RTCSessionDescription(msg.data.offer)); var ans=await pc.createAnswer(); await pc.setLocalDescription(ans); ws.send(JSON.stringify({type:'SIGNAL', to: msg.from, data:{answer:ans}})); }
        if(msg.data.answer){ await pc.setRemoteDescription(new RTCSessionDescription(msg.data.answer)); }
        if(msg.data.candidate){ try{ await pc.addIceCandidate(new RTCIceCandidate(msg.data.candidate)); }catch(e){} }
      }
    };
  }
  start();
})();`);
});

// fallback
app.use((req,res)=> res.redirect('/'));

server.listen(PORT, ()=> console.log('Swiftalk — FullStack Ultimate v3.5 running at http://localhost:'+PORT) );
