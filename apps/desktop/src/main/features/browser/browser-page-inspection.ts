import type { WebContents } from "electron"

export type InspectedPage = {
  url: string
  title: string
  pageText: string
  elements: Array<{
    index: number
    selector: string
    role: string
    name: string
    href: string
    value: string
    requiresConfirmation: boolean
  }>
}

const MAX_PAGE_TEXT = 12_000
const MAX_ELEMENTS = 80
// 观察和操作前复核共用同一套名称、角色规则，避免两边算出不同结果。
const ELEMENT_HELPERS = `const buttonInput = (el) => el.tagName === 'INPUT' && /^(button|submit|reset|image)$/.test(el.type);
  const name = (el) => (el.getAttribute('aria-label') || el.getAttribute('title') || [...(el.labels || [])].map((label) => label.innerText).join(' ') || (buttonInput(el) ? el.value || el.alt : el.matches('[contenteditable=true]') ? '' : el.innerText) || el.getAttribute('placeholder') || '').trim().replace(/\\s+/g, ' ').slice(0, 180);
  const role = (el) => el.getAttribute('role') || (buttonInput(el) ? 'button' : ({ BUTTON: 'button', A: 'link', INPUT: el.type === 'checkbox' ? 'checkbox' : 'textbox', TEXTAREA: 'textbox', SELECT: 'combobox' }[el.tagName] || 'control'));`

export const ELEMENT_INSPECT_SCRIPT = `(() => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  ${ELEMENT_HELPERS}
  const selector = (el) => {
    const parts = [];
    while (el && el.nodeType === 1 && el !== document.documentElement) {
      let part = el.tagName.toLowerCase();
      if (el.id) { parts.unshift(part + '#' + CSS.escape(el.id)); break; }
      const siblings = el.parentElement ? [...el.parentElement.children].filter((item) => item.tagName === el.tagName) : [];
      if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(el) + 1) + ')';
      parts.unshift(part);
      el = el.parentElement;
    }
    return parts.join('>');
  };
  // 当前屏幕内的元素排在前面，页面元素超过上限时滚动才能换到新的一批。
  const onScreen = (el) => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth; };
  const elements = [...document.querySelectorAll('button,a[href],input,textarea,select,[role=button],[role=link],[role=textbox],[contenteditable=true]')].filter(visible).sort((a, b) => onScreen(b) - onScreen(a)).slice(0, ${MAX_ELEMENTS});
  return {
    url: location.href,
    title: document.title,
    pageText: (document.body?.innerText || '').slice(0, ${MAX_PAGE_TEXT}),
    elements: elements.map((el, index) => {
      const label = name(el);
      const roleName = role(el);
      const formSubmit = Boolean(el.form) && el.matches('button:not([type=button]),input[type=submit]');
      const sensitive = /\\b(pay|purchase|buy|delete|remove|submit|send|post|confirm|place order|checkout|save changes)\\b|付款|购买|删除|提交|发送|发布|确认|下单|结账|保存/i.test(label);
      const sensitiveField = (el instanceof HTMLInputElement && /^(password|hidden|file)$/i.test(el.type)) || /password|secret|token|auth|card|cvv|cvc/i.test([el.name, el.id, el.autocomplete].join(' '));
      const value = 'value' in el ? (sensitiveField ? '[redacted]' : String(el.value).slice(0, 300)) : '';
      return { index, selector: selector(el), role: roleName, name: label, href: el instanceof HTMLAnchorElement ? el.href : '', value, requiresConfirmation: formSubmit || sensitive || sensitiveField };
    })
  };
})()`

export type TargetProbe = { error?: string; done?: boolean; x?: number; y?: number }

/** 连续多步开始前记住目标节点，防止前一步改了页面后，同一个选择器指到另一个同名元素。 */
export function pinTargetsScript(selectors: string[]): string {
  return `(() => { window.__vykorPinned = Object.fromEntries(${JSON.stringify(selectors)}.map((s) => [s, document.querySelector(s)])); })()`
}

/**
 * 发送鼠标、键盘事件前在网页里复核目标：还是不是原来那个、能不能操作、有没有被挡住。
 * 下拉框、日期等不能靠打字填写的控件在这里直接赋值，返回 done。
 */
