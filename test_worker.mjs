import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync} from 'node:fs'
import worker from './worker.mjs'

const db = new DatabaseSync(':memory:')
db.exec(readFileSync('schema.sql','utf8'))
let beforeCheck
const DB = {prepare(sql) {
  const stmt = db.prepare(sql)
  return {bind(...args) {
    if (sql.includes('?1')) args = [Object.fromEntries(args.map((v,i)=>['?'+(i+1),v]))]
    return {run:async()=>({meta:stmt.run(...args)}),all:async()=>({results:stmt.all(...args)}),
      first:async()=>{
        if (sql.includes('JOIN deliveries') && beforeCheck) await beforeCheck()
        return stmt.get(...args)
      }}
  }}
}}
const env = {DB,ALERT_KEY:'a'.repeat(32), WEBHOOK_KEY:'b'.repeat(32),
  TELEGRAM_TOKEN:'fake-token', TELEGRAM_CHAT_ID:'11111111',TELEGRAM_CHAT_ID_2:'22222222'}
let clock = Date.now()
Date.now = ()=>clock
const sent = []
let fail, menu, hold, noDelete
const calls = []
const started = Promise.withResolvers()
globalThis.fetch = async (url,opts)=>{
  const body = JSON.parse(opts.body)
  const method = url.split('/').at(-1)
  calls.push({method,body})
  if (method==='deleteMessage' && noDelete) return Response.json({ok:false},{status:400})
  if (body.reply_markup?.inline_keyboard) menu = body.reply_markup.inline_keyboard.flat()
    .map(x=>x.callback_data).filter(x=>x!=='sub:hide')
  if (body.parse_mode) {
    sent.push(body.chat_id)
    if (hold) { started.resolve(); await hold.promise }
    if (fail===body.chat_id) return Response.json({ok:false},{status:429})
    if (fail==='network') throw Error(url)
  }
  return Response.json({ok:true})
}
async function post(path,data,status=200,wrong=false) {
  const headers = path==='alert'?{Authorization:'Bearer '+(wrong?env.WEBHOOK_KEY:env.ALERT_KEY)}:
    {'X-Telegram-Bot-Api-Secret-Token':wrong?env.ALERT_KEY:env.WEBHOOK_KEY}
  const res = await worker.fetch(new Request('https://mock/'+path,{method:'POST',headers,
    body:JSON.stringify(data)}),env)
  assert.equal(res.status,status)
  assert.deepEqual(await res.json(),{ok:status===200})
}
const [a,b] = [env.TELEGRAM_CHAT_ID,env.TELEGRAM_CHAT_ID_2]
const click = (id,data,type='private',sender=id)=>post('telegram',{callback_query:{
  from:{id:+sender},message:{chat:{id:+id,type},message_id:1},data,id:'cb'}})
const p = {origin:'ALA',destination:'FRA',flight:1,airline:'XX',transfers:0,
  departure:'2027-03-01',message:'Europe',price:100,near:false}
const alert = (changes={},status)=>post('alert',{...p,...changes},status)
await post('alert',p,403,true)
await post('telegram',{},403,true)
await click('33333333','sub:ALA:0')
await click(a,'sub:ALA:0','group')
await click(a,'sub:ALA:0','private',b)
await click(a,'sub:TAS:7')
assert.equal(db.prepare('SELECT count(*) n FROM prefs').get().n,0)
const say = (id,text,type='private',sender=id)=>post('telegram',{message:{
  chat:{id:+id,type},from:{id:+sender},text}})
