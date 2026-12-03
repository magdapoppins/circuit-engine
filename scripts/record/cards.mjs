const base = `
  :root { color-scheme: dark; font-family: system-ui, sans-serif }
  body { margin: 0; background: #10191e; color: #e8f4ec }
  main { padding: 88px 140px 150px }
  .slug { color: #9de9ba; font: bold 26px ui-monospace, monospace; letter-spacing: .15em; text-transform: uppercase }
  h1 { font-size: 112px; line-height: 1.02; letter-spacing: -.055em; margin: .45em 0 .30em }
  .detail { max-width: 1540px; color: #c6d8d1; font-size: 48px; margin: 0 }
  pre { background: #080f13; padding: 35px 48px; border-left: 5px solid #9de9ba;
        font: 33px/1.53 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere }
  del { color: #ff9a8b; margin-right: .25em } strong { color: #9de9ba }
  a { color: #9de9ba; text-underline-offset: .15em }
`;

export const overlayCss = `
  nextjs-portal, .chip-key, .status-cell:nth-child(2), .status-cell:nth-child(3) { display: none !important }
  .screen { height: calc(100vh - 82px) !important }
  #rec-strip, #rec-caption, #rec-pointer { position: fixed; z-index: 2147483647; pointer-events: none }
  #rec-strip { right: 245px; top: 17px; padding: 8px 14px; background: #10191e; color: #e8f4ec;
    border: 1px solid #9de9ba; font: 700 17px/1.25 system-ui, sans-serif; border-radius: 6px }
  #rec-caption { left: 50%; bottom: 17px; transform: translateX(-50%); width: max-content;
    max-width: 1450px; padding: 12px 25px; border-radius: 8px; background: #081015;
    border: 1px solid #547267; color: #fff; text-align: center; font: 600 32px/1.24 system-ui, sans-serif }
  #rec-pointer { width: 21px; height: 21px; margin: -13px; border: 3px solid #0b191f; border-radius: 100%;
    background: #9de9ba; box-shadow: 0 0 0 3px #fff }
`;

export async function overlay(page, { caption, strip = '', point }) {
  await page.evaluate(({ caption, strip, point }) => {
    for (const [id, text] of [['rec-strip', strip], ['rec-caption', caption], ['rec-pointer', '']]) {
      let el = document.getElementById(id);
      if (!el) {
        el = document.createElement('div');
        el.id = id;
        document.body.append(el);
      }
      el.textContent = text;
      el.hidden = id === 'rec-pointer' ? !point : !text;
      if (id === 'rec-pointer' && point) {
        el.style.left = `${point.x}px`;
        el.style.top = `${point.y}px`;
      }
    }
  }, { caption, strip, point });
}

export async function card(page, { slug, title, detail, terminal, link, caption }) {
  await page.setContent(`<!doctype html><html lang="en"><meta charset="utf-8"><style>${base}${overlayCss}</style>
    <main><div class="slug"></div><h1>${title}</h1><p class="detail"></p><pre hidden></pre></main></html>`);
  await page.evaluate(({ slug, detail, terminal, link }) => {
    document.querySelector('.slug').textContent = slug;
    document.querySelector('.detail').textContent = detail ?? '';
    const pre = document.querySelector('pre');
    if (terminal) {
      pre.hidden = false;
      pre.textContent = terminal;
    }
    if (link) {
      const a = document.createElement('a');
      a.href = link;
      a.textContent = link;
      pre.append(a);
    }
  }, { slug, detail, terminal, link });
  await overlay(page, { caption });
}