export function targetProbeScript(
  target: { selector: string; role: string; name: string; href?: string; pinned?: boolean },
  action: "click" | "type" | "press",
  text = ""
): string {
  return `(async () => {
  ${ELEMENT_HELPERS}
  const __vykorTarget = ${JSON.stringify(target)};
  const action = ${JSON.stringify(action)};
  const text = ${JSON.stringify(text)};
  const el = document.querySelector(__vykorTarget.selector);
  if (!el) return { error: 'Target is no longer present' };
  if (__vykorTarget.pinned && window.__vykorPinned?.[__vykorTarget.selector] !== el) return { error: 'Page changed; inspect it again before acting' };
  if (role(el) !== __vykorTarget.role || name(el) !== __vykorTarget.name) return { error: 'Page changed; inspect it again before acting' };
  if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return { error: 'Target is disabled' };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  // 用定时器而不是动画帧：窗口在后台时动画帧可能一直不触发。
  const box = () => el.getClientRects()[0] || el.getBoundingClientRect();
  let rect = box();
  for (let attempt = 0; ; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const next = box();
    const still = next.left === rect.left && next.top === rect.top && next.width === rect.width && next.height === rect.height;
    rect = next;
    if (still) break;
    if (attempt >= 10) return { error: 'Target is still moving' };
  }
  if (role(el) !== __vykorTarget.role || name(el) !== __vykorTarget.name ||
    (el instanceof HTMLAnchorElement && el.href !== __vykorTarget.href) ||
    el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return { error: 'Page changed; inspect it again before acting' };
  if (!el.isConnected || rect.width <= 0 || rect.height <= 0) return { error: 'Target is not visible' };
  const expect = (type) => { window.__vykorInput = false; addEventListener(type, () => { window.__vykorInput = true }, { capture: true, once: true }); };
  if (action === 'click') {
    if (innerWidth <= 1) return { error: 'The browser panel is collapsed. Ask the user to open it, then inspect again.' };
    const x = (Math.max(rect.left, 0) + Math.min(rect.right, innerWidth)) / 2;
    const y = (Math.max(rect.top, 0) + Math.min(rect.bottom, innerHeight)) / 2;
    const hit = document.elementFromPoint(x, y);
    if (!hit) return { error: 'Target is outside the visible page' };
    if (hit !== el && !el.contains(hit) && hit.closest('label')?.control !== el) {
      const cover = hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') + [...hit.classList].slice(0, 2).map((c) => '.' + c).join('');
      return { error: 'Target is covered by ' + cover };
    }
    expect('mousedown');
    return { x, y };
  }
  el.focus();
  if (action === 'press') {
    if (document.activeElement !== el) return { error: 'Target cannot receive keyboard input' };
    expect('keydown');
    return {};
  }
  if (el.readOnly) return { error: 'Target is read-only' };
  const typed = el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && /^(text|search|email|url|tel|password|number)$/.test(el.type));
  // 只有这些控件能直接赋值；勾选框、单选框、文件框等要用点击或由用户操作。
  const picker = el.tagName === 'SELECT' || (el.tagName === 'INPUT' && /^(date|time|datetime-local|month|week|color|range)$/.test(el.type));
  if (!typed && !picker && !el.isContentEditable) return { error: 'Target is not editable' };
  if (text && (typed || el.isContentEditable)) {
    if (document.activeElement !== el) return { error: 'Target cannot receive keyboard input' };
    if (el.isContentEditable) getSelection().selectAllChildren(el);
    else el.select();
    expect('input');
    return {};
  }
  if (el.isContentEditable) el.textContent = text;
  else {
    const value = el.tagName === 'SELECT' ? ([...el.options].find((o) => o.value === text || o.label.trim() === text)?.value) : text;
    if (value === undefined) return { error: 'No option matches that text' };
    const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
    const before = el.value;
    setValue.call(el, value);
    // 控件会把格式不对的值清空或改掉，这时还原并报错。
    if (el.value.toLowerCase() !== value.toLowerCase()) {
      setValue.call(el, before);
      return { error: 'The value was not accepted by this control' };
    }
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { done: true };
})()`
}

export async function waitForPageUpdate(
  contents: WebContents,
  before: string,
  signal?: AbortSignal
): Promise<void> {
  const startedAt = Date.now()
  let lastFingerprint = before
  let changedAt: number | null = null
  while (Date.now() - startedAt < 2_500) {
    await new Promise((resolve) => setTimeout(resolve, 80))
    signal?.throwIfAborted()
    if (contents.isDestroyed()) return
    if (contents.isLoading()) continue

    let page: InspectedPage
    try {
      page = (await contents.executeJavaScript(ELEMENT_INSPECT_SCRIPT)) as InspectedPage
    } catch {
      // Navigation can replace the execution context between load events.
      continue
    }

    const currentFingerprint = fingerprintPage(page)
    const now = Date.now()
    if (currentFingerprint !== lastFingerprint) {
      lastFingerprint = currentFingerprint
      changedAt = now
    }
    if (changedAt !== null && now - changedAt >= 180) return
    if (changedAt === null && now - startedAt >= 900) return
  }
}

export function fingerprintPage(page: InspectedPage): string {
  return JSON.stringify({
    url: page.url,
    title: page.title,
    pageText: page.pageText,
    elements: page.elements.map(({ role, name, href, value }) => ({ role, name, href, value })),
  })
}
