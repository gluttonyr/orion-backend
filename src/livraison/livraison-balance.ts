import type { EntityManager } from 'typeorm';
import { Retrait } from '../paiement/retrait.model';
import { RETRAIT_DELAI_HEURES, type SoldesRetrait } from '../paiement/retrait-balance';
import { Livraison } from './livraison.model';

/**
 * Caisse d'un service de livraison : frais de ses livraisons terminées, moins les retraits « livraison ».
 * Même règle que les commerçants : un montant devient retirable 24 h après la livraison.
 */
export async function computeSoldesLivraison(manager: EntityManager, serviceId: number, now = new Date()): Promise<SoldesRetrait> {
  const threshold = now.getTime() - RETRAIT_DELAI_HEURES * 3600_000;
  const rows = await manager.createQueryBuilder(Livraison, 'livraison')
    .select('livraison.frais', 'frais')
    .addSelect('COALESCE(livraison.livreeAt, livraison.updatedAt)', 'livreeAt')
    .where('livraison.serviceLivraisonId = :serviceId AND livraison.statut = :statut AND livraison.frais > 0', { serviceId, statut: 'livree' })
    .getRawMany<{ frais: string; livreeAt: string | Date }>();

  let libere = 0;
  let mature = 0;
  let nextRelease: number | null = null;
  for (const row of rows) {
    const amount = Number(row.frais ?? 0);
    const at = new Date(row.livreeAt).getTime();
    libere += amount;
    if (Number.isFinite(at) && at <= threshold) mature += amount;
    else {
      const availableAt = (Number.isFinite(at) ? at : now.getTime()) + RETRAIT_DELAI_HEURES * 3600_000;
      nextRelease = nextRelease === null ? availableAt : Math.min(nextRelease, availableAt);
    }
  }

  const totals = await manager.createQueryBuilder(Retrait, 'retrait')
    .select('retrait.statut', 'statut').addSelect('COALESCE(SUM(retrait.montant), 0)', 'total')
    .where('retrait.beneficiaire = :beneficiaire AND retrait.serviceLivraisonId = :serviceId AND retrait.statut IN (:...statuts)', { beneficiaire: 'livraison', serviceId, statuts: ['en_cours', 'envoye'] })
    .groupBy('retrait.statut')
    .getRawMany<{ statut: string; total: string }>();
  const enCours = Number(totals.find((row) => row.statut === 'en_cours')?.total ?? 0);
  const retire = Number(totals.find((row) => row.statut === 'envoye')?.total ?? 0);

  return {
    libere,
    enAttenteDelai: libere - mature,
    prochaineDisponibilite: nextRelease === null ? null : new Date(nextRelease).toISOString(),
    enCours,
    retire,
    disponible: Math.max(0, mature - enCours - retire),
  };
}
