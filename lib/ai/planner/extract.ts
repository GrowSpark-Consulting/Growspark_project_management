/**
 * Reading the uploaded requirements PDF (no AI). The file is checked (type, signature, size, pages), its text is
 * extracted with unpdf (PDF.js packaged for servers), cleaned (repeated headers and footers, page numbers, extra
 * whitespace) and split into sections for the requirements step. The file itself is never stored.
 */
import { createHash } from 'crypto';
import { HttpError } from '@/lib/api/context';
import { PLANNER } from './config';

export interface ReadDocument {
  fileName: string;
  pages: number;
  chars: number;
  sha256: string;
  sections: string[];
}

const PAGE_NUMBER = /^\s*(page\s*)?\d{1,4}(\s*(of|\/)\s*\d{1,4})?\s*$/i;

function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([work, new Promise<T>((_, reject) => setTimeout(() => reject(new HttpError(422, message)), ms))]);
}

/** Checks and reads the PDF. Throws HttpError with a message the manager can act on. */
export async function readPdf(file: File): Promise<ReadDocument> {
  const name = (file.name || 'document.pdf').slice(0, 200);
  if (!name.toLowerCase().endsWith('.pdf')) throw new HttpError(415, 'Upload the requirements as a PDF file');
  if (file.size <= 0) throw new HttpError(400, 'The file is empty');
  const maxBytes = PLANNER.maxPdfBytes();
  if (file.size > maxBytes) throw new HttpError(413, `The PDF is larger than ${Math.round(maxBytes / 1024 / 1024)} MB. Upload a smaller file or only the part that describes the work.`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  // The real PDF signature, not just the name
  if (Buffer.from(bytes.subarray(0, 1024)).toString('latin1').indexOf('%PDF-') === -1) {
    throw new HttpError(415, 'This file is not a real PDF');
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  const { getDocumentProxy, extractText } = await import('unpdf');
  let pageTexts: string[];
  let pages: number;
  try {
    const pdf = await withTimeout(getDocumentProxy(bytes), 20_000, 'Reading this PDF took too long');
    pages = pdf.numPages;
    if (pages > PLANNER.maxPages) {
      throw new HttpError(413, `The PDF has ${pages} pages; the limit is ${PLANNER.maxPages}. Upload only the part that describes the work.`);
    }
    const { text } = await withTimeout(extractText(pdf, { mergePages: false }), 20_000, 'Reading this PDF took too long');
    pageTexts = (Array.isArray(text) ? text : [String(text)]).map((t) => String(t || ''));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    const kind = (e as { name?: string })?.name || '';
    if (/Password/i.test(kind)) throw new HttpError(422, 'This PDF is password protected. Upload a copy without a password.');
    throw new HttpError(422, 'This PDF could not be read. It may be damaged; try exporting it again.');
  }

  const text = cleanText(pageTexts);
  if (text.replace(/\s/g, '').length < PLANNER.minChars) {
    throw new HttpError(422, 'No text was found in this PDF. It looks scanned (pictures of pages); reading scanned documents is not supported yet. Upload a PDF exported from Word, Google Docs or similar.');
  }
  if (text.length > PLANNER.maxChars) {
    throw new HttpError(413, `The PDF has about ${text.length.toLocaleString('en-US')} characters of text; the limit is ${PLANNER.maxChars.toLocaleString('en-US')} (about 25 pages). Upload only the part that describes the work.`);
  }
  return { fileName: name, pages, chars: text.length, sha256, sections: splitSections(text) };
}

/** Removes page numbers and lines repeated at the top or bottom of most pages (headers, footers). */
export function cleanText(pageTexts: string[]): string {
  const pages = pageTexts.map((t) => t.replace(/\r/g, '').split('\n').map((l) => l.replace(/[ \t\f\v]+/g, ' ').trim()));
  const edgeCounts = new Map<string, number>();
  if (pages.length >= 3) {
    for (const lines of pages) {
      const content = lines.filter(Boolean);
      const edges = new Set([...content.slice(0, 2), ...content.slice(-2)].map((l) => l.toLowerCase()));
      for (const line of edges) edgeCounts.set(line, (edgeCounts.get(line) || 0) + 1);
    }
  }
  const repeated = new Set([...edgeCounts].filter(([line, n]) => n >= Math.ceil(pages.length / 2) && line.length < 120).map(([line]) => line));
  const kept = pages.map((lines) => lines.filter((l) => !PAGE_NUMBER.test(l) && !repeated.has(l.toLowerCase())).join('\n'));
  return kept.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Splits the text into sections at paragraph breaks, each at most PLANNER.sectionChars. */
export function splitSections(text: string): string[] {
  if (text.length <= PLANNER.singleSectionChars) return [text];
  const limit = PLANNER.sectionChars;
  const sections: string[] = [];
  let current = '';
  const pieces = text.split(/\n\n+/).flatMap((p) => (p.length <= limit ? [p] : p.match(new RegExp(`[\\s\\S]{1,${limit}}`, 'g')) || []));
  for (const piece of pieces) {
    if (current && current.length + piece.length + 2 > limit) { sections.push(current); current = ''; }
    current = current ? `${current}\n\n${piece}` : piece;
  }
  if (current) sections.push(current);
  // Never more than the limit of calls: join the smallest neighbours
  while (sections.length > PLANNER.maxSections) {
    let best = 0;
    for (let i = 1; i < sections.length - 1; i++) if (sections[i].length + sections[i + 1].length < sections[best].length + sections[best + 1].length) best = i;
    sections.splice(best, 2, `${sections[best]}\n\n${sections[best + 1]}`);
  }
  return sections;
}
