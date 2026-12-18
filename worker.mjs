const airports = new Map([['TAS','Ташкент'], ['ALA','Алматы']])
const now = () => Math.floor(Date.now()/1000)
const reply = status => Response.json({ok: status === 200}, {status})
const query = (env, sql, ...args) => env.DB.prepare(sql).bind(...args)

async function identity(id) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('flight:'+id))
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,'0')).join('')
}

async function telegram(env, method, body) {
  const response = await fetch('https://api.telegram.org/bot'+env.TELEGRAM_TOKEN+'/'+method, {
    method:'POST', redirect:'manual', signal:AbortSignal.timeout(8000),
    headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)
  })
  const data = await response.json()
  if (response.ok && data.ok === true) return 0
  if (method==='editMessageText' && response.status===400 &&
      data.description?.includes('message is not modified')) return 0
  if (data.ok === false && response.status >= 400 && response.status < 500)
    return Math.max(10, Number(data.parameters?.retry_after) || 0)
  throw Error('Unconfirmed delivery')
}

// Permanent keyboard: each label states the wanted result, so a repeated press is harmless.
const label = (on, name) => (on ? '🔕 Отписаться: ' : '🔔 Подписаться: ')+name
const presses = new Map([...airports].flatMap(([code,name]) =>
  [false,true].map(on => [label(on,name), {code,want:!on}])))

async function keyboardMenu(env, id, who, text) {
  const press = presses.get(text)
  if (press?.want) await query(env, `INSERT INTO prefs(who,code,rev) VALUES(?,?,1)
    ON CONFLICT(who,code) DO UPDATE SET rev=rev+1 WHERE rev%2=0`,who,press.code).run()
  else if (press) await query(env,
    'UPDATE prefs SET rev=rev+1 WHERE who=? AND code=? AND rev%2=1',who,press.code).run()
  const {results} = await query(env,'SELECT code FROM prefs WHERE who=? AND rev%2=1',who).all()
  const list = [...airports].map(([code,name]) => ({name, on:results.some(row=>row.code===code)}))
  const body = {chat_id:id,
    text:'Подписки на вылет:\n'+list.map(x=>(x.on?'✅ ':'⬜ ')+x.name).join('\n'),
    reply_markup:{keyboard:list.map(x=>[{text:label(x.on,x.name)}]),resize_keyboard:true,is_persistent:true}}
  if (await telegram(env,'sendMessage',body)) throw Error('Menu failed')
}

async function update(env, ids, data) {
  const cb = data.callback_query
  const msg = cb ? cb.message : data.message
  const id = String(msg?.chat?.id)
  if (msg?.chat?.type !== 'private' || !ids.includes(id) ||
      String((cb || msg).from?.id) !== id) return
  const who = await identity(id)
  if (cb) {
    const match = /^sub:([A-Z]{3}):(0|[1-9]\d{0,12})$/.exec(cb.data)
    if (!match || !airports.has(match[1]) || !cb.id || !msg.message_id) return
    const [,code,rev] = match
    // Only revision zero may create a subscription.
    await query(env, `INSERT INTO prefs(who,code,rev)
      SELECT ?,?,1 WHERE ?=0 OR EXISTS(SELECT 1 FROM prefs WHERE who=? AND code=?)
      ON CONFLICT(who,code) DO UPDATE SET rev=rev+1 WHERE rev=?`,
      who,code,+rev,who,code,+rev).run()
    await telegram(env,'answerCallbackQuery',{callback_query_id:cb.id}).catch(()=>{})
  } else {
    if (['/start','/subscriptions'].includes(msg.text) || presses.has(msg.text))
      await keyboardMenu(env,id,who,msg.text)
    return
  }
  // Inline buttons from earlier messages keep working.
  async function readKeyboard() {
    const {results} = await query(env,'SELECT code,rev FROM prefs WHERE who=?',who).all()
    return [...airports].map(([code,name]) => {
      const rev = results.find(row=>row.code===code)?.rev ?? 0
      return [{text:(rev%2?'✅ ':'⬜ ')+code+' · '+name, callback_data:'sub:'+code+':'+rev}]
    })
  }
  let keyboard = await readKeyboard()
  for (let attempt=0; attempt<2; attempt++) {
    const body = {chat_id:id, text:'Выберите аэропорты вылета', message_id:msg.message_id,
      reply_markup:{inline_keyboard:keyboard}}
    if (await telegram(env,'editMessageText',body)) throw Error('Menu failed')
    const latest = await readKeyboard()
    if (JSON.stringify(keyboard)===JSON.stringify(latest)) return
    keyboard = latest
  }
  throw Error('Menu changed during update')
}

