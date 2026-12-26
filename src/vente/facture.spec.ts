import { NotFoundException } from '@nestjs/common';
import { buildInvoicePdf, pdfText } from './facture';
import { VenteService } from './vente.service';

const data = {
  reference: 'REF-1', date: new Date('2026-12-24T10:00:00Z'), remboursee: false,
  client: { nom: 'Ama Client', email: 'a@b.tg', telephone: null },
  vendeurs: [{ nom: 'Boutique', adresse: null, montant: 4000, articles: [{ nom: 'Pagne tissé 🎉', quantite: 1, prixUnitaire: 4000 }] }],
  livraison: null, total: 4000,
};

describe('Facture PDF', () => {
  it('garde les accents et retire ce que la police ne sait pas écrire', () => {
    expect(pdfText('Pagne tissé 🎉 à 4\u202f000 F, l’œuvre')).toBe('Pagne tissé à 4 000 F, l’œuvre');
  });

  it('produit un vrai PDF, sur plusieurs pages si besoin', async () => {
    const pages = (pdf: Buffer) => pdf.toString('latin1').match(/\/Type \/Page\b/g)?.length;
    const short = await buildInvoicePdf(data);
    expect(short.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pages(short)).toBe(1);
    const long = await buildInvoicePdf({ ...data, vendeurs: [{ ...data.vendeurs[0], articles: Array.from({ length: 60 }, () => data.vendeurs[0].articles[0]) }] });
    expect(pages(long)).toBeGreaterThan(1);
  });

  it('ne donne que ses propres factures, et seulement pour une commande payée', async () => {
    const query: any = { addSelect: () => query, where: jest.fn(() => query), getOne: async () => null };
    const service = new VenteService({ createQueryBuilder: () => query } as any, {} as any, {} as any, {} as any, {} as any);
    await expect(service.invoice(7, 21)).rejects.toBeInstanceOf(NotFoundException);
    expect(query.where).toHaveBeenCalledWith(expect.stringContaining('sale.utilisateurId = :userId'), expect.objectContaining({ id: 21, userId: 7, statuts: ['payee', 'terminee', 'remboursee'] }));
  });
});
