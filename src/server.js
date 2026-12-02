import express from 'express';
import helmet from 'helmet';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';

const admin=process.env.ADMIN_TOKEN, ingest=process.env.INGEST_TOKEN;
if(!admin||!ingest||admin.length<24||ingest.length<24||admin===ingest) throw Error('Set two distinct 24+ character tokens');
const dbPath=process.env.DATABASE_PATH||'./data/usage.db';
mkdirSync(dirname(dbPath),{recursive:true});
const db=new Database(dbPath);db.pragma('foreign_keys = ON');db.pragma('journal_mode = WAL');
db.exec(`CREATE TABLE IF NOT EXISTS accounts(
 id TEXT PRIMARY KEY, provider TEXT NOT NULL, email TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
 plan TEXT NOT NULL DEFAULT '', monthly_brl REAL NOT NULL DEFAULT 0, UNIQUE(provider,email));
CREATE TABLE IF NOT EXISTS readings(
 id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 at TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, session_used REAL, weekly_used REAL,
 session_reset TEXT, weekly_reset TEXT, error_code TEXT);
CREATE INDEX IF NOT EXISTS readings_account ON readings(account_id,id DESC);
CREATE TABLE IF NOT EXISTS alerts(key TEXT PRIMARY KEY, sent_at TEXT NOT NULL);`);
const app=express();app.use(helmet());app.use(express.json({limit:'16kb'}));
function safeEqual(a,b){if(typeof a!=='string')return false;const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y)}
function auth(key){return(req,res,next)=>safeEqual(req.get('authorization')?.replace(/^Bearer /i,''),key)?next():res.status(401).json({error:'unauthorized'})}
const account=z.object({provider:z.enum(['claude','codex','openrouter']),email:z.string().email().max(254),label:z.string().max(80).default(''),plan:z.string().max(80).default(''),monthly_brl:z.number().min(0).max(100000).default(0)}).strict();
const reading=z.object({account_id:z.string().uuid(),status:z.enum(['ok','stale','auth_error','rate_limited','error']),source:z.string().min(2).max(80),session_used:z.number().min(0).max(100).nullable().default(null),weekly_used:z.number().min(0).max(100).nullable().default(null),session_reset:z.string().datetime({offset:true}).nullable().default(null),weekly_reset:z.string().datetime({offset:true}).nullable().default(null),error_code:z.string().max(120).nullable().default(null)}).strict();
app.get('/healthz',(_,res)=>res.json({ok:true}));
app.get('/',(_,res)=>res.sendFile('index.html',{root:'public'}));
app.get('/api/accounts',auth(admin),(_,res)=>res.json(db.prepare(`SELECT a.*,r.at,r.status,r.source,r.session_used,r.weekly_used,r.session_reset,r.weekly_reset FROM accounts a LEFT JOIN readings r ON r.id=(SELECT id FROM readings WHERE account_id=a.id ORDER BY id DESC LIMIT 1) ORDER BY provider,email`).all()));
app.post('/api/accounts',auth(admin),(req,res)=>{const p=account.safeParse(req.body);if(!p.success)return res.status(400).json({error:p.error.flatten()});const id=randomUUID(),a=p.data;try{db.prepare('INSERT INTO accounts VALUES(?,?,?,?,?,?)').run(id,a.provider,a.email.toLowerCase(),a.label,a.plan,a.monthly_brl);res.status(201).json({id})}catch{res.status(409).json({error:'duplicate_account'})}});
app.delete('/api/accounts/:id',auth(admin),(req,res)=>{const n=db.prepare('DELETE FROM accounts WHERE id=?').run(req.params.id);res.status(n.changes?204:404).end()});
app.get('/api/history/:id',auth(admin),(req,res)=>res.json(db.prepare('SELECT * FROM readings WHERE account_id=? ORDER BY id DESC LIMIT 250').all(req.params.id)));
app.post('/api/readings',auth(ingest),async(req,res)=>{const p=reading.safeParse(req.body);if(!p.success)return res.status(400).json({error:p.error.flatten()});const x=p.data,a=db.prepare('SELECT * FROM accounts WHERE id=?').get(x.account_id);if(!a)return res.status(404).json({error:'unknown_account'});
db.prepare('INSERT INTO readings(account_id,at,status,source,session_used,weekly_used,session_reset,weekly_reset,error_code) VALUES(?,?,?,?,?,?,?,?,?)').run(x.account_id,new Date().toISOString(),x.status,x.source,x.session_used,x.weekly_used,x.session_reset,x.weekly_reset,x.error_code);res.status(201).json({ok:true});
if(!process.env.WEBHOOK_URL)return;for(const [window,used,reset] of [['session',x.session_used,x.session_reset],['weekly',x.weekly_used,x.weekly_reset]]){if(used===null||used<80)continue;const level=used>=100?'exhausted':'low',key=[a.id,window,level,reset||'unknown'].join(':');
if(db.prepare('SELECT 1 FROM alerts WHERE key=?').get(key))continue;try{const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),5000);
let response;try{response=await fetch(process.env.WEBHOOK_URL,{method:'POST',headers:{'content-type':'application/json',...(process.env.WEBHOOK_TOKEN?{authorization:'Bearer '+process.env.WEBHOOK_TOKEN}:{})},body:JSON.stringify({type:'usage_alert',provider:a.provider,email:a.email,label:a.label,window,used_percent:used,available_percent:100-used,reset_at:reset,level}),signal:ctrl.signal})}finally{clearTimeout(timer)}if(!response.ok)throw Error('webhook '+response.status);db.prepare('INSERT OR IGNORE INTO alerts VALUES(?,?)').run(key,new Date().toISOString())}catch(e){console.error('Webhook delivery failed',e.message)}}});
const host=process.env.HOST||'127.0.0.1',port=Number(process.env.PORT||3030);app.listen(port,host,()=>console.log('AI Usage Control listening',host,port));