const oldButton = '🔕 Отписаться: Ташкент'
calls.length = 0
await say('33333333','/subscriptions')
await say(a,'/subscriptions','group')
await say(a,'/subscriptions','private',b)
await say(a,'Ташкент')
await post('telegram',{message:{chat:{id:+a,type:'private'},from:{id:+a}}})
await click(b,'sub:hide','private',a)
assert.deepEqual(calls,[])
await say(a,oldButton)
assert.deepEqual(calls.map(x=>x.body.reply_markup.remove_keyboard),[true,undefined])
assert.equal(db.prepare('SELECT count(*) n FROM prefs').get().n,0)
await say(a,'/start')
assert.deepEqual(menu,['sub:TAS:0','sub:ALA:0'])
assert.deepEqual(calls.at(-1).body.reply_markup.inline_keyboard.map(row=>row.length),[2,1])
calls.length = 0
await click(a,'sub:hide')
assert.deepEqual(calls.map(x=>x.method),['answerCallbackQuery','deleteMessage'])
noDelete = true
await click(a,'sub:hide')
noDelete = false
assert.equal(calls.at(-1).method,'editMessageText')
assert.equal(calls.at(-1).body.reply_markup,undefined)
assert.equal(db.prepare('SELECT count(*) n FROM prefs').get().n,0)
console.log('Callable menu and hide checks passed')
await click(a,'sub:TAS:0')
await click(b,'sub:ALA:0')
await click(b,'sub:ALA:0')
hold = Promise.withResolvers()
const first = alert()
await started.promise
await alert({},503)
hold.resolve()
await first
hold = null
await alert()
assert.deepEqual(sent,[b])
await click(a,'sub:ALA:0')
await click(a,'sub:TAS:1')
await click(a,'sub:TAS:0')
assert.deepEqual(menu,['sub:TAS:2','sub:ALA:1'])
await alert({origin:'TAS',destination:'ALA'})
await alert({origin:'XXX'},400)
assert.deepEqual(sent,[b])
fail = b
await alert({flight:2},503)
clock+=11000
fail = null
await alert({flight:2})
await alert({flight:2})
assert.deepEqual(sent.slice(1,3).sort(),[a,b])
assert.equal(sent[3],b)
await click(b,'sub:ALA:1')
await alert({flight:3,near:true})
await alert({flight:4,near:true})
assert.equal(sent.length,5)
assert.equal(sent[4],a)
fail='network'
await alert({flight:5},503)
await alert({flight:5},503)
assert.equal(sent.length,6)
assert.ok(!JSON.stringify(db.prepare('SELECT * FROM deliveries').all()).includes(a))
console.log('Worker offline checks passed')

fail=a
for (let i=0;i<5;i++) {
  await alert({flight:6},503)
  clock+=11000
}
assert.equal(sent.length,9)
fail=null
await alert({flight:7})
await alert({flight:7,price:90})
await alert({flight:7,price:95})
assert.equal(sent.length,11)
console.log('Retry limit and price checks passed')

await alert({flight:5,price:80})
assert.equal(sent.length,12)
beforeCheck = async()=>{ beforeCheck=null; await click(a,'sub:ALA:1') }
await alert({flight:8})
assert.equal(sent.length,12)
await click(a,'sub:ALA:2')
await alert({flight:8})
assert.equal(sent.length,13)
const row = db.prepare("SELECT * FROM deliveries WHERE state='sent' ORDER BY rowid DESC").get()
db.prepare("UPDATE deliveries SET state='busy',until_ts=? WHERE owner=?").run(clock/1000+60,row.owner)
await alert({flight:8},503)
clock+=61000
await alert({flight:8})
assert.equal(sent.length,14)
const original=env.DB
env.DB={prepare(){throw Error(env.TELEGRAM_TOKEN)}}
await alert({flight:9},503)
env.DB=original
assert.equal(sent.length,14)
await post('alert',null,400)
console.log('Lease, opt-out, lower fare after timeout and database failure checks passed')

await Promise.all([click(b,'sub:ALA:2'),click(b,'sub:ALA:2')])
assert.ok(menu.includes('sub:ALA:3'))
await post('alert',{...p,message:'x'.repeat(66000)},413)
const key = env.ALERT_KEY
env.ALERT_KEY=env.WEBHOOK_KEY
await alert({},503)
env.ALERT_KEY=key
assert.equal((await worker.fetch(new Request('https://mock/alert'),env)).status,404)
console.log('Concurrent buttons, method, request size and secret separation passed')
