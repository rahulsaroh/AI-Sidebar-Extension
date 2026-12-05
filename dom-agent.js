(() => {
  if (window.__aiAgent) return;

  const elementMap = new Map();

  function isVisible(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false;
    }
    if (style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clipPath === 'inset(50%)') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= 2 && rect.height >= 2;
  }

  function isInViewport(rect) {
    return (
      rect.bottom >= 0 &&
      rect.right >= 0 &&
      rect.top <= (window.innerHeight || document.documentElement.clientHeight) &&
      rect.left <= (window.innerWidth || document.documentElement.clientWidth)
    );
  }

  function isInteractive(el) {
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (!tag) return false;
    if (['a', 'button', 'input', 'textarea', 'select', 'option', 'summary'].includes(tag)) {
      if (tag === 'input' && el.type === 'hidden') return false;
      return !el.disabled;
    }
    const role = el.getAttribute('role');
    if (role && ['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'combobox', 'textbox', 'searchbox', 'option'].includes(role)) {
      return el.getAttribute('aria-disabled') !== 'true';
    }
    if (el.isContentEditable) return true;
    const tabindex = el.getAttribute('tabindex');
    if (tabindex !== null && tabindex !== '-1') return true;
    if (typeof el.onclick === 'function' || el.hasAttribute('onclick')) return true;
    return false;
  }

  function collectElements(root, list) {
    if (!root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.currentNode;
    while (node) {
      if (isInteractive(node) && isVisible(node)) {
        list.push(node);
      }
      if (node.shadowRoot) {
        collectElements(node.shadowRoot, list);
      }
      node = walker.nextNode();
    }
  }

  function cleanText(str, maxLen = 80) {
    if (!str) return '';
    const cleaned = String(str).replace(/\s+/g, ' ').trim();
    return cleaned.length > maxLen ? cleaned.slice(0, maxLen) + '...' : cleaned;
  }

  function flashHighlight(el, label = '') {
    try {
      const rect = el.getBoundingClientRect();
      const overlay = document.createElement('div');
      overlay.style.cssText = `
        position: fixed;
        top: ${rect.top}px;
        left: ${rect.left}px;
        width: ${rect.width}px;
        height: ${rect.height}px;
        border: 2px solid #6366f1;
        background: rgba(99, 102, 241, 0.16);
        border-radius: 4px;
        z-index: 2147483647;
        pointer-events: none;
        box-sizing: border-box;
        transition: opacity 0.4s ease;
      `;
      if (label) {
        const badge = document.createElement('span');
        badge.textContent = label;
        badge.style.cssText = `
          position: absolute;
          top: -20px;
          left: 0;
          background: #4f46e5;
          color: #fff;
          font: 600 11px/1.2 system-ui, sans-serif;
          padding: 2px 6px;
          border-radius: 3px;
          white-space: nowrap;
        `;
        overlay.appendChild(badge);
      }
      (document.documentElement || document.body).appendChild(overlay);
      setTimeout(() => {
        overlay.style.opacity = '0';
        setTimeout(() => overlay.remove(), 400);
      }, 800);
    } catch {
      // Ignore highlight errors on restricted/non-HTML DOMs
    }
  }

  function describeElement(el, id, inView) {
    const tag = el.tagName.toLowerCase();
    const attrs = [];
    if (el.type && tag === 'input') attrs.push(`type="${el.type}"`);
    const role = el.getAttribute('role');
    if (role) attrs.push(`role="${role}"`);
    const aria = el.getAttribute('aria-label');
    if (aria) attrs.push(`aria="${cleanText(aria, 40)}"`);
    const titleAttr = el.getAttribute('title');
    if (titleAttr && !aria) attrs.push(`title="${cleanText(titleAttr, 40)}"`);
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) attrs.push(`placeholder="${cleanText(placeholder, 40)}"`);
    const name = el.getAttribute('name');
    if (name && !aria && !placeholder) attrs.push(`name="${cleanText(name, 30)}"`);
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (el.value) attrs.push(`val="${cleanText(el.value, 40)}"`);
    }
    if (tag === 'a' && el.getAttribute('href')) {
      attrs.push(`href="${cleanText(el.getAttribute('href'), 50)}"`);
    }
    const text = cleanText(el.innerText || el.textContent || el.value || '', 60);
    if (!text && !aria && !titleAttr && !placeholder && !['input', 'textarea', 'select'].includes(tag)) {
      return null;
    }
    const viewTag = inView ? '' : ' [offscreen]';
    const attrStr = attrs.length ? ' ' + attrs.join(' ') : '';
    const textStr = text ? ` "${text}"` : '';
    return `[${id}] <${tag}${attrStr}>${textStr}${viewTag}`;
  }

  function getSnapshot() {
    try {
      elementMap.clear();
      const root = document.body || document.documentElement;
      if (!root) {
        return {
          error: 'Document root not ready yet (page may still be loading).',
          url: window.location.href,
          title: document.title || ''
        };
      }

      const raw = [];
      collectElements(root, raw);

      const inViewList = [];
      const offscreenList = [];
      for (const el of raw) {
        const rect = el.getBoundingClientRect();
        if (isInViewport(rect)) {
          inViewList.push(el);
        } else {
          offscreenList.push(el);
        }
      }

      const ordered = [...inViewList, ...offscreenList];
      const lines = [];
      let nextId = 1;
      for (let idx = 0; idx < ordered.length && lines.length < 180; idx++) {
        const el = ordered[idx];
        const inView = idx < inViewList.length;
        const desc = describeElement(el, nextId, inView);
        if (!desc) continue;
        elementMap.set(nextId, el);
        lines.push(desc);
        nextId++;
      }

      const rawText = document.body?.innerText || document.documentElement?.textContent || '';
      const bodyText = rawText
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, 5000);

      return {
        url: window.location.href,
        title: document.title || '',
        scrollY: Math.round(window.scrollY || 0),
        scrollHeight: Math.round(document.documentElement?.scrollHeight || 0),
        viewportHeight: window.innerHeight || 0,
        elementsCount: ordered.length,
        elements: lines.join('\n'),
        pageText: bodyText
      };
    } catch (err) {
      return {
        error: err?.message || 'Failed to inspect DOM.',
        url: window.location.href,
        title: document.title || ''
      };
    }
  }

  function setNativeValue(el, value) {
    const proto = el.tagName.toLowerCase() === 'textarea'
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  function performAction(action, args = {}) {
    try {
      const safeArgs = args && typeof args === 'object' ? args : {};

      if (action === 'scroll_page') {
        const dir = safeArgs.direction || 'down';
        const amount = safeArgs.amount || Math.round((window.innerHeight || 600) * 0.8);
        if (dir === 'top') window.scrollTo({ top: 0, behavior: 'smooth' });
        else if (dir === 'bottom') window.scrollTo({ top: document.documentElement?.scrollHeight || 0, behavior: 'smooth' });
        else if (dir === 'up') window.scrollBy({ top: -amount, behavior: 'smooth' });
        else window.scrollBy({ top: amount, behavior: 'smooth' });
        return { ok: true, message: `Scrolled ${dir}` };
      }

      if (action === 'extract_page_text') {
        const text = (document.body?.innerText || document.documentElement?.textContent || '')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
          .slice(0, 12000);
        return { ok: true, text };
      }

      const id = Number(safeArgs.id);
      const el = elementMap.get(id);
      if (!el || !el.isConnected) {
        return { ok: false, error: `Element [${id}] not found or detached. Take a fresh snapshot.` };
      }

      el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });

      if (action === 'click_element') {
        flashHighlight(el, `AI Click [${id}]`);
        el.focus({ preventScroll: true });
        const rect = el.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const evtInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
        el.dispatchEvent(new PointerEvent('pointerdown', evtInit));
        el.dispatchEvent(new MouseEvent('mousedown', evtInit));
        el.dispatchEvent(new PointerEvent('pointerup', evtInit));
        el.dispatchEvent(new MouseEvent('mouseup', evtInit));
        el.click();
        return { ok: true, message: `Clicked element [${id}]` };
      }

      if (action === 'type_text') {
        const text = String(safeArgs.text ?? '');
        const clearFirst = safeArgs.clear_first !== false;
        const pressEnter = Boolean(safeArgs.press_enter);
        flashHighlight(el, `AI Type [${id}]`);
        el.focus({ preventScroll: true });

        if (el.isContentEditable) {
          if (clearFirst) el.textContent = '';
          el.textContent = clearFirst ? text : (el.textContent + text);
          el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
        } else {
          const nextVal = clearFirst ? text : ((el.value || '') + text);
          setNativeValue(el, nextVal);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }

        if (pressEnter) {
          const enterOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
          el.dispatchEvent(new KeyboardEvent('keydown', enterOpts));
          el.dispatchEvent(new KeyboardEvent('keypress', enterOpts));
          el.dispatchEvent(new KeyboardEvent('keyup', enterOpts));
          const form = el.closest('form');
          if (form) {
            if (typeof form.requestSubmit === 'function') {
              form.requestSubmit();
            } else {
              form.submit();
            }
          }
        }
        return { ok: true, message: `Typed into element [${id}]${pressEnter ? ' and pressed Enter' : ''}` };
      }

      if (action === 'select_option') {
        const val = String(safeArgs.value ?? '');
        flashHighlight(el, `AI Select [${id}]`);
        el.focus({ preventScroll: true });
        const options = Array.from(el.options || []);
        const match = options.find(o => o.value === val || o.textContent.trim().toLowerCase() === val.toLowerCase());
        if (!match) {
          return { ok: false, error: `Option "${val}" not found in select [${id}]` };
        }
        el.value = match.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, message: `Selected "${match.textContent.trim()}" in [${id}]` };
      }

      return { ok: false, error: `Unknown action: ${action}` };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  window.__aiAgent = { getSnapshot, performAction };
})();
