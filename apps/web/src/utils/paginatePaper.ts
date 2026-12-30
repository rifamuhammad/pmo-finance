// Ukur isi pada ukuran cetak asli. Skala pratinjau hanya diterapkan sesudah pembagian halaman.
export function paginatePaper(source: HTMLElement, target: HTMLElement, kop: string, footer: string) {
  target.replaceChildren();
  const article = source.querySelector<HTMLElement>('.paper-doc') ?? source;
  function newPage() {
    const page = document.createElement('div');
    page.className = 'pmo-sheet';
    const header = new Image();
    header.src = kop;
    header.alt = 'Universitas Terbuka · Project Management Office UTama';
    const bar = new Image();
    bar.src = footer;
    bar.alt = '';
    const content = article.cloneNode(false) as HTMLElement;
    content.removeAttribute('hidden');
    content.classList.add('pmo-content');
    page.append(header, content, bar);
    target.append(page);
    return content;
  }
  let body = newPage();
  const full = () => body.scrollHeight > body.clientHeight || body.scrollWidth > body.clientWidth;
  function append(block: HTMLElement) {
    body.append(block);
    if (!full()) return;
    if (body.childElementCount > 1) {
      body = newPage();
      body.append(block);
    }
    // Satu blok sangat panjang (misalnya catatan bebas) tetap utuh di halaman tersendiri.
    if (full()) {
      const scale = Math.min(body.clientHeight / body.scrollHeight, body.clientWidth / body.scrollWidth);
      block.style.setProperty('zoom', String(scale * 0.98));
    }
  }
  function table(original: HTMLTableElement) {
    function start() {
      const copy = original.cloneNode(false) as HTMLTableElement;
      if (original.tHead) copy.append(original.tHead.cloneNode(true));
      const rows = copy.createTBody();
      body.append(copy);
      return rows;
    }
    let rows = start();
    for (const row of Array.from(original.tBodies[0].rows)) {
      const copy = row.cloneNode(true) as HTMLTableRowElement;
      rows.append(copy);
      if (!full()) continue;
      const parent = rows.parentElement!;
      if (rows.rows.length === 1 && body.childElementCount === 1) {
        parent.remove();
        append(parent);
        continue;
      }
      if (rows.rows.length === 1) parent.remove();
      else copy.remove();
      body = newPage();
      rows = start();
      rows.append(copy);
      if (full()) {
        const oversized = rows.parentElement!;
        oversized.remove();
        append(oversized);
      }
    }
  }
  function place(node: Element) {
    if (node instanceof HTMLTableElement && node.tBodies[0]?.rows.length) return table(node);
    if (node.matches('.schedule-box')) return Array.from(node.children).forEach(place);
    if (node.matches('.kuitansi-summary') && node.children.length > 12) {
      for (const child of Array.from(node.children)) append(child.cloneNode(true) as HTMLElement);
      return;
    }
    append(node.cloneNode(true) as HTMLElement);
  }
  Array.from(article.children).forEach(place);
  return target.childElementCount;
}
