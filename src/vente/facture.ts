import { join } from 'path';
import PDFDocument from 'pdfkit';

export type InvoiceData = {
  reference: string;
  date: Date;
  remboursee: boolean;
  client: { nom: string; email: string | null; telephone: string | null };
  /** Articles regroupés par boutique, au prix réellement payé. */
  vendeurs: Array<{ nom: string; adresse: string | null; montant: number; articles: Array<{ nom: string; quantite: number; prixUnitaire: number | null }> }>;
  livraison: { frais: number; distanceKm: number | null; service: string | null } | null;
  total: number;
};

const BORDEAUX = '#8a1538';
const INK = '#1e1418';
const MUTED = '#6b5a60';
const LINE = '#ecdde2';
const LEFT = 50;
const RIGHT = 545;
const BOTTOM = 770;
/** Copié dans dist à la compilation (assets de nest-cli.json). */
const LOGO = join(__dirname, 'logo-facture.png');

/** Les polices de base du PDF ne connaissent que l'alphabet latin : le reste (emoji…) est retiré plutôt que mal affiché. */
export const pdfText = (value: string) => value.normalize('NFC').replace(/[\u202f\u00a0]/g, ' ').replace(/[^\x20-\x7e\u00a1-\u00ff\u0152\u0153\u0178\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u20ac]/g, '').replace(/ +/g, ' ').trim();
const money = (value: number) => pdfText(`${Math.round(value).toLocaleString('fr-FR')} FCFA`);

export function buildInvoicePdf(data: InvoiceData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: LEFT, info: { Title: `Facture ${data.reference}`, Author: 'Orion' } });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    let y = 50;
    const write = (value: string, x: number, width: number, options: { size?: number; bold?: boolean; color?: string; align?: 'left' | 'right' } = {}) => {
      doc.font(options.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(options.size ?? 10).fillColor(options.color ?? INK);
      const content = pdfText(value) || '-';
      doc.text(content, x, y, { width, align: options.align ?? 'left' });
      return doc.heightOfString(content, { width });
    };
    const room = (height: number) => { if (y + height > BOTTOM) { doc.addPage(); y = 50; } };
    const rule = () => { doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(1).strokeColor(LINE).stroke(); };

    doc.rect(0, 0, doc.page.width, 8).fill(BORDEAUX);
    doc.image(LOGO, LEFT, 34, { fit: [165, 110] });
    write('Facture', 300, 245, { size: 20, bold: true, align: 'right' });
    y += 30;
    write(data.reference, 300, 245, { color: MUTED, align: 'right' });
    y += 15;
    write(data.date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lome' }), 300, 245, { color: MUTED, align: 'right' });
    y = 168;

    write('Client', LEFT, 240, { size: 9, color: MUTED });
    write('Paiement', 320, 225, { size: 9, color: MUTED });
    y += 14;
    write(data.remboursee ? 'Remboursé' : 'Payé en ligne', 320, 225, { bold: true, color: data.remboursee ? BORDEAUX : INK });
    y += write(data.client.nom, LEFT, 240, { bold: true }) + 3;
    for (const line of [data.client.email, data.client.telephone]) if (line) y += write(line, LEFT, 240, { color: MUTED }) + 3;
    y += 20;

    const header = () => {
      doc.rect(LEFT, y, RIGHT - LEFT, 24).fill(BORDEAUX);
      y += 7;
      write('Article', LEFT + 10, 230, { bold: true, color: '#ffffff' });
      write('Quantité', 300, 55, { bold: true, color: '#ffffff', align: 'right' });
      write('Prix', 360, 80, { bold: true, color: '#ffffff', align: 'right' });
      write('Montant', 445, 90, { bold: true, color: '#ffffff', align: 'right' });
      y += 27;
    };
    header();
    for (const seller of data.vendeurs) {
      room(60);
      y += write(`Vendu par ${seller.nom}${seller.adresse ? `, ${seller.adresse}` : ''}`, LEFT + 10, 475, { size: 9, color: MUTED }) + 6;
      for (const item of seller.articles) {
        doc.font('Helvetica').fontSize(10);
        const height = doc.heightOfString(pdfText(item.nom) || '-', { width: 230 });
        if (y + height + 16 > BOTTOM) { doc.addPage(); y = 50; header(); }
        write(String(item.quantite), 300, 55, { align: 'right' });
        if (item.prixUnitaire != null) {
          write(money(item.prixUnitaire), 360, 80, { align: 'right' });
          write(money(item.prixUnitaire * item.quantite), 445, 90, { align: 'right' });
        }
        write(item.nom, LEFT + 10, 230);
        y += height + 8;
        rule();
        y += 8;
      }
    }

    room(130);
    y += 6;
    const totalLine = (label: string, value: string, strong = false) => {
      const height = write(label, 270, 165, { bold: strong, size: strong ? 13 : 10, color: strong ? INK : MUTED });
      write(value, 435, 100, { bold: strong, size: strong ? 13 : 10, color: strong ? BORDEAUX : INK, align: 'right' });
      y += height + 8;
    };
    totalLine('Articles', money(data.vendeurs.reduce((sum, seller) => sum + seller.montant, 0)));
    if (data.livraison) {
      const details = [data.livraison.service, data.livraison.distanceKm != null ? `${data.livraison.distanceKm.toLocaleString('fr-FR')} km` : null].filter(Boolean).join(', ');
      totalLine(`Livraison${details ? ` (${details})` : ''}`, money(data.livraison.frais));
    } else totalLine('Retrait en boutique', 'Sans frais');
    totalLine(data.remboursee ? 'Total remboursé' : 'Total payé', money(data.total), true);

    room(40);
    y += 24;
    write('Commande passée sur Orion. Les articles sont vendus par les boutiques indiquées ci-dessus.', LEFT, 495, { size: 9, color: MUTED });
    doc.end();
  });
}
