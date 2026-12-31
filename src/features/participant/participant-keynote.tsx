import type { Deck } from '@dotkey/core';
import { KeynoteProvider, SlideView, Stage } from '@dotkey/react';
import { createRoot } from 'react-dom/client';

export type KeynotePayload = {
  /** 服务端解析好的纯 JSON deck（浏览器端不做 protobuf 解析，严格 CSP 下无 eval）。 */
  deck: Deck;
  /** 媒体资源地址前缀（已带只读票据），末尾直接拼 encodeURIComponent(resourceId)。 */
  resource: string;
  /** 资源地址末尾追加的查询串（云端 sharecode），无则为空串。 */
  resourceQuery?: string;
};

// 参与页桌面端通过 /participant-assets/participant-keynote.js 动态加载本模块；
// 独立入口会被 rollup 摇树掉具名导出，统一挂到全局对象上供左栏课件读取。
function clampPage(page: number, count: number) {
  return Math.max(1, Math.min(count, Number.isFinite(page) ? Math.trunc(page) : 1));
}

function mountKeynote(container: HTMLElement, payload: KeynotePayload, page: number) {
  const { deck, resource, resourceQuery = '' } = payload ?? ({} as KeynotePayload);
  const slides = deck?.slides;
  if (!Array.isArray(slides) || !slides.length) return Promise.reject(new Error('Keynote 没有可放映的幻灯片'));
  const resolveResource = (resourceId: string) => resource + encodeURIComponent(resourceId) + resourceQuery;
  const root = createRoot(container);
  let current = clampPage(page, slides.length);
  const render = () => root.render(
    <KeynoteProvider deck={deck} source={resolveResource} playMedia={false}>
      <Stage fit="contain" containerStyle={{ width: '100%', height: '100%' }}>
        <SlideView slide={slides[current - 1]} />
      </Stage>
    </KeynoteProvider>,
  );
  render();
  return Promise.resolve({
    get count() { return slides.length; },
    page(value: number) {
      const next = clampPage(value, slides.length);
      if (next === current) return;
      current = next;
      render();
    },
    destroy() {
      root.unmount();
      container.replaceChildren();
    },
  });
}

(globalThis as { mylubaobaoKeynote?: { mount: typeof mountKeynote } }).mylubaobaoKeynote = { mount: mountKeynote };