// One SQLite statement serializes eligibility, deduplication and lease acquisition.
const claim = `WITH history AS (
  SELECT * FROM deliveries WHERE who=?1 AND route=?2
    AND (ticket=?3 OR (?4 AND near=1))
)
INSERT INTO deliveries(owner,who,route,ticket,near,price,started,until_ts,state)
SELECT ?5,?1,?2,?3,?4,?6,?7,?7+60,'busy'
WHERE EXISTS(SELECT 1 FROM prefs WHERE who=?1 AND code=?8 AND rev%2=1)
AND NOT EXISTS(SELECT 1 FROM history WHERE state='sent'
  AND ((?4 AND near=1) OR (ticket=?3 AND started>=?7-2592000 AND price<=?6)))
AND NOT EXISTS(SELECT 1 FROM history WHERE until_ts>?7
  AND (state IN ('busy','retry') OR (state='unknown' AND (price<=?6 OR (?4 AND near=1)))))
AND (SELECT count(*) FROM history WHERE ticket=?3 AND price=?6 AND started>=?7-2592000
  AND state NOT IN ('sent','cancelled')) < 3`

async function deliver(env,id,p) {
  const who = await identity(id)
  const route = p.origin+'-'+p.destination
  const ticket = JSON.stringify([p.departure,p.airline,String(p.flight??''),p.transfers])
  const owner = crypto.randomUUID()
  const result = await query(env,claim,who,route,ticket,+p.near,owner,p.price,now(),p.origin).run()
  if (!result.meta.changes) {
    const pending = await query(env,`SELECT 1 FROM deliveries WHERE who=? AND route=?
      AND (ticket=? OR (? AND near=1)) AND state NOT IN ('sent','cancelled')
      AND (until_ts>? OR (ticket=? AND price=? AND started>=?))
      AND EXISTS(SELECT 1 FROM prefs WHERE who=? AND code=? AND rev%2=1)
      AND NOT EXISTS(SELECT 1 FROM deliveries WHERE who=? AND route=? AND state='sent'
        AND ((ticket=? AND price<=? AND started>=?) OR (? AND near=1))) LIMIT 1`,
      who,route,ticket,+p.near,now(),ticket,p.price,now()-2592000,who,p.origin,who,route,ticket,p.price,now()-2592000,+p.near).first()
    return !pending
  }
  const active = await query(env,`SELECT 1 FROM prefs JOIN deliveries USING(who)
    WHERE owner=? AND code=? AND rev%2=1 AND until_ts>?`,owner,p.origin,now()+10).first()
  if (!active) {
    await query(env, "UPDATE deliveries SET state='cancelled' WHERE owner=? AND state='busy'",owner).run()
    return !(await query(env,'SELECT 1 FROM prefs WHERE who=? AND code=? AND rev%2=1',who,p.origin).first())
  }
  let state = 'unknown', delay = 2592000
  try {
    delay = await telegram(env,'sendMessage',{chat_id:id,text:p.message,parse_mode:'HTML',
      disable_web_page_preview:true})
    state = delay ? 'retry' : 'sent'
  } catch { /* Ambiguous network outcome: suppress automatic replay. */ }
  await query(env,`UPDATE deliveries SET state=?,until_ts=? WHERE owner=? AND state='busy'`,
    state,now()+delay,owner).run()
  return state==='sent'
}

export default {
  async fetch(request,env) {
    try {
      const path = new URL(request.url).pathname
      if (request.method!=='POST' || !['/telegram','/alert'].includes(path)) return reply(404)
      const {ALERT_KEY:a,WEBHOOK_KEY:w} = env
      if (!a || !w || a.length<32 || w.length<32 || a===w || !env.TELEGRAM_TOKEN) return reply(503)
      const alert = path==='/alert'
      if (request.headers.get(alert?'Authorization':'X-Telegram-Bot-Api-Secret-Token')
          !== (alert?'Bearer '+a:w)) return reply(403)
      const ids = [...new Set([env.TELEGRAM_CHAT_ID,env.TELEGRAM_CHAT_ID_2].filter(Boolean))]
      if (!ids.length || ids.some(id=>!(/^[1-9]\d{0,15}$/).test(id))) return reply(503)
      const raw = await request.text()
      if (raw.length>65536) return reply(413)
      let p
      try { p = JSON.parse(raw) } catch { return reply(400) }
      if (!p || typeof p!=='object' || Array.isArray(p)) return reply(400)
      if (!alert) await update(env,ids,p)
      else {
        if (!airports.has(p.origin) || typeof p.destination!=='string' || !/^[A-Z]{3}$/.test(p.destination) ||
            typeof p.departure!=='string' || !p.departure || typeof p.near!=='boolean' ||
            !Number.isSafeInteger(p.price) || p.price<=0 || typeof p.message!=='string' ||
            !p.message.trim() || !['airline','flight','transfers'].every(k=>Object.hasOwn(p,k)))
          return reply(400)
        const outcomes = await Promise.allSettled(ids.map(id=>deliver(env,id,p)))
        if (!outcomes.every(r=>r.value===true)) return reply(503)
      }
      return reply(200)
    } catch { return reply(503) }
  }
}
