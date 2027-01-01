/** 手机任务页的同步操作。原生宿主提供文档代次与可信输入，脚本只处理 DOM，不接收文件或宿主身份。 */
import type { BrowserPoint, BrowserWaitState } from '@qywork/tools'

export type PageInput =
  | { op: 'observe'; query?: string; frame?: string }
  | { op: 'options'; ref: string; offset: number }
  | { op: 'wait'; selector: string; state: BrowserWaitState; expected?: string }
  | { op: 'fill' | 'select'; ref: string; text: string }
  | { op: 'scroll'; ref?: string; deltaX: number; deltaY: number }
  | { op: 'point'; ref: string; point?: BrowserPoint; files?: number }
  | { op: 'check' }

// 不依赖函数的 toString：构建器会把函数内的常量提升到外层。输入仅作为 JSON 字面量传入。
export function mobilePageScript(input: PageInput): string {
  return `JSON.stringify((function(a,seed){${BODY}})(${JSON.stringify(input)},${JSON.stringify(crypto.randomUUID())}))`
}

const BODY = String.raw`
const fail = (errorKind, executed = false) => ({errorKind,executed})
const stale = () => fail('stale_ref')
const blocked = () => fail('target_blocked')
const invalid = () => fail('invalid_argument')
const unsupported = () => fail('unsupported')
const text = v => String(v || '').replace(/\s+/g,' ').trim().slice(0,2048)
const hidden = n => {
  const style = n.ownerDocument.defaultView.getComputedStyle(n)
  return n.hidden || style.display === 'none' || style.visibility === 'hidden' || !!n.closest('[hidden],[inert]')
}
const disabled = n => n.disabled || n.matches(':disabled') || !!n.closest('[aria-disabled=true]')
const sensitive = doc => {
  if (doc.querySelector('input[type=password],input[autocomplete~=one-time-code],input[autocomplete~=username],input[autocomplete~=current-password],input[autocomplete~=new-password],iframe[src*="captcha" i]')) return true
  for (const n of doc.querySelectorAll('input,textarea,[contenteditable=true]')) {
    const hint = [n.name,n.id,n.placeholder,n.getAttribute('aria-label'),n.getAttribute('autocomplete')].join(' ')
    if (/password|passwd|one.time|captcha|verification.?code|\botp\b|\busername\b|密码|验证码|口令|登录账号/i.test(hint)) return true
  }
  const body = doc.body?.innerText || ''
  return /扫码登录|登录验证|输入验证码|输入密码|verify you are human/i.test(body) ||
    (!!doc.querySelector('form input') && /登录|sign in|log in/i.test(body))
}
// 每份文档有独立编号。弱引用不保留已移除的节点，换帧或替换控件时不得重新按文字定位。
let seq = 0
const frames = [], unavailableFrames = []
const scan = (doc, chain) => {
  if (sensitive(doc)) return false
  if (!Object.prototype.hasOwnProperty.call(doc,'__qyMobileNodes')) {
    Object.defineProperty(doc,'__qyMobileNodes',{value:{prefix:seed+'-'+(++seq),nodes:new WeakMap(),next:0}})
  }
  const store = doc.__qyMobileNodes
  const frame = chain.length ? store.prefix : ''
  const number = n => {
    const identity = [n.localName,n.id,n.name,n.type,n.getAttribute('role')].join('|')
    const prev = store.nodes.get(n)
    if (prev && prev.identity === identity) return prev.ref
    const ref = store.prefix+'e'+(++store.next)
    store.nodes.set(n,{ref,identity})
    return ref
  }
  frames.push({doc,chain,frame,number,store})
  for (const n of doc.querySelectorAll('iframe,frame')) {
    let child = null
    try { child = n.contentDocument } catch {}
    if (!child || child.defaultView?.location.origin !== location.origin) {
      unavailableFrames.push(number(n))
    } else if (!scan(child,[n,...chain])) return false
  }
  return true
}
if (!scan(document,[])) return {private:true}
if (a.op === 'check') return {ok:true}
if (a.op === 'wait') {
  let n
  try { n = document.querySelector(a.selector) } catch { return invalid() }
  const rect = n?.getBoundingClientRect()
  const visible = !!n && !hidden(n) && rect.width > 0 && rect.height > 0
  const met = a.state === 'attached' ? !!n : a.state === 'hidden' ? !visible :
    a.state === 'visible' ? visible : a.state === 'enabled' ? visible && !disabled(n) :
    a.state === 'text' ? !!n && String(n.innerText ?? n.textContent).replace(/\s+/g,' ').includes(a.expected) :
    !!n && n.type !== 'file' && n.value === a.expected
  return {met}
}
const options = (n,off,count) => Array.from(n.options).slice(off,off+count).map(o=>({
  label:text(o.label || o.text),value:o.value,
  ...(o.selected ? {selected:true}:{}),...(disabled(o) || o.parentElement?.disabled ? {disabled:true}:{})
}))
const selector = 'a[href],button,input:not([type=hidden]),select,textarea,[role],[contenteditable=true],canvas,summary,[tabindex],h1,h2,h3,h4,h5,h6,p,li,td,th,output,pre,article,div,span,label'
const label = n => text(n.getAttribute('aria-label') || n.labels?.[0]?.textContent || n.placeholder || n.title || n.innerText || n.textContent)
if (a.op === 'observe') {
  const search = (a.query || '').toLowerCase()
  const elements = []
  const scope = a.frame ? frames.filter(f=>f.frame === a.frame) : frames
  if (!scope.length) return unavailableFrames.includes(a.frame) ? unsupported() : stale()
  for (const f of scope) {
    for (const n of f.doc.querySelectorAll(selector)) {
      if (hidden(n) || n.closest('select') !== null && n.localName !== 'select') continue
      const tag = n.localName
      const control = n.matches('a[href],button,input,select,textarea,[role],[contenteditable=true],canvas,summary,[tabindex]')
      const name = control ? label(n) : text(Array.from(n.childNodes).filter(c=>c.nodeType === 3).map(c=>c.textContent).join(' '))
      if (!control && !name) continue
      const role = n.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'select' ? 'combobox' : tag === 'textarea' || tag === 'input' ? 'textbox' : control ? tag : 'StaticText')
      const row = {ref:f.number(n),tag,role,name}
      if (f.frame) row.frame = f.frame
      if (tag === 'input') row.inputType = n.type
      if (disabled(n)) row.disabled = true
      if (n.type === 'checkbox' || n.type === 'radio') row.checked = n.checked
      if (tag === 'select') {
        row.options = options(n,0,20)
        row.optionsTotal = n.options.length
        if (row.optionsTotal > row.options.length) row.optionsTruncated = true
      }
      if (!search || name.toLowerCase().includes(search)) elements.push(row)
    }
  }
  return {elements,unavailableFrames,url:location.href,title:document.title}
}
if (a.op === 'scroll' && !a.ref) {
  window.scrollBy(a.deltaX,a.deltaY)
  return {ok:true}
}
let n, frame
for (const f of frames) {
  if (!a.ref.startsWith(f.store.prefix+'e')) continue
  n = Array.from(f.doc.querySelectorAll(selector)).find(node=>f.store.nodes.get(node)?.ref === a.ref)
  frame = f
  break
}
const same = () => n && n.isConnected && n.ownerDocument === frame.doc && frame.number(n) === a.ref && frame.chain.every(x=>x.isConnected)
if (!same()) return stale()
if (a.op === 'options') {
  if (n.localName !== 'select') return invalid()
  return {items:options(n,a.offset,100),total:n.options.length}
}
if (hidden(n) || disabled(n)) return blocked()
if (a.op === 'point') {
  if (a.files !== undefined && (n.localName !== 'input' || n.type !== 'file' || !n.multiple && a.files > 1)) return invalid()
  if (frame.chain.length && a.files !== undefined) return unsupported()
  n.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'})
  if (!same()) return stale()
  const r = n.getBoundingClientRect()
  // 跨行元素的外接矩形中心可能位于行间。明确指定的偏移仍相对于整个元素。
  const box = a.point ? r : Array.from(n.getClientRects()).sort((a,b)=>b.width*b.height-a.width*a.height)[0]
  if (!box || box.width <= 0 || box.height <= 0) return blocked()
  let x = box.left + (a.point?.x ?? box.width/2), y = box.top + (a.point?.y ?? box.height/2)
  if (x < r.left || x >= r.right || y < r.top || y >= r.bottom) return blocked()
  if (!n.contains(frame.doc.elementFromPoint(x,y))) return blocked()
  for (const parent of frame.chain) {
    if (parent.ownerDocument.defaultView.getComputedStyle(parent).transform && parent.ownerDocument.defaultView.getComputedStyle(parent).transform !== 'none') return unsupported()
    const box = parent.getBoundingClientRect()
    x += box.left + parent.clientLeft
    y += box.top + parent.clientTop
    if (parent.ownerDocument.elementFromPoint(x,y) !== parent) return blocked()
  }
  if (!same()) return stale()
  return {x,y}
}
if (a.op === 'scroll') {
  if (typeof n.scrollBy !== 'function') return unsupported()
  n.scrollBy(a.deltaX,a.deltaY)
  return {ok:true}
}
if (a.op === 'select') {
  if (n.localName !== 'select' || n.multiple) return unsupported()
  const all = Array.from(n.options)
  const option = all.find(o=>o.value === a.text) || all.find(o=>text(o.label || o.text) === a.text)
  if (!option || disabled(option) || option.parentElement?.disabled) return invalid()
  n.selectedIndex = option.index
  if (n.value !== option.value) return fail('target_blocked',true)
} else if (a.op === 'fill') {
  if (n.readOnly || !(n.localName === 'textarea' || n.localName === 'input' && ['text','email','url','tel','search'].includes(n.type))) return unsupported()
  const proto = n.localName === 'input' ? frame.doc.defaultView.HTMLInputElement.prototype : frame.doc.defaultView.HTMLTextAreaElement.prototype
  Object.getOwnPropertyDescriptor(proto,'value').set.call(n,a.text)
  if (n.value !== a.text) return fail('target_blocked',true)
} else return unsupported()
const value = n.value
n.dispatchEvent(new frame.doc.defaultView.Event('input',{bubbles:true}))
if (!same() || sensitive(frame.doc)) return fail('target_blocked',true)
n.dispatchEvent(new frame.doc.defaultView.Event('change',{bubbles:true}))
return n.value === value ? {ok:true} : fail('target_blocked',true)
`
