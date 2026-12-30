import type { LetterheadImages } from './pmoPdfLayout';
import kopUrl from '../assets/kop-pmo-utama.png';
import footerUrl from '../assets/footer-pmo-utama.png';

export { kopUrl, footerUrl };

let images: Promise<LetterheadImages> | undefined;
async function readImage(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('Gambar kop atau kaki surat tidak dapat dimuat.');
  return new Uint8Array(await res.arrayBuffer());
}

export function loadLetterhead() {
  images ??= Promise.all([readImage(kopUrl), readImage(footerUrl)])
    .then(([kop, footer]) => ({ kop, footer }))
    .catch((error) => { images = undefined; throw error; });
  return images;
}
