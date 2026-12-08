/**
 * Минимальный генератор PDF: одна страница на кадр, кадры встраиваются
 * как JPEG (фильтр DCTDecode) — без перекодирования и без внешних библиотек.
 *
 * buildPdf(images, opts) -> Uint8Array
 *   images: [{ bytes: Uint8Array (JPEG), width: number, height: number }]
 *   opts:   { pageWidth?: number, date?: Date }
 */

const encoder = new TextEncoder();

/**
 * PDF-дата должна быть в местном времени с зоной, поэтому собираем из локальных
 * компонентов, а не из UTC.
 */
function pdfLocalDate(date) {
  const p = (n) => String(n).padStart(2, '0');
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return (
    `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}` +
    `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}` +
    `${sign}${p(Math.floor(abs / 60))}'${p(abs % 60)}'`
  );
}

export function buildPdf(images, opts = {}) {
  if (!Array.isArray(images) || images.length === 0) {
    throw new Error('Нет кадров для PDF');
  }

  const pageWidth = Math.max(100, Math.round(opts.pageWidth || 842)); // A4 landscape, pt
  const created = opts.date instanceof Date ? opts.date : new Date();

  const chunks = [];
  let size = 0;
  const offsets = [];

  const write = (data) => {
    const bytes = typeof data === 'string' ? encoder.encode(data) : data;
    chunks.push(bytes);
    size += bytes.length;
  };
  const startObj = (num) => {
    offsets[num] = size;
    write(`${num} 0 obj\n`);
  };
  const endObj = () => write('endobj\n');

  write('%PDF-1.4\n');
  // Бинарный маркер, чтобы файл не считали текстовым.
  write(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const n = images.length;
  const infoNum = 3 + n * 3;

  startObj(1);
  write('<< /Type /Catalog /Pages 2 0 R >>\n');
  endObj();

  const kids = images.map((_, i) => `${3 + i * 3} 0 R`).join(' ');
  startObj(2);
  write(`<< /Type /Pages /Kids [${kids}] /Count ${n} >>\n`);
  endObj();

  images.forEach((img, i) => {
    const pageNum = 3 + i * 3;
    const contentNum = pageNum + 1;
    const imageNum = pageNum + 2;

    const width = img.width || 1;
    const height = img.height || 1;
    const pageHeight = Math.max(100, Math.round((pageWidth * height) / width));

    startObj(pageNum);
    write(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] ` +
        `/Resources << /XObject << /Im0 ${imageNum} 0 R >> /ProcSet [/PDF /ImageC] >> ` +
        `/Contents ${contentNum} 0 R >>\n`
    );
    endObj();

    const content = `q\n${pageWidth} 0 0 ${pageHeight} 0 0 cm\n/Im0 Do\nQ\n`;
    startObj(contentNum);
    write(`<< /Length ${encoder.encode(content).length} >>\nstream\n`);
    write(content);
    write('endstream\n');
    endObj();

    startObj(imageNum);
    write(
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode ` +
        `/Length ${img.bytes.length} >>\nstream\n`
    );
    write(img.bytes);
    write('\nendstream\n');
    endObj();
  });

  startObj(infoNum);
  write(
    `<< /Producer (Webinar to PDF) /Creator (Webinar to PDF) ` +
      `/CreationDate (D:${pdfLocalDate(created)}) >>\n`
  );
  endObj();

  const xrefOffset = size;
  const total = infoNum + 1;
  let xref = `xref\n0 ${total}\n0000000000 65535 f \n`;
  for (let i = 1; i < total; i++) {
    xref += `${String(offsets[i] ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  write(xref);
  write(
    `trailer\n<< /Size ${total} /Root 1 0 R /Info ${infoNum} 0 R >>\n` +
      `startxref\n${xrefOffset}\n%%EOF\n`
  );

  const out = new Uint8Array(size);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}
